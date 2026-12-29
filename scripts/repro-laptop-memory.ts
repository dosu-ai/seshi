/**
 * Reproduce the laptop processes' memory use with synthetic sessions, in a throwaway HOME.
 *
 *   bun run build
 *   bun scripts/repro-laptop-memory.ts [--sessions 8] [--mb 150] [--idle 60] [--bin dist/seshi]
 *
 * It runs the real CLI in serverless mode against a folder bucket and prints the resident memory
 * (start, peak, settled) of four phases. `--sessions 24` takes phases 2 and 3 to about 10 GB on
 * Linux, so give the machine 24 GB.
 *
 *   1. backfill   the daemon uploads every session, then sits idle
 *   2. reindex    the same bucket with no search index, as on a new machine, after a changed
 *                 `search.scope` or an index layout change: the daemon builds the index
 *   3. blocked    the same, when the index file cannot grow past 64 MiB, as on a disk without room
 *                 for it: each failed build is tried again about a minute after it began, so the
 *                 memory never stays down (sampled for four idle periods)
 *   4. explore    `seshi explore` with the Doctor view of five sessions opened, then left alone
 *
 * Phases 2 and 3 grow with the text behind one page of the change feed (500 entries), which the
 * indexer holds until it commits; phase 4 with the four sessions `ExploreApi` keeps open.
 * Needs about 3 × sessions × mb of free disk. Reads no real transcript.
 */
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    sessions: { type: "string", default: "8" },
    mb: { type: "string", default: "150" },
    idle: { type: "string", default: "60" },
    bin: { type: "string", default: "dist/seshi" },
  },
});
const sessions = Number(values.sessions);
const bytes = Number(values.mb) * 1e6;
const idleMs = Number(values.idle) * 1000;
const bin = resolve(values.bin);
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

const home = mkdtempSync(join(tmpdir(), "seshi-memory-"));
const cwd = join(home, "work", "repo");
const projects = join(home, ".claude", "projects", "-repo");
const state = join(home, ".local", "state", "seshi", "state.json");
const log = join(home, ".local", "state", "seshi", "capture.log");
for (const dir of [cwd, projects]) mkdirSync(dir, { recursive: true });
const env = {
  PATH: process.env.PATH ?? "",
  HOME: home,
  XDG_CONFIG_HOME: join(home, ".config"),
  XDG_STATE_HOME: join(home, ".local", "state"),
  XDG_CACHE_HOME: join(home, ".cache"),
  CLAUDE_CONFIG_DIR: join(home, ".claude"),
  SESHI_KEYCHAIN: "false",
};

const idOf = (n: number) => `a${String(n).padStart(7, "0")}-0000-4000-8000-000000000000`;

/** Turns with an arrow in their text, as agents write: one such character makes the engine keep
 * the whole string at two bytes a character. */
function writeTranscript(n: number): void {
  const fd = openSync(join(projects, `${idOf(n)}.jsonl`), "w");
  const now = Date.now() + 1000;
  let written = 0;
  for (let i = 0; written < bytes; i++) {
    const text = (salt: number) =>
      `step ${n}.${i}.${salt} → ${"the parser reads one token stream and returns a typed value ".repeat(1 + ((i + salt) % 90))}`;
    const line = (type: string, content: unknown, extra = {}) =>
      `${JSON.stringify({ type, uuid: `${type}${i}`, timestamp: new Date(now + i).toISOString(), cwd, sessionId: idOf(n), message: { role: type, content, ...extra } })}\n`;
    written += writeSync(
      fd,
      line("user", text(1)) +
        line(
          "assistant",
          [
            { type: "text", text: text(2) },
            { type: "tool_use", id: `toolu_${i}`, name: "Bash", input: { command: "cat m.ts" } },
          ],
          { model: "claude-verify" },
        ) +
        line("user", [{ type: "tool_result", tool_use_id: `toolu_${i}`, content: text(3) }]),
    );
  }
  closeSync(fd);
}

async function cli(...args: string[]): Promise<void> {
  const proc = Bun.spawn([bin, ...args], {
    env: { ...env, SESHI_NO_UPLOADER: "1" },
    cwd: home,
    stdout: "ignore",
    stderr: "inherit",
  });
  if ((await proc.exited) !== 0) throw new Error(`seshi ${args.join(" ")} failed`);
}

function rssMb(pid: number): number {
  const ps = Bun.spawnSync(["ps", "-o", "rss=", "-p", String(pid)]);
  return Math.round(Number(ps.stdout.toString().trim()) / 1024);
}

/** Run seshi while `work` does, then leave it alone for `idleMs`, sampling its memory. */
async function phase(
  name: string,
  args: string[],
  work: () => Promise<void>,
  command = [bin],
): Promise<void> {
  const out = join(home, `${name}.out`);
  const proc = Bun.spawn([...command, ...args], {
    env,
    cwd: home,
    stdout: Bun.file(out),
    stderr: "ignore",
  });
  await sleep(300);
  const start = rssMb(proc.pid);
  let peak = start;
  const timer = setInterval(() => {
    peak = Math.max(peak, rssMb(proc.pid));
  }, 250);
  try {
    await work();
    await sleep(idleMs);
    const settled = rssMb(proc.pid);
    console.log(
      `${name.padEnd(9)} start ${start} MB  peak ${peak} MB  after ${values.idle}s idle ${settled} MB`,
    );
  } finally {
    clearInterval(timer);
    proc.kill();
    await proc.exited;
  }
}

async function until(done: () => boolean): Promise<void> {
  while (!done()) await sleep(500);
}
function forgetIndex(): void {
  rmSync(join(home, ".cache", "seshi", "search"), { recursive: true, force: true });
  rmSync(log, { force: true });
}
const indexed = () => (existsSync(log) ? readFileSync(log, "utf8") : "").match(/indexed [1-9]/g);

try {
  await cli("init", "--serverless", "--url", `file://${join(home, "bucket")}`, "--owner", "lab");
  await cli("capture", "install", "claude-code");
  for (let n = 0; n < sessions; n++) writeTranscript(n);
  console.log(`${sessions} sessions of ${values.mb} MB in ${home}`);

  await phase("backfill", ["daemon", "--keep-alive"], () =>
    until(() => {
      if (!existsSync(state)) return false;
      const { uploader, sessions: known } = JSON.parse(readFileSync(state, "utf8"));
      return Object.keys(known).length === sessions && uploader?.queued === 0;
    }),
  );

  forgetIndex();
  await phase("reindex", ["daemon", "--keep-alive"], () => until(() => indexed() !== null));

  forgetIndex();
  // `ulimit -f` counts 512-byte blocks; without the trap its signal would end the process.
  const small = ["sh", "-c", `trap '' XFSZ; ulimit -f 131072; exec "$0" "$@"`, bin];
  await phase("blocked", ["daemon", "--keep-alive"], () => sleep(3 * idleMs), small);
  const failed = readFileSync(log, "utf8").match(/upkeep search: failed.*/g) ?? [];
  console.log(`          ${failed.length} failed index build(s): ${failed[0] ?? "none"}`);

  await phase("explore", ["explore", "--no-open"], async () => {
    const out = join(home, "explore.out");
    await until(() => /token=/.test(readFileSync(out, "utf8")));
    const [, base, token] = /(http:\/\/[^/]+)\/\?token=(\S+)/.exec(readFileSync(out, "utf8")) ?? [];
    for (let n = 0; n < Math.min(5, sessions); n++) {
      const answer = await fetch(`${base}/api/sessions/claude-code/${idOf(n)}/records?limit=100`, {
        headers: { "x-seshi-token": token as string },
        signal: AbortSignal.timeout(600_000),
      });
      await answer.arrayBuffer();
      if (!answer.ok) appendFileSync(out, `records of ${idOf(n)}: ${answer.status}\n`);
    }
  });
} finally {
  rmSync(home, { recursive: true, force: true });
}
