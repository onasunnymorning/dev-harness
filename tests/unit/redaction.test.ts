import { redactCredentials } from "@dh/contracts/redaction";
import { expect, it } from "vitest";

it.each([
  ["env and adjacent words", "export GITHUB_TOKEN=FAKE_VALUE state=ok", "export GITHUB_TOKEN=[redacted] state=ok"],
  ["client secret", "client_secret=FAKE_VALUE&state=ok", "client_secret=[redacted]&state=ok"],
  ["access key", "AWS_SECRET_ACCESS_KEY=FAKE_VALUE", "AWS_SECRET_ACCESS_KEY=[redacted]"],
  ["quoted value", "PASSWORD='FAKE VALUE'; mode=test", "PASSWORD='[redacted]'; mode=test"],
  ["JSON and escapes", String.raw`{"apiKey":"FAKE\" VALUE","status":"ok"}`, '{"apiKey":"[redacted]","status":"ok"}'],
  ["bearer header", 'Authorization: Bearer FAKE.VALUE==, trace=ok', 'Authorization: Bearer [redacted], trace=ok'],
  ["JSON bearer header", '{"Authorization":"Bearer FAKE.VALUE","ok":true}', '{"Authorization":"Bearer [redacted]","ok":true}'],
  ["control sequences", "ACCESS_\x1b[32mTOKEN=FAKE_\x00VALUE\r\nnext\tline", "ACCESS_TOKEN=[redacted]\nnext\tline"],
  ["standalone tokens", `(ghp_${"F".repeat(36)}), sk-test-${"F".repeat(30)}; AKIA${"F".repeat(16)}`, "([redacted]), [redacted]; [redacted]"],
  ["ordinary diagnostics", 'token count: 19, token_type=Bearer, status="ok", brand=sk-example', 'token count: 19, token_type=Bearer, status="ok", brand=sk-example'],
] as const)("redacts %s and is idempotent", (_description, input, expected) => {
  const masked = redactCredentials(input);
  expect(masked).toBe(expected);
  expect(redactCredentials(masked)).toBe(masked);
});
