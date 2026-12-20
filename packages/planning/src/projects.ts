import { projectCheckLimits } from "@dh/contracts";
import { isPathPattern } from "@dh/contracts/project";
import { z } from "zod";

const pattern = z.string().min(1).refine(isPathPattern, "Use an exact path or a directory followed by /**");
const argument = z.string().min(1).max(200).refine((arg) => !/[\x00-\x1f\x7f]/u.test(arg), "Unexpected control character");
const unique = (values: string[]) => new Set(values).size === values.length;

const checkSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  argv: z.tuple([z.enum(["pnpm", "node"]), argument]).rest(argument).refine((argv) => argv.length <= 16),
  timeoutMs: z.int().min(1_000).max(projectCheckLimits.timeoutMs),
  // A repository's own suite usually covers the whole feature. Without a list, the check covers every criterion.
  criteria: z.array(z.string().regex(/^AC-[0-9]{2,}$/)).min(1).max(32).refine(unique, "Duplicate criterion IDs").optional(),
});

const projectSchema = z.strictObject({
  repository: z.string().regex(/^[a-f0-9]{64}$/),
  writablePaths: z.array(pattern).min(1).max(64).refine(unique, "Duplicate writable paths"),
  protectedPaths: z.array(pattern).max(64).refine(unique, "Duplicate protected paths"),
  checks: z.array(checkSchema).min(1).max(projectCheckLimits.checks)
    .refine((checks) => unique(checks.map(({ id }) => id)), "Duplicate check IDs")
    .refine((checks) => checks.reduce((sum, { timeoutMs }) => sum + timeoutMs, 0) <= projectCheckLimits.totalMs,
      `Project checks can take at most ${projectCheckLimits.totalMs} ms in total`),
});

export const projectsSchema = z.array(projectSchema).min(1).max(20)
  .refine((projects) => unique(projects.map(({ repository }) => repository)), "Duplicate project repositories");

export type ProjectPolicy = z.infer<typeof projectSchema>;
