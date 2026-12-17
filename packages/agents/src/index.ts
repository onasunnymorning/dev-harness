export type SourceFile = { path: string; content: string };
export type AgentRole = "architect" | "implementer" | "reviewer" | "repair" | "documentation";
export type Checkpoint = { featureId: string; artifact: string; sha256: string };
export type AgentUsage =
  | { kind: "reported"; inputTokens: number; outputTokens: number }
  | { kind: "unknown" };
export type AgentEvent = {
  kind: "started" | "reconciled" | "step" | "tool" | "error";
  detail: string;
  tokens?: { input: number; output: number };
};
export type AgentRequest = {
  featureId: string;
  planRevision: number;
  workItemId: string;
  attempt: number;
  workspaceId: string;
  baseSha: string;
  role: AgentRole;
  model: { provider: string; id: string };
  context: string;
  criteria: string[];
  allowedWrites: string[];
  source: { files: SourceFile[] } | { checkpoint: Checkpoint };
  budget: { maxRequests: number; timeoutMs: number; maxModelSpendUsdCents?: number };
};
export type AgentResult = {
  status: "succeeded" | "failed" | "cancelled";
  summary: string;
  changedFiles: string[];
  usage: AgentUsage;
  requests?: number;
  sessionId?: string;
  text?: string;
  route?: { provider: string; model: string; id: string };
  checkpoint?: Checkpoint;
  findings?: { id: string; severity: "blocking" | "advisory"; reviewedSha: string; summary: string }[];
  evidence: string;
};

export interface CodingAgent {
  capabilities(): { roles: readonly AgentRole[]; restartFromCheckpoint: boolean };
  execute(request: AgentRequest, onEvent: (event: AgentEvent) => void, signal: AbortSignal): Promise<AgentResult>;
  recover(checkpoint: Checkpoint): Promise<SourceFile[]>;
}
