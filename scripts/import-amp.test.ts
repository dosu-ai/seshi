import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      uploads.push((await request.json()) as Upload);
      return answers.shift() ?? Response.json({ status: "stored" });
    },
  });
  onTestFinished(() => {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(
    join(dir, "amp"),
    `#!/bin/sh
echo "$@" >> calls
echo 'private CLI error' >&2
test -z "$SESHI_TOKEN$OTEL_EXPORTER_OTLP_HEADERS" || exit 1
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
  };
  async function run(ids: string, ...flags: string[]) {
    writeFileSync(join(dir, "approved"), ids);
    const script = join(import.meta.dirname, "import-amp.ts");
    const child = Bun.spawn([process.execPath, script, "--ids", "approved", ...flags], {
      cwd: dir,
      env,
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
  return { dir, env, run, uploads, answers };
}

// The fake CLI is a shell script.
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
    expect(result.err).toBe("");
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
