import { z } from "zod";

const alias = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
export const modelRoles = ["architect", "implementer", "reviewer", "repair", "documentation"] as const;
const usdRate = z.int().min(1).max(1_000_000_000);
const model = z.object({
  id: alias,
  model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/),
  tools: z.boolean(),
  inputLimit: z.int().min(2_048).max(131_072),
  outputLimit: z.int().min(128).max(8_192),
});
export const routeSchema = z.discriminatedUnion("provider", [
  model.extend({ provider: z.literal("ollama"), digest: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  model.extend({ provider: z.literal("openai"), price: z.strictObject({ input: usdRate, output: usdRate }) }).strict(),
  model.extend({ provider: z.literal("anthropic"), price: z.strictObject({ input: usdRate, output: usdRate }) }).strict(),
]);
export const modelRoutingSchema = z.strictObject({
  maxRequests: z.int().min(1).max(200),
  routes: z.array(routeSchema).min(1).max(12),
  roles: z.partialRecord(z.enum(modelRoles), z.strictObject({
    alias,
    routes: z.array(alias).min(1).max(3).refine((routes) => new Set(routes).size === routes.length),
    fallback: z.boolean().default(false),
  })),
  cloud: z.array(z.strictObject({
    repository: z.string().regex(/^[a-f0-9]{64}$/),
    routes: z.array(alias).min(1).max(12).refine((routes) => new Set(routes).size === routes.length),
  })).max(20),
}).superRefine((value, ctx) => {
  const routes = new Map(value.routes.map((route) => [route.id, route]));
  if (routes.size !== value.routes.length
    || new Set(value.cloud.map(({ repository }) => repository)).size !== value.cloud.length) {
    ctx.addIssue({ code: "custom", message: "Duplicate route or repository authorization" });
  }
  for (const [role, config] of Object.entries(value.roles)) {
    if (config.routes.some((id) => !routes.has(id) || (role !== "architect" && !routes.get(id)?.tools))) {
      ctx.addIssue({ code: "custom", message: "Role route is missing or lacks tool capability", path: ["roles", role] });
    }
  }
  const identity = (id: string) => {
    const route = routes.get(id);
    return route && `${route.provider}/${route.model}`;
  };
  const implementation = new Set([
    ...(value.roles.implementer?.routes ?? []), ...(value.roles.repair?.routes ?? []),
  ].map(identity));
  if (value.roles.reviewer?.routes.some((id) => implementation.has(identity(id)))) {
    ctx.addIssue({ code: "custom", message: "Review requires a model independent of implementation and repair", path: ["roles", "reviewer"] });
  }
  if (value.cloud.some(({ routes: ids }) => ids.some((id) => !routes.has(id) || routes.get(id)?.provider === "ollama"))) {
    ctx.addIssue({ code: "custom", message: "Cloud authorization references an invalid route", path: ["cloud"] });
  }
});

export type ModelRoute = z.infer<typeof routeSchema>;
export type ModelRouting = z.infer<typeof modelRoutingSchema>;
