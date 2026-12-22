/** `seshi invite` and `seshi join` against a server over HTTP (a local `Bun.serve` of the real
 * routes), without an IdP and with GitHub sign-in: an admin mints a single-use invite for one
 * person, who joins with it and is that person, and only that person, from then on. */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "@seshi/api";
import { loadConfig, serverConfigSchema } from "@seshi/config";
import { BUILTIN_FORMATS, FormatRegistry } from "@seshi/formats";
import { Instance } from "@seshi/instance";
import { ensureLayout, FsStore } from "@seshi/store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inviteLink, joinCommands, parseInviteLink } from "../account/invite-link";
import { EXIT } from "../cli/exit";
import { INTEGRATIONS } from "../integrations";
import { main } from "../main";

let dir: string;
let server: ReturnType<typeof Bun.serve>;
let instance: Instance;
let url: string;
let admin: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seshi-invite-"));
});

/** Start the server, with `env` over its config. */
async function start(env: Record<string, string> = {}): Promise<void> {
  const bucket = `file://${join(dir, "bucket")}`;
  await ensureLayout(new FsStore(bucket), { createdBy: "test" });
  const config = loadConfig(serverConfigSchema, {
    env: { SESHI_STORE__URL: bucket, SESHI_SEARCH__ENABLED: "false", ...env },
  }).config;
  instance = new Instance({
    config,
    store: new FsStore(bucket),
    storage: { url: bucket },
    formats: new FormatRegistry(BUILTIN_FORMATS),
    deployment: "test",
    roles: ["api"],
  });
  admin = (await instance.auth.initAdmin({ owner: "ops" })).admin?.token as string;
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: createApp(instance).fetch });
  url = `http://127.0.0.1:${server.port}`;
}

/** Only the tests of the commands start one. */
async function stop(): Promise<void> {
  server.stop(true);
  await instance.close();
}

afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Any seshi command, as the person whose home folder is `who`. */
async function cli(who: string, argv: string[], options: { stdin?: string } = {}) {
  const home = join(dir, who);
  mkdirSync(home, { recursive: true });
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    env: { HOME: home },
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
    integrations: async () => INTEGRATIONS,
    ...(options.stdin !== undefined ? { stdin: async () => options.stdin as string } : {}),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("invite links", () => {
  it("round-trips a link, and builds the one command to send", () => {
    const token = `seshi_${"a".repeat(20)}_${"b".repeat(43)}`;
    const link = inviteLink("https://seshi.acme.dev/", token);
    expect(link).toBe(`https://seshi.acme.dev/join#${token}`);
    expect(parseInviteLink(link)).toEqual({ server: "https://seshi.acme.dev", invite: token });
    expect(parseInviteLink(`https://acme.dev/seshi/join#${token}`)?.server).toBe(
      "https://acme.dev/seshi",
    );
    expect(parseInviteLink(`https://seshi.acme.dev/join/#${token}`)?.server).toBe(
      "https://seshi.acme.dev",
    );
    expect(parseInviteLink("https://seshi.acme.dev/join#nope")).toBeUndefined();
    expect(parseInviteLink(`https://seshi.acme.dev/other#${token}`)).toBeUndefined();
    expect(joinCommands(link).sh).toBe(
      `curl -fsSL https://github.com/dosu-ai/seshi/releases/latest/download/install.sh | sh -s -- --join '${link}'`,
    );
  });
});

describe("seshi invite and seshi join, without an IdP", () => {
  beforeEach(() => start());
  afterEach(stop);

  it("joins as the person named, once", async () => {
    expect(
      (await cli("ops", ["login", "--server", url, "--token", "-"], { stdin: admin })).code,
    ).toBe(EXIT.ok);
    const made = await cli("ops", ["invite", "alice", "--json"]);
    expect(made.code, made.err).toBe(EXIT.ok);
    const invite = JSON.parse(made.out) as { link: string; for: string; commands: { sh: string } };
    expect(invite.for).toBe("alice");
    expect(invite.link.startsWith(`${url}/join#seshi_`)).toBe(true);
    expect(invite.commands.sh).toContain(`--join '${invite.link}'`);
    expect((await cli("ops", ["tokens", "create", "invite", "--owner", "bob"])).err).toContain(
      "seshi invite <owner>",
    );
    const listed = await cli("ops", ["tokens", "ls", "--kind", "invite"]);
    expect(listed.out).toContain("invite for alice");

    const joined = await cli("alice", ["join", invite.link, "--no-capture", "--json"]);
    expect(joined.code, joined.err).toBe(EXIT.ok);
    expect(JSON.parse(joined.out)).toMatchObject({
      server: url,
      owner: "alice",
      mode: "token",
      capture: "skipped",
    });
    const me = JSON.parse((await cli("alice", ["whoami", "--json"])).out);
    expect(me.identity).toMatchObject({ owner: "alice", owner_basis: "verified", kind: "device" });

    // Single-use: someone else holding the same link gets nothing.
    const again = await cli("mallory", ["join", invite.link, "--no-capture"]);
    expect(again.code).toBe(EXIT.auth);
    expect(again.err).toContain("refused the invite");
    // An invite is no credential of its own.
    const token = invite.link.split("#")[1] as string;
    const asToken = await cli("mallory", ["login", "--server", url, "--token", "-"], {
      stdin: token,
    });
    expect(asToken.code).toBe(EXIT.auth);
  });

  it("refuses an invite that names no one, and links that are not invites", async () => {
    await cli("ops", ["login", "--server", url, "--token", "-"], { stdin: admin });
    const anyone = await cli("ops", ["invite"]);
    expect(anyone.code).not.toBe(EXIT.ok);
    expect(anyone.err).toContain("names who it is for");
    const bad = await cli("alice", ["join", `${url}/join#nope`]);
    expect(bad.code).toBe(EXIT.usage);
    const clear = await cli("alice", [
      "join",
      `http://seshi.acme.dev/join#seshi_${"a".repeat(20)}_${"b".repeat(43)}`,
    ]);
    expect(clear.err).toContain("plain http");
  });

  it("serves a page that shows the command, with the invite kept out of the request", async () => {
    const page = await fetch(`${url}/join`);
    expect(page.status).toBe(200);
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    const html = await page.text();
    expect(html).toContain("--join");

    // The page's script, run against links as a browser parses them.
    const script = (/<script>([\s\S]*)<\/script>/.exec(html) as RegExpExecArray)[1] as string;
    const commandFor = (href: string): string | null => {
      const parsed = new URL(href);
      const pre: Record<string, { textContent: string | null }> = {
        sh: { textContent: null },
        ps: { textContent: null },
      };
      new Function("location", "document", "URL", script)(
        parsed,
        { getElementById: (id: string) => pre[id] },
        URL,
      );
      return pre.sh?.textContent ?? null;
    };
    const token = `seshi_${"a".repeat(20)}_${"b".repeat(43)}`;
    expect(commandFor(`https://seshi.acme.dev/join#${token}`)).toContain(
      `--join 'https://seshi.acme.dev/join#${token}'`,
    );
    expect(commandFor(`https://seshi.acme.dev/join/#${token}`)).toContain(
      `--join 'https://seshi.acme.dev/join#${token}'`,
    );
    // A crafted link puts nothing of its own into the command.
    expect(commandFor(`https://x'&id&'@seshi.acme.dev/join#${token}`)).toBeNull();
    expect(commandFor(`https://seshi.acme.dev/join?x='$(id)'#${token}`)).not.toContain("id)");
    expect(commandFor(`https://seshi.acme.dev/a'b/join#${token}`)).toBeNull();
    expect(commandFor(`https://seshi.acme.dev/join#nope`)).toBeNull();
  });
});

describe("seshi join, with GitHub sign-in", () => {
  /** A GitHub Enterprise Server: the device flow, which `signedIn` completes, and the API the
   * server asks whose the token is. Each person's token is `gho_<login>`. */
  let github: ReturnType<typeof Bun.serve>;
  let signedIn: string;

  beforeEach(async () => {
    github = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const { pathname } = new URL(request.url);
        if (pathname === "/login/device/code") {
          return Response.json({
            device_code: "dc",
            user_code: "WDJB-MJHT",
            verification_uri: `http://127.0.0.1:${github.port}/login/device`,
            interval: 0,
            expires_in: 900,
          });
        }
        if (pathname === "/login/oauth/access_token") {
          return Response.json({ access_token: `gho_${signedIn}`, scope: "read:org" });
        }
        const login = /^Bearer gho_(\w+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
        if (login === undefined) return new Response("", { status: 401 });
        if (pathname === "/api/v3/user") return Response.json({ id: 1, login, type: "User" });
        if (pathname === "/api/v3/user/memberships/orgs/acme") {
          return Response.json({ state: "active" });
        }
        return new Response("", { status: 404 });
      },
    });
    await start({
      SESHI_AUTH__GITHUB__CLIENT_ID: "Ov23li",
      SESHI_AUTH__GITHUB__ORGS: "acme",
      SESHI_AUTH__GITHUB__URL: `http://127.0.0.1:${github.port}`,
      SESHI_AUTH__SESSION_KEYS__K1: "k".repeat(32),
    });
    await cli("ops", ["login", "--server", url, "--token", "-"], { stdin: admin });
  });
  afterEach(async () => {
    await stop();
    github.stop(true);
  });

  it("joins as the GitHub account that signs in, if the invite is for it", async () => {
    const made = await cli("ops", ["invite", "alice", "--json"]);
    expect(made.code, made.err).toBe(EXIT.ok);
    const { link } = JSON.parse(made.out) as { link: string };

    // The wrong account is refused, and does not use the invite up.
    signedIn = "Mallory";
    const wrong = await cli("mallory", ["join", link, "--no-capture"]);
    expect(wrong.code).toBe(EXIT.auth);
    expect(wrong.err).toContain("this invite is for alice, and you signed in as mallory");

    signedIn = "Alice";
    const joined = await cli("alice", ["join", link, "--no-capture", "--json"]);
    expect(joined.code, joined.err).toBe(EXIT.ok);
    expect(joined.err).toContain("WDJB-MJHT");
    expect(JSON.parse(joined.out)).toMatchObject({ server: url, owner: "alice", mode: "oidc" });
    const me = JSON.parse((await cli("alice", ["whoami", "--json"])).out);
    expect(me.identity).toMatchObject({ owner: "alice", owner_basis: "verified" });

    const again = await cli("alice", ["join", link, "--no-capture"]);
    expect(again.code).toBe(EXIT.auth);
    expect(again.err).toContain("refused the invite");
  });
});
