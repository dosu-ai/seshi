/** `seshi admin rebuilds [start]` against a seshi server on 127.0.0.1 whose rebuilds are manual
 * (`capture.rebuilds`), signed in as its admin, a member, or in serverless mode. */

import type { RebuildsStatus } from "@seshi/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Machine, startServer, type TestServer } from "../tooling/cli";

let server: TestServer;
let machine: Machine;
let orgKey: string;

beforeEach(async () => {
  server = await startServer({ config: '[capture]\nrebuilds = "manual"\n' });
  const made = await server.auth.initAdmin({ owner: "ops" });
  orgKey = made.org_key?.token as string;
  machine = new Machine();
  const login = await machine.seshi(["login", "--server", server.url, "--token", "-"], {
    stdin: made.admin?.token as string,
  });
  expect(login.code, login.err).toBe(0);
});

afterEach(async () => {
  machine.cleanup();
  await server.stop();
});

describe("seshi admin rebuilds", () => {
  it("shows each format closed, starts one, and shows it open", async () => {
    const before = await machine.seshi(["admin", "rebuilds"]);
    expect(before.code, before.err).toBe(0);
    expect(before.out).toContain(`Rebuilds on ${server.url} are manual`);
    expect(before.out).toMatch(/^claude-code +\S+ +closed$/m);

    const started = await machine.seshi(["admin", "rebuilds", "start", "claude-code"]);
    expect(started.code, started.err).toBe(0);
    expect(started.out).toMatch(/^Started rebuilds of claude-code \(\S+\)\.$/m);
    expect(started.out).toContain("Uploaders resend their stale sessions");

    const after = await machine.seshi(["admin", "rebuilds"]);
    expect(after.out).toMatch(
      /^claude-code +\S+ +open, started \d{4}-\d\d-\d\d \d\d:\d\d by ops$/m,
    );
    expect(after.out).toMatch(/^codex +\S+ +closed$/m);

    const all = await machine.seshi(["admin", "rebuilds", "start", "--all", "--json"]);
    expect(all.code, all.err).toBe(0);
    const status = JSON.parse(all.out) as RebuildsStatus;
    expect(status.mode).toBe("manual");
    expect(status.formats.every((f) => f.open && f.started?.by === "ops")).toBe(true);
    expect(JSON.parse((await machine.seshi(["admin", "rebuilds", "--json"])).out)).toEqual(status);
  });

  it("refuses what makes no sense, and a format the server does not read", async () => {
    for (const argv of [
      ["start"],
      ["start", "--all", "codex"],
      ["--all"],
      ["stop"],
      ["--format", "codex"],
    ]) {
      expect((await machine.seshi(["admin", "rebuilds", ...argv])).code, argv.join(" ")).toBe(2);
    }
    // An empty --server is not a URL: it never falls back to the server signed in to.
    const empty = await machine.seshi(["admin", "rebuilds", "start", "--all", "--server", ""]);
    expect(empty.code, empty.err).toBe(2);
    expect(empty.err).toContain("'' is not a server URL");
    expect(server.requests.filter((r) => r.path === "/v1/admin/rebuilds")).toEqual([]);
    const unknown = await machine.seshi(["admin", "rebuilds", "start", "claude-code", "nope"]);
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain("no normalizer for 'nope'");
    // Nothing was started.
    expect((await machine.seshi(["admin", "rebuilds"])).out).toMatch(/^claude-code +\S+ +closed$/m);
  });

  it("is refused to a member, and in serverless mode", async () => {
    const member = new Machine();
    try {
      const login = await member.seshi(["login", "--server", server.url, "--key", "-"], {
        stdin: orgKey,
        env: { SESHI_USER: "alice" },
      });
      expect(login.code, login.err).toBe(0);
      const refused = await member.seshi(["admin", "rebuilds", "start", "--all"], {
        env: { SESHI_USER: "alice" },
      });
      expect(refused.code, refused.err).toBe(5);
      expect(refused.err).toContain("not allowed");
    } finally {
      member.cleanup();
    }
    const serverless = new Machine();
    try {
      serverless.cliConfig('[serverless]\nurl = "file:///nowhere"\nowner = "me"\n');
      const refused = await serverless.seshi(["admin", "rebuilds"]);
      expect(refused.code).toBe(3);
      expect(refused.err).toContain("serverless mode");
    } finally {
      serverless.cleanup();
    }
  });
});
