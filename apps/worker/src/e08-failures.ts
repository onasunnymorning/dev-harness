export const policyFailureReasons = {
  "e08:protected-file": "The candidate changed or omitted a protected file.",
  "e08:candidate-base": "The candidate has an unexpected base commit.",
  "e08:approval-invalid": "The plan approval is no longer current.",
  "e08:policy-changed": "The trusted policy changed since approval.",
  "e08:base-changed": "The repository base changed since approval.",
} as const;

export type PolicyFailureType = keyof typeof policyFailureReasons;
