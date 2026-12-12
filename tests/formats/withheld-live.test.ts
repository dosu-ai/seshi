/** Diagnosis (dark/investigate-ac7f3106): `[redacted:secret-output]` / `[redacted:sensitive-file]`
 * are written at capture (laptop pre-redaction and the server's record pass), on a copy of the
 * agent's transcript. The live agent's tool_result, in the transcript Claude Code wrote and sent
 * to its model, is untouched. All values here are synthetic. */
import { appendFileSync } from "node:fs";
import type { NormalizedRecord } from "@seshi/model";
import { normalizeTranscript as normalize } from "@seshi/pipeline";
import {
  classifyCall,
  compileRuleSet,
  redactionRules,
  redactSensitive,
  redactTranscript,
  sensitiveRules,
} from "@seshi/redact";
import { buildFormats } from "seshi/integrations";
import { describe, expect, it } from "vitest";

const FORMATS = buildFormats();
/** Prints what each step shows; with WITHHELD_LOG set, appends it to that file too. */
const show = (label: string, value: unknown) => {
  const text = `\n=== ${label}\n${typeof value === "string" ? value : JSON.stringify(value, null, 2)}\n`;
  console.log(text);
  if (process.env.WITHHELD_LOG) appendFileSync(process.env.WITHHELD_LOG, text);
};

describe("classifyCall on the brief's Bash inputs", () => {
  const COMMANDS: [string, string | null][] = [
    ["cat ~/.config/seshi/config.toml", null],
    // `service.env` is not `.env` / `.env.*`: the built-in globs do not match it.
    ["cd ~/.t3/userdata && cat ~/.t3/service.env; jq 'keys|length' settings.json", null],
    [`sqlite3 -json "file:/Users/x/.t3/userdata/statev2.sqlite?mode=ro" "SELECT 1"`, null],
    [`grep -n -i -E "leverage|seamless" frontend/marketing/data/blog/x.mdx`, null],
    ["git log --oneline -20", null],
    ["env | grep -E '^(OTEL_SDK_DISABLED)=' || echo none", "secret-output"],
    ["printenv HOME", "secret-output"],
    ["python3 -m json.tool drafts/14012.json > /dev/null && echo ok", null],
    ["awk '/function/' backend/core/db/access.sql", null],
  ];
  it("prints each kind", () => {
    const rules = sensitiveRules();
    const rows = COMMANDS.map(([command]) => ({
      command,
      kind: classifyCall({ command }, rules) ?? "null (kept)",
    }));
    show(
      "classifyCall(input, sensitiveRules())",
      rows.map((r) => `${r.kind.padEnd(14)} | ${r.command}`).join("\n"),
    );
    for (const [command, expected] of COMMANDS) {
      expect(classifyCall({ command }, rules), command).toBe(expected);
    }
  });
});

const ts = (s: number) => `2026-12-12T00:00:${String(s).padStart(2, "0")}.000Z`;
const base = {
  sessionId: "sess-synthetic",
  version: "2.1.326",
  cwd: "/repo/app",
  gitBranch: "main",
};
const toolUse = (uuid: string, s: number, id: string, command: string) => ({
  type: "assistant",
  uuid,
  timestamp: ts(s),
  ...base,
  message: {
    role: "assistant",
    model: "claude-x",
    content: [{ type: "tool_use", id, name: "Bash", input: { command, description: "synthetic" } }],
  },
});
const toolResult = (uuid: string, s: number, id: string, stdout: string, isError = false) => ({
  type: "user",
  uuid,
  timestamp: ts(s),
  ...base,
  message: {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: id, content: stdout, is_error: isError }],
  },
  toolUseResult: isError
    ? `Error: ${stdout}`
    : { stdout, stderr: "", interrupted: false, isImage: false },
});

const LINES = [
  {
    type: "user",
    uuid: "u0",
    timestamp: ts(0),
    ...base,
    message: { role: "user", content: "check the t3 service env" },
  },
  toolUse("a1", 1, "toolu_secret", "cat ~/.t3/service.env; echo done"),
  toolResult("u1", 2, "toolu_secret", "T3_TOKEN=synthetic-abc\ndone"),
  toolUse("a2", 3, "toolu_git", "git log --oneline -3"),
  toolResult("u2", 4, "toolu_git", "abc1234 first\ndef5678 second\n0123abc third"),
  // A call the live agent really did not see: denied (Claude Code's denial text, is_error).
  toolUse("a3", 5, "toolu_denied", "printenv HOME"),
  toolResult(
    "u3",
    6,
    "toolu_denied",
    "The user doesn't want to proceed with this tool use. The tool use was rejected.",
    true,
  ),
  // A call that ran and failed (exit 1), not withheld.
  toolUse("a4", 7, "toolu_fail", "ls /nope"),
  toolResult("u4", 8, "toolu_fail", "Exit code 1\nls: /nope: No such file or directory", true),
];
const RAW = `${LINES.map((l) => JSON.stringify(l)).join("\n")}\n`;

const toolRecords = (records: NormalizedRecord[]) =>
  records.filter((r) => r.role === "tool") as unknown as Record<string, unknown>[];

function run(label: string, rules: ReturnType<typeof compileRuleSet>) {
  // Pass 1 alone, on the raw log (what laptop pre-redaction starts with).
  const pass1 = redactSensitive(RAW, "jsonl", rules.sensitive);
  show(`[${label}] redactSensitive withheld map`, pass1.withheld);
  const lines = pass1.text
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  show(`[${label}] redactSensitive: tool_use line a1`, lines[1].message.content[0]);
  show(`[${label}] redactSensitive: tool_result line u1`, {
    content: lines[2].message.content[0],
    toolUseResult: lines[2].toolUseResult,
  });
  show(`[${label}] redactSensitive: tool_result line u3 (denied)`, lines[6].message.content[0]);
  // The laptop's full pre-redaction (pass 1 + text rules + secret patterns), then the server's
  // normalize + record redaction: what is stored.
  const laptop = redactTranscript(rules, RAW, "jsonl");
  const stored = normalize(
    FORMATS,
    { source: "claude-code", transcript: laptop.text },
    rules,
  ).records;
  show(`[${label}] STORED tool records (laptop pre-redacted, then server)`, toolRecords(stored));
  show(
    `[${label}] STORED assistant tool_calls`,
    stored
      .filter((r) => r.role === "assistant" && "tool_calls" in r)
      .flatMap((r) => (r as unknown as { tool_calls: unknown[] }).tool_calls),
  );
  // The server alone (an upload no laptop pre-redacted).
  const serverOnly = normalize(FORMATS, { source: "claude-code", transcript: RAW }, rules).records;
  return { pass1, stored, serverOnly };
}

const byId = (records: NormalizedRecord[]) =>
  Object.fromEntries(toolRecords(records).map((t) => [t.tool_call_id as string, t]));

describe("a synthetic Claude Code transcript through capture redaction", () => {
  it("the raw tool_result (what the live model got) holds the real text", () => {
    const rawResult = LINES[2] as { message: { content: { content: string }[] } };
    show("RAW tool_result for toolu_secret (live agent's context)", rawResult.message.content[0]);
    expect(rawResult.message.content[0]?.content).toContain("T3_TOKEN=synthetic-abc");
  });

  it("built-in rules: service.env is not withheld; printenv is, denied or not", () => {
    const { pass1, stored, serverOnly } = run("builtin", compileRuleSet());
    expect(pass1.withheld).toEqual({ toolu_denied: "secret-output" });
    for (const records of [stored, serverOnly]) {
      const t = byId(records);
      expect(t.toolu_secret?.withheld).toBeUndefined();
      expect(t.toolu_git?.withheld).toBeUndefined();
      expect(t.toolu_denied).toMatchObject({
        content: "[redacted:secret-output]",
        withheld: "secret-output",
        ok: false,
      });
      expect(t.toolu_fail?.withheld).toBeUndefined();
    }
    expect(RAW).toContain("T3_TOKEN=synthetic-abc");
  });

  it("with an org glob `*.env`: the service.env call is withheld in storage only", () => {
    const { pass1, stored, serverOnly } = run(
      "org *.env",
      redactionRules({ sensitive_files: ["*.env"] }),
    );
    expect(pass1.withheld).toEqual({
      toolu_secret: "sensitive-file",
      toolu_denied: "secret-output",
    });
    expect(pass1.text).not.toContain("synthetic-abc");
    for (const records of [stored, serverOnly]) {
      const t = byId(records);
      expect(t.toolu_secret).toMatchObject({
        content: "[redacted:sensitive-file]",
        withheld: "sensitive-file",
        ok: true,
      });
      expect(t.toolu_git?.withheld).toBeUndefined();
      expect(t.toolu_git?.content).toContain("abc1234 first");
      expect(JSON.stringify(records)).not.toContain("synthetic-abc");
    }
    show("[org *.env] STORED tool records (server only)", toolRecords(serverOnly));
    expect(RAW).toContain("T3_TOKEN=synthetic-abc");
  });
});
