/** `seshi serve` on a LanceDB index starts its DuckDB `sql` workers in the background as it
 * starts. A SIGTERM while one is still starting stops it with the server: the handler is in
 * place before the instance starts anything, so no worker outlives the process. */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../../../..");

let dir: string;
let server: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seshi-serve-shutdown-"));
});
afterEach(async () => {
  server?.kill("SIGKILL");
  await server?.exited;
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("seshi serve stops its sql workers on SIGTERM", () => {
  it("while a DuckDB worker is still starting", async () => {
    const pidFile = join(dir, "worker.pid");
    // A DuckDB worker that never finishes starting: it writes its pid and waits.
    const worker = join(dir, "worker.ts");
    writeFileSync(
      worker,
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
await new Promise(() => setInterval(() => {}, 1_000));
`,
    );
    // The -sql build's entry (main-server-sql.ts), with that worker as its DuckDB.
    const entry = join(dir, "main.ts");
    writeFileSync(
      entry,
      `import { lanceIndex, provideLance } from ${JSON.stringify(join(ROOT, "packages/ts/search/lance/src/index.ts"))};
import { provideSql } from ${JSON.stringify(join(ROOT, "packages/ts/search/src/backends.ts"))};
import { start } from ${JSON.stringify(join(ROOT, "apps/seshi/src/main.ts"))};
provideLance(lanceIndex);
provideSql({
  script: ${JSON.stringify(worker)},
  warm: async () => {},
  run: async (request) => ({ id: request.id, ok: false, error: { kind: "internal", message: "" } }),
});
start();
`,
    );
    const config = join(dir, "seshi.toml");
    writeFileSync(
      config,
      `[server]
listen = "127.0.0.1:0"
[store]
url = "file://${join(dir, "bucket")}"
[search]
backend = "lance"
`,
      { mode: 0o600 },
    );
    server = Bun.spawn(["bun", entry, "serve", "--config", config], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? "", HOME: dir },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    while (!existsSync(pidFile) || readFileSync(pidFile, "utf8") === "") {
      if (server.exitCode !== null) {
        throw new Error(`server stopped: ${await new Response(server.stderr).text()}`);
      }
      await Bun.sleep(20);
    }
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(alive(pid)).toBe(true);
    server.kill("SIGTERM");
    expect(await server.exited).toBe(0);
    // The pool's close waited for the worker to exit.
    expect(alive(pid)).toBe(false);
  }, 30_000);
});
