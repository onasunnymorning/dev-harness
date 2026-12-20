const marker = "[redacted]";
const controlSequences = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/gu;
const controls = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu;

// JSON nested in a string escapes its quotes. The closing quote has the same number of backslashes as the opening one.
const escaped = String.raw`(?<slashes>\\+)(?<mark>["'])(?:(?!(?<!\\)\k<slashes>\k<mark>)[^\n])*(?:\k<slashes>\k<mark>|(?=\n|$))`;
const value = String.raw`${escaped}|"(?:\\[^\n]|[^"\\\n])*(?:"|(?=\n|$))|'(?:\\[^\n]|[^'\\\n])*(?:'|(?=\n|$))|\[redacted\]|(?:(?!\\+["'])[^\s"'&,;}\]])+`;
const keyName = String.raw`(?:api|access|private|secret|signing|encryption|auth|master|account|ssh)[-_]?key(?:[-_]?(?:id|base))?`;
// The leading run covers SNAKE_CASE, kebab-case and camelCase qualifiers such as DB_PASSWORD or authToken.
const name = String.raw`[\w-]*(?:token|password|passwd|passphrase|secret|(?:db|user|smtp|admin|root)[-_]?pass|${keyName})`;
const fields = new RegExp(String.raw`(?<![\w-])((?:\\*["'])?)(${name})\1([ \t]*[:=][ \t]*)(${value})`, "giu");
const bearer = new RegExp(String.raw`\b(Bearer[ \t]+)(${value})`, "giu");
const standalone = /(?<![\w-])(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|sk-[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16})(?![\w-])/gu;

function mask(value: string): string {
  const quote = /^\\*["']/u.exec(value)?.[0] ?? "";
  return quote + marker + quote;
}

/** Mask credential-like text in diagnostics, preserving line breaks and surrounding syntax. */
export function redactCredentials(text: string): string {
  return text.replace(controlSequences, "").replace(/\r\n?/gu, "\n").replace(controls, "")
    .replace(bearer, (_match, prefix: string, value: string) => prefix + mask(value))
    .replace(fields, (_match, quote: string, key: string, separator: string, value: string) =>
      `${quote}${key}${quote}${separator}${mask(value)}`)
    .replace(standalone, marker);
}
