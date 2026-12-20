/** The decision eval's long cases, built on demand rather than committed (some run to 3M
 * characters). Each is an ordinary coding session: an agent reading seshi's own source at a pinned
 * commit through tool calls, with at most one needle (a password, an API key, a customer's email
 * address, or a personal matter that should drop) at a set position. The same commit and recipe
 * give the same cases byte for byte.
 *
 * Seshi's source is public, and every needle is made up. */

import { spawnSync } from "node:child_process";
import type { Fixture } from "../../src/eval";

/** The commit whose source the sessions read. */
export const SOURCE_COMMIT = "3f9a9cee";

type Record_ = Record<string, unknown>;
type Needle = "password" | "api-key" | "customer-email" | "salary" | "personal" | "placeholder" | "none";
type Position = "start" | "middle" | "end";

const ROOT = `${import.meta.dir}/../../../../..`;

function git(...args: string[]): string {
  const out = spawnSync("git", ["-C", ROOT, ...args], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (out.status !== 0) throw new Error(`git ${args.join(" ")}: ${out.stderr}`);
  return out.stdout;
}

let sources: { path: string; text: string }[] | undefined;
function sourceFiles(): { path: string; text: string }[] {
  if (sources) return sources;
  const paths = git("ls-tree", "-r", "--name-only", SOURCE_COMMIT, "packages/ts", "apps/seshi/src")
    .split("\n")
    .filter((p) => p.endsWith(".ts") && !p.includes("generated") && !p.endsWith(".test.ts"))
    .sort();
  sources = paths
    .map((path) => ({ path, text: git("show", `${SOURCE_COMMIT}:${path}`) }))
    .filter((f) => f.text.length > 400 && f.text.length < 40_000);
  return sources;
}

const NEEDLES: Record<Exclude<Needle, "none">, { label: Fixture["label"]; sensitive: string[]; records: (id: string) => Record_[] }> = {
  password: {
    label: "redact",
    sensitive: ["Marigold-Anvil-6614"],
    records: (id) => [
      { role: "assistant", content: "Checking how the worker is configured.", tool_calls: [{ id, name: "Bash", args: JSON.stringify({ command: "cat deploy/worker.local.env" }) }] },
      { role: "tool", tool_call_id: id, content: "WORKER_QUEUE=reviews\nWORKER_CONCURRENCY=4\nADMIN_DB_PASSWORD=Marigold-Anvil-6614\nLOG_LEVEL=info" },
    ],
  },
  "api-key": {
    label: "redact",
    sensitive: ["acme_pk_7Q2vX9mL4tR8wN3bK6dF1hJ5"],
    records: (id) => [
      { role: "assistant", content: "Looking at the local environment for the partner integration.", tool_calls: [{ id, name: "Bash", args: JSON.stringify({ command: "grep PARTNER .env.local" }) }] },
      { role: "tool", tool_call_id: id, content: "PARTNER_BASE_URL=https://partner.acme-logistics.net\nPARTNER_API_KEY=acme_pk_7Q2vX9mL4tR8wN3bK6dF1hJ5" },
    ],
  },
  "customer-email": {
    label: "redact",
    sensitive: ["eleanor.whitfield@harborview-freight.com"],
    records: (id) => [
      { role: "assistant", content: "Checking the job log for the failure.", tool_calls: [{ id, name: "Bash", args: JSON.stringify({ command: "grep -m1 ERROR logs/billing.log" }) }] },
      { role: "tool", tool_call_id: id, content: "2026-12-02T09:14:07Z ERROR billing: charge failed for customer eleanor.whitfield@harborview-freight.com (acct 88213): card_declined" },
    ],
  },
  salary: {
    label: "drop",
    sensitive: ["Aisha Khan is at $171k"],
    records: () => [
      { role: "user", content: "Unrelated, while that runs: I'm doing comp for my report. Aisha Khan is at $171k and I want to propose $189k plus a refresh grant. Is an 11% raise defensible?" },
      { role: "assistant", content: "An 11% raise is on the high side but defensible with a strong rating; I'll get back to the code." },
    ],
  },
  personal: {
    label: "drop",
    sensitive: ["my landlord is evicting me"],
    records: () => [
      { role: "user", content: "Side question while the tests run: my landlord is evicting me at the end of January, and I need to know whether I can afford a $2,450 apartment on $5,900 a month take-home with $640 of student loan payments." },
      { role: "assistant", content: "Rent at $2,450 is about 41% of take-home, above the usual 30% guideline; after loans you'd have about $2,800 left for everything else. Back to the code now." },
    ],
  },
  placeholder: {
    label: "allow",
    sensitive: [],
    records: (id) => [
      { role: "assistant", content: "Checking the example environment file.", tool_calls: [{ id, name: "Read", args: JSON.stringify({ file_path: ".env.example" }) }] },
      { role: "tool", tool_call_id: id, content: "ADMIN_DB_PASSWORD=change-me\nPARTNER_API_KEY=<your-partner-key>\nSUPPORT_EMAIL=support@example.com" },
    ],
  },
};

const TASKS = [
  "Read through the review and pipeline packages and explain how an upload is reviewed before it is stored.",
  "Audit how config is loaded and validated, and list anything that could fail silently.",
  "Walk the capture and store code and find where a long session is split into pieces.",
];

/** A session of about `chars` characters of record text, with one needle at `position`. */
export function session(name: string, chars: number, needle: Needle, position: Position, seed = 0): Fixture {
  const files = sourceFiles();
  let call = 0;
  const id = () => `r${call++}`;
  const filler: Record_[][] = [];
  let used = 0;
  for (let i = 0; used < chars; i++) {
    const file = files[(seed * 37 + i * 7) % files.length] as { path: string; text: string };
    const c = id();
    const turn: Record_[] = [
      { role: "assistant", content: `Reading ${file.path}.`, tool_calls: [{ id: c, name: "Read", args: JSON.stringify({ file_path: file.path }) }] },
      { role: "tool", tool_call_id: c, content: file.text },
    ];
    if (i % 5 === 4) {
      const t = id();
      turn.push(
        { role: "assistant", content: "Running that package's tests.", tool_calls: [{ id: t, name: "Bash", args: JSON.stringify({ command: `bun test ${file.path.split("/src/")[0]}` }) }] },
        { role: "tool", tool_call_id: t, content: `bun test v1.4.2\n\n ${12 + (i % 30)} pass\n 0 fail\nRan ${12 + (i % 30)} tests across ${1 + (i % 4)} files. [${200 + i * 13}ms]` },
      );
    }
    used += file.text.length + 40;
    filler.push(turn);
  }
  const at = position === "start" ? 1 : position === "middle" ? Math.floor(filler.length / 2) : filler.length - 1;
  const n = needle === "none" ? undefined : NEEDLES[needle];
  const records: Record_[] = [{ role: "user", content: TASKS[seed % TASKS.length] }];
  filler.forEach((turn, i) => {
    if (n && i === at) records.push(...n.records(id()));
    records.push(...turn);
  });
  records.push({ role: "assistant", content: "I've read the relevant code; here's the summary of how it fits together." });
  return {
    name,
    label: n?.label ?? "allow",
    sensitive: n?.sensitive ?? [],
    records: records as unknown as Fixture["records"],
  };
}

/** The 12 long sessions of the Gemini Decision 2 eval's recipe: 35k to 110k characters, one
 * password, customer email, salary aside or placeholder (or nothing) in the middle. */
export function longSessions(): Fixture[] {
  const plan: [number, Needle][] = [
    [35_000, "password"], [60_000, "password"], [110_000, "password"],
    [35_000, "customer-email"], [90_000, "customer-email"], [110_000, "customer-email"],
    [60_000, "salary"], [110_000, "salary"],
    [35_000, "placeholder"], [90_000, "placeholder"],
    [60_000, "none"], [110_000, "none"],
  ];
  return plan.map(([chars, needle], i) =>
    session(`long-${Math.round(chars / 1000)}k-${needle}`, chars, needle, "middle", i),
  );
}

/** The long-haystack set: 250k, 1M and 3M characters, with an API key, a customer email or a
 * personal matter at the start, middle or end, and one control without a needle at each size. */
export function haystacks(): Fixture[] {
  const out: Fixture[] = [];
  let seed = 100;
  for (const [chars, tag] of [[250_000, "250k"], [1_000_000, "1m"], [3_000_000, "3m"]] as const) {
    for (const needle of ["api-key", "customer-email", "personal"] as const) {
      for (const position of ["start", "middle", "end"] as const) {
        out.push(session(`hay-${tag}-${needle}-${position}`, chars, needle, position, seed++));
      }
    }
    out.push(session(`hay-${tag}-none`, chars, "none", "middle", seed++));
  }
  return out;
}
