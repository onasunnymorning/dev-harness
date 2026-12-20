import { buildEnvironment, projectEnvironment } from "@dh/agents/environment";
import { bindingSchema, branchFor } from "@dh/delivery";
import { ProjectRepository, readIdentity } from "@dh/delivery/project";
import { Planning, readBase } from "@dh/planning";
import { harnessHome, LocalStore } from "@dh/storage";
import type { Command } from "commander";

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

export function registerProject(program: Command, repo: Command, repositoryRoot: (path: string) => string): void {
  repo.command("prepare")
    .description("Copy a base commit into the private clone and build its offline check image")
    .argument("[path]", "Directory in the working tree", ".")
    .option("--base <branch>", "Local Git base branch")
    .action(async (path: string, options: { base?: string }) => {
      const home = harnessHome();
      const store = new LocalStore(home);
      let source;
      try { source = store.registerRepository(repositoryRoot(path)); } finally { store.close(); }
      readIdentity(source.path);
      const { baseBranch, baseSha } = readBase(source.path, options.base);
      const repository = new ProjectRepository(home, source);
      await repository.sync(baseSha);
      const files = repository.snapshot(baseSha);
      const environment = projectEnvironment(files);
      const image = await buildEnvironment(environment);
      console.log(JSON.stringify({ repository: source.id, baseBranch, baseSha, files: files.length, environment: environment.digest, image }));
    });

  program.command("branch")
    .description("Show the accepted local branch of a project run and how to fetch it")
    .argument("<feature>")
    .option("--revision <number>")
    .action((id: string, options: { revision?: string }) => {
      if (options.revision !== undefined && !/^[1-9]\d{0,8}$/.test(options.revision)) throw new Error("Revision must be a positive integer");
      const home = harnessHome();
      const store = new LocalStore(home);
      try {
        const published = store.getPublishedPlan(id, options.revision === undefined ? undefined : Number(options.revision));
        if (!published) throw new Error("No plan for the selected feature and revision");
        const planning = new Planning(store, home, { async propose() { throw new Error("Expected a published plan"); } });
        const { plan } = planning.show(id, published.revision);
        const source = store.getRepository(plan.repository.id);
        if (!source) throw new Error("Project repository is no longer registered");
        const repository = new ProjectRepository(home, source);
        const branch = branchFor(bindingSchema.parse({ featureId: id, ...published }), plan.workItems[0]!.id);
        const sha = repository.branch(branch);
        if (!sha) throw new Error("This revision has no accepted local branch");
        console.log(JSON.stringify({ branch, sha, baseSha: plan.repository.baseSha,
          fetch: `git -C ${quote(source.path)} fetch ${quote(repository.root)} ${branch}:${branch}` }));
      } finally { store.close(); }
    });
}
