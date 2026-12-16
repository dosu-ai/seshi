import { parseArgs } from "node:util";
import { HttpSeshi } from "@seshi/client";
import { ampThread, ampUploadFields } from "@seshi/integration-amp";
import { SessionConflict } from "@seshi/model";

const USAGE = `usage: seshi local exec -- bun scripts/import-amp.ts [--ids <file> | --replace | --rebuild]
Read one full Amp export from stdin, or export the thread IDs in a file (one per line).
Only use --replace for edited history or --rebuild for late usage. See docs/amp.md.`;

const THREAD_ID = /^T-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

async function approvedIds(file: string) {
  const lines = (await Bun.file(file).text())
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!lines.length || lines.some((id) => !THREAD_ID.test(id))) throw new Error("invalid list");
  return new Set(lines);
}

// Preserve Amp's proxy settings, but keep local exec's API and OTLP credentials out of Amp.
const ampEnv = { ...process.env };
for (const key of Object.keys(ampEnv)) {
  if (key.startsWith("SESHI_") || key.startsWith("OTEL_")) delete ampEnv[key];
}

async function exportThread(id: string) {
  const child = Bun.spawn(["amp", "threads", "export", id], {
    env: ampEnv,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 120_000,
  });
  const [code, text] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (code !== 0) throw new Error("export failed");
  return text;
}

try {
  const {
    values: { ids, replace, rebuild, help },
  } = parseArgs({
    options: {
      ids: { type: "string" },
      replace: { type: "boolean" },
      rebuild: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (help) {
    console.log(USAGE);
    process.exit(0);
  }
  if ((ids !== undefined && (replace || rebuild)) || (replace && rebuild)) {
    throw new Error("use only one of --ids, --replace and --rebuild");
  }
  const { SESHI_SERVER: server, SESHI_TOKEN: token, SESHI_LOCAL_DIR: dir } = process.env;
  if (!dir || !token || !server || !/^http:\/\/127\.0\.0\.1:\d+$/.test(server)) {
    throw new Error("run inside `seshi local exec -- bun scripts/import-amp.ts`");
  }
  // Bun's fetch otherwise sends loopback requests through HTTP_PROXY too.
  process.env.NO_PROXY = process.env.no_proxy = "127.0.0.1";
  const local = new HttpSeshi({
    server,
    token,
    fetch: (url, options) => fetch(url, { ...options, redirect: "error" }),
  });
  const counts = { accepted: 0, filtered: 0, dropped: 0, conflict: 0, failed: 0 };
  for (const expected of ids === undefined ? [undefined] : await approvedIds(ids)) {
    try {
      const transcript = expected ? await exportThread(expected) : await Bun.stdin.text();
      const { id, thread } = ampThread(JSON.parse(transcript));
      if (!THREAD_ID.test(id) || (expected && id !== expected)) throw new Error("wrong thread");
      const { status } = await local.ingest({
        ...ampUploadFields(thread),
        format: "amp",
        encoding: "json",
        session_id: id,
        visibility: "owner",
        transcript,
        replace,
        rebuild,
      });
      // An identical resend replays the first answer, including its "stored" status.
      if (status === "stored" || status === "duplicate" || status === "unchanged")
        counts.accepted++;
      else if (status === "filtered" || status === "dropped") counts[status]++;
      else counts.failed++;
    } catch (error) {
      // CLI, JSON and server errors can all contain transcript text.
      if (error instanceof SessionConflict) counts.conflict++;
      else counts.failed++;
    }
  }
  console.log(JSON.stringify(counts));
  if (counts.failed || counts.conflict || counts.filtered || counts.dropped) process.exitCode = 1;
} catch {
  console.error("import-amp: check the running sandbox, ID file and arguments");
  console.error(USAGE);
  process.exitCode = 1;
}
