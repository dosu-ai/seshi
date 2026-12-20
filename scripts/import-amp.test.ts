import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Upload } from "@seshi/model";
import { expect, it, onTestFinished } from "vitest";

const first = "T-00000000-0000-4000-8000-000000000001";
const second = `${first.slice(0, -1)}2`;
const sample = JSON.stringify({
  id: first,
  parentThreadID: "unapproved",
  messages: [{ messageId: 1, role: "user", content: [{ type: "text", text: "Check this" }] }],
});

/** Stand in for the two ends of `local exec`: an Amp CLI on PATH and a loopback server. */
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "seshi-amp-"));
  const uploads: Upload[] = [];
  const answers: Response[] = [];
  const pages: Response[] = [];
  const cursors: (string | null)[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/api/v2/user/threads") {
        cursors.push(url.searchParams.get("cursor"));
        if (request.headers.get("Authorization") !== "Bearer metadata-token")
          return new Response(null, { status: 401 });
        return pages.shift() ?? new Response(null, { status: 500 });
      }
      uploads.push((await request.json()) as Upload);
      return answers.shift() ?? Response.json({ status: "stored" });
    },
  });
  onTestFinished(() => {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });
  // Route the fixed Amp API origin to the test server without adding a production URL override.
  writeFileSync(
    join(dir, "api.js"),
    `
const send = fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input);
  if (url.origin === "https://ampcode.com") {
    return send(process.env.SESHI_SERVER + url.pathname + url.search, init);
  }
  if (url.origin !== process.env.SESHI_SERVER) throw new Error("unexpected origin");
  return send(input, init);
};`,
  );
  writeFileSync(
    join(dir, "amp"),
    `#!/bin/sh
echo "$@" >> calls
echo 'private CLI error' >&2
test -z "$SESHI_TOKEN$OTEL_EXPORTER_OTLP_HEADERS$AMP_THREADS_TOKEN" || exit 1
/bin/cat "$3"
test ! -e "$3.fail"
`,
    { mode: 0o700 },
  );
  writeFileSync(join(dir, first), sample);
  writeFileSync(join(dir, second), sample.replace(first, second));
  const env = {
    PATH: dir,
    // The raw export must go directly to loopback, even with a system HTTP proxy.
    HTTP_PROXY: "http://127.0.0.1:1",
    NO_PROXY: "",
    SESHI_TOKEN: "local-token",
    SESHI_SERVER: server.url.origin,
    SESHI_LOCAL_DIR: dir,
    OTEL_EXPORTER_OTLP_HEADERS: "local-headers",
    AMP_THREADS_TOKEN: "metadata-token",
    AMP_THREAD_ID: "T-00000000-0000-4000-8000-000000000003",
  };
  async function run(ids?: string, ...flags: string[]) {
    if (ids !== undefined) writeFileSync(join(dir, "approved"), ids);
    const args = ids === undefined ? flags : ["--ids", "approved", ...flags];
    const script = join(import.meta.dirname, "import-amp.ts");
    const child = Bun.spawn([process.execPath, "--preload", "./api.js", script, ...args], {
      cwd: dir,
      env,
      stdin: new Blob([sample]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, out, err };
  }
  const checkpoint = join(dir, "state", "seshi", "amp-sync.json");
  return { dir, env, run, uploads, answers, pages, cursors, checkpoint };
}

function row(id: string, messageCount = 1, state = "idle") {
  return { id, stats: { messageCount, userMessageCount: 1 }, agentState: { state } };
}

// The fake CLI is a shell script.
it.skipIf(process.platform === "win32")(
  "syncs all pages by default and only exports growing threads again",
  async () => {
    const { dir, run, env, pages, cursors, uploads, checkpoint } = sandbox();
    pages.push(
      Response.json({ threads: [row(first), row(env.AMP_THREAD_ID)], nextCursor: "a+b&c" }),
      Response.json({ threads: [row(first), row(second)] }),
    );
    const initial = await run();
    expect(initial.code).toBe(0);
    expect(JSON.parse(initial.out)).toEqual({
      discovered: 3,
      skipped: 1,
      deferred: 0,
      mismatched: 0,
      accepted: 2,
      failed: 0,
      conflict: 0,
      filtered: 0,
      dropped: 0,
    });
    expect(cursors).toEqual([null, "a+b&c"]);
    expect(JSON.parse(readFileSync(checkpoint, "utf8"))).toEqual({
      version: 1,
      threads: { [first]: 1, [second]: 1 },
    });
    expect(statSync(checkpoint).mode & 0o777).toBe(0o600);

    pages.push(
      Response.json({
        threads: [{ ...row(first), updatedAt: "2026-12-15T01:00:02Z" }, row(second)],
      }),
    );
    expect(JSON.parse((await run()).out)).toMatchObject({ accepted: 0, skipped: 2 });
    pages.push(Response.json({ threads: [row(first, 2, "working"), row(second)] }));
    expect(JSON.parse((await run()).out)).toMatchObject({ deferred: 1, skipped: 1 });
    const grown = JSON.parse(sample);
    grown.messages.push({
      messageId: 2,
      role: "assistant",
      createdAt: "2026-12-15T01:00:02Z",
      content: [{ type: "text", text: "OK" }],
      usage: {
        model: "m",
        inputTokens: 3,
        outputTokens: 1,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
    });
    writeFileSync(join(dir, first), JSON.stringify(grown));
    pages.push(Response.json({ threads: [row(first, 2), row(second)] }));
    expect(JSON.parse((await run()).out)).toMatchObject({ accepted: 1, skipped: 1 });
    pages.push(Response.json({ threads: [row(first)] }));
    expect(JSON.parse((await run()).out)).toMatchObject({ conflict: 1 });
    expect(readFileSync(join(dir, "calls"), "utf8")).toBe(
      `threads export ${first}\nthreads export ${second}\nthreads export ${first}\n`,
    );
    expect(uploads).toHaveLength(3);
    expect(JSON.parse(uploads[2].transcript).steps).toHaveLength(2);
    expect(JSON.parse(readFileSync(checkpoint, "utf8")).threads).toEqual({
      [first]: 2,
      [second]: 1,
    });
  },
);

it.skipIf(process.platform === "win32")(
  "retries only unresolved threads after a partial run",
  async () => {
    const { pages, answers, uploads, checkpoint, run } = sandbox();
    pages.push(Response.json({ threads: [row(first), row(second)] }));
    answers.push(
      Response.json({ status: "filtered" }),
      new Response("private response", { status: 503 }),
    );
    const partial = await run();
    expect(partial.code).toBe(1);
    expect(partial.err).toBe(`import-amp: ${second}: upload failed\n`);
    expect(JSON.parse(partial.out)).toMatchObject({ failed: 1, filtered: 1 });
    expect(JSON.parse(readFileSync(checkpoint, "utf8")).threads).toEqual({ [first]: 1 });
    pages.push(Response.json({ threads: [row(first), row(second)] }));
    expect(JSON.parse((await run()).out)).toMatchObject({ accepted: 1, skipped: 1 });
    expect(uploads.map((u) => u.session_id)).toEqual([first, second, second]);
  },
);

it.skipIf(process.platform === "win32")(
  "fails closed on broken pagination, a concurrent sync or a bad checkpoint",
  async () => {
    const { dir, pages, checkpoint, run, env, cursors } = sandbox();
    const page = { threads: [row(first)], nextCursor: "same" };
    pages.push(Response.json(page), Response.json(page));
    expect((await run()).code).toBe(1);
    expect(existsSync(checkpoint)).toBe(false);
    const lock = `${checkpoint}.~lock`;
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, `pid-${process.pid}-other`);
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    expect((await run()).err).toContain("locked");
    // A killed run's lock names a pid that is gone.
    writeFileSync(lock, "pid-999999999-killed");
    utimesSync(lock, old, old);
    pages.push(Response.json({ threads: [] }));
    expect((await run()).code).toBe(0);
    expect(existsSync(lock)).toBe(false);
    writeFileSync(checkpoint, JSON.stringify({ version: 1, threads: { [first]: -1 } }));
    expect((await run()).code).toBe(1);
    expect(existsSync(lock)).toBe(false);
    expect(cursors).toEqual([null, "same", null]);
    env.AMP_THREADS_TOKEN = "";
    expect((await run()).err).toContain("AMP_THREADS_TOKEN");
    expect(existsSync(join(dir, "calls"))).toBe(false);
  },
);

it.skipIf(process.platform === "win32")(
  "only accepts destructive flags for an explicit stdin import",
  async () => {
    const { run, env, cursors, uploads, checkpoint } = sandbox();
    env.AMP_THREADS_TOKEN = "";
    expect((await run(undefined, "--replace")).code).toBe(1);
    expect((await run(undefined, "--stdin", "--replace")).code).toBe(0);
    expect(uploads).toMatchObject([{ session_id: first, replace: true }]);
    expect(cursors).toEqual([]);
    expect(existsSync(checkpoint)).toBe(false);
  },
);

it.skipIf(process.platform === "win32")(
  "replays only approved IDs, once per run, and reports counts only",
  async () => {
    const { dir, run, uploads, answers } = sandbox();
    const ids = `${first}\r\n${first}\n\n${second}\n`;
    const counts = { accepted: 2, filtered: 0, dropped: 0, conflict: 0, failed: 0 };
    expect(await run(ids)).toEqual({ code: 0, out: `${JSON.stringify(counts)}\n`, err: "" });
    expect(readFileSync(join(dir, "calls"), "utf8")).toBe(
      `threads export ${first}\nthreads export ${second}\n`,
    );
    expect(uploads[0]).toEqual({
      format: "atif",
      encoding: "json",
      visibility: "owner",
      session_id: first,
      transcript: expect.any(String),
    });
    expect(JSON.parse(uploads[0].transcript)).toEqual({
      schema_version: "ATIF-v1.8",
      session_id: first,
      agent: { name: "amp", version: "unknown" },
      steps: [{ step_id: 1, source: "user", message: "Check this" }],
    });
    expect(uploads[1]?.session_id).toBe(second);
    answers.push(Response.json({ status: "duplicate" }), Response.json({ status: "unchanged" }));
    const retry = await run(ids);
    expect(retry.code).toBe(0);
    expect(JSON.parse(retry.out)).toEqual(counts);
    expect(uploads.slice(2)).toEqual(uploads.slice(0, 2));
  },
);

it.skipIf(process.platform === "win32")(
  "rejects unsafe setup before exporting any thread",
  async () => {
    const { dir, env, run } = sandbox();
    expect((await run(`${first}\nnot-an-id`)).code).toBe(1);
    expect((await run(first, "--replace")).code).toBe(1);
    expect((await run(first, "--rebuild")).code).toBe(1);
    env.SESHI_SERVER = "https://example.invalid";
    expect((await run(first)).code).toBe(1);
    expect(existsSync(join(dir, "calls"))).toBe(false);
  },
);

it.skipIf(process.platform === "win32")(
  "skips failed or mismatched exports and never prints server errors or follows redirects",
  async () => {
    const { dir, env, run, uploads, answers } = sandbox();
    writeFileSync(join(dir, `${first}.fail`), "");
    writeFileSync(join(dir, second), sample);
    expect(JSON.parse((await run(`${first}\n${second}`)).out).failed).toBe(2);
    expect(uploads).toHaveLength(0);
    writeFileSync(join(dir, second), sample.replace(first, second));
    answers.push(
      Response.json(
        { error: { code: "conflict", message: "private server error" } },
        { status: 409 },
      ),
    );
    const result = await run(`${first}\n${second}`);
    expect(result.code).toBe(1);
    expect(result.err).toBe(
      `import-amp: ${first}: export failed\nimport-amp: ${second}: seshi refused a rewrite of stored history\n`,
    );
    expect(JSON.parse(result.out)).toEqual({
      accepted: 0,
      filtered: 0,
      dropped: 0,
      conflict: 1,
      failed: 1,
    });
    answers.push(Response.redirect(`${env.SESHI_SERVER}/elsewhere`, 307));
    expect((await run(second)).code).toBe(1);
    expect(uploads).toHaveLength(2);
  },
);

it.skipIf(process.platform === "win32")(
  "imports an idle thread whose listed count differs from its export and names conflicts",
  async () => {
    const { pages, uploads, checkpoint, run } = sandbox();
    pages.push(Response.json({ threads: [row(first, 3)] }));
    const mismatched = await run();
    expect(mismatched.code).toBe(0);
    expect(JSON.parse(mismatched.out)).toMatchObject({ mismatched: 1, accepted: 1 });
    expect(uploads).toHaveLength(1);
    expect(JSON.parse(readFileSync(checkpoint, "utf8")).threads).toEqual({ [first]: 3 });
    pages.push(Response.json({ threads: [row(first, 2)] }));
    const shrunk = await run();
    expect(shrunk.code).toBe(1);
    expect(shrunk.err).toBe(
      `import-amp: ${first}: thread has fewer messages than last time (edited?)\n`,
    );
    expect(uploads).toHaveLength(1);
  },
);

it.skipIf(process.platform === "win32")(
  "remembers a thread it can't convert and retries it only after it grows",
  async () => {
    const { dir, pages, uploads, checkpoint, run } = sandbox();
    const broken = JSON.parse(sample);
    broken.messages.push({ messageId: 2, role: "user", content: [{ type: "new" }] });
    writeFileSync(join(dir, first), JSON.stringify(broken));
    pages.push(Response.json({ threads: [row(first, 2)], nextCursor: null }));
    const failed = await run();
    expect(failed.code).toBe(1);
    expect(failed.err).toContain(`import-amp: ${first}: message 2, block 1`);
    expect(failed.err).toContain("skipped until the thread grows");
    expect(JSON.parse(readFileSync(checkpoint, "utf8")).threads).toEqual({ [first]: 2 });
    pages.push(Response.json({ threads: [row(first, 2)] }));
    const again = await run();
    expect(again.code).toBe(0);
    expect(JSON.parse(again.out)).toMatchObject({ skipped: 1, failed: 0 });
    expect(readFileSync(join(dir, "calls"), "utf8")).toBe(`threads export ${first}\n`);
    expect(uploads).toHaveLength(0);
  },
);
