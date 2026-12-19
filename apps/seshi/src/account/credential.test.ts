import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { credentialFor, NotSignedIn, sessionUsable } from "./credential";
import { type LoginProfile, Logins } from "./logins";
import { MemorySecrets } from "./secrets";

const SERVER = "https://seshi.acme.com";
const NOW = new Date("2026-11-14T12:00:00.000Z");
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000).toISOString();

let dir: string;
let logins: Logins;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seshi-credential-"));
  logins = new Logins(dir, new MemorySecrets());
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const oidcProfile = (over: Partial<LoginProfile> = {}): Omit<LoginProfile, "stored_in"> => ({
  server: SERVER,
  mode: "oidc",
  owner: "alice",
  oidc: {
    issuer: "https://idp.test",
    client_id: "seshi-cli",
    token_endpoint: "https://idp.test/token",
    flow: "device",
  },
  session: { issued_at: at(-5), expires_at: at(55) },
  device: { id: "d1", expires_at: at(60 * 24 * 90) },
  delete_fresh_seconds: 600,
  signed_in_at: at(-5),
  ...over,
});

const options = (extra: Record<string, unknown> = {}) => ({
  logins,
  env: {},
  now: () => NOW,
  ...extra,
});

describe("which session token is usable (X5.3)", () => {
  it("is one not about to expire, and for a delete one issued in the last ten minutes", () => {
    const p = { ...oidcProfile(), stored_in: "memory" } as LoginProfile;
    expect(sessionUsable(p, "read", NOW)).toBe(true);
    expect(sessionUsable(p, "delete", NOW)).toBe(true);
    const old = { ...p, session: { issued_at: at(-20), expires_at: at(40) } };
    expect(sessionUsable(old, "read", NOW)).toBe(true);
    expect(sessionUsable(old, "delete", NOW)).toBe(false);
    const ending = { ...p, session: { issued_at: at(-59.5), expires_at: at(0.5) } };
    expect(sessionUsable(ending, "read", NOW)).toBe(false);
    expect(sessionUsable({ ...p, session: undefined }, "read", NOW)).toBe(false);
  });
});

describe("the credential for a purpose", () => {
  it("is the session token to read and the device token to upload", async () => {
    await logins.save(oidcProfile(), { session: "jwt", device: "seshi_d", refresh: "rt" });
    expect((await credentialFor(options(), SERVER, "read")).token).toBe("jwt");
    expect((await credentialFor(options(), SERVER, "upload")).token).toBe("seshi_d");
  });

  it("shares with the device token, never renewing through the IdP while it lasts", async () => {
    // The sign-in has expired and the IdP no longer renews it.
    await logins.save(oidcProfile({ session: { issued_at: at(-70), expires_at: at(-10) } }), {
      session: "old",
      device: "seshi_d",
      refresh: "rt",
    });
    const fetch = async () => Response.json({ error: "invalid_grant" }, { status: 400 });
    expect((await credentialFor(options({ fetch }), SERVER, "share")).token).toBe("seshi_d");
    await expect(credentialFor(options({ fetch }), SERVER, "delete")).rejects.toThrow(
      /no longer renews the session/,
    );
    // Without a usable device token it falls back to the sign-in.
    await logins.save(oidcProfile({ device: { id: "d1", expires_at: at(-1) } }), {
      session: "jwt",
      device: "seshi_d",
    });
    expect((await credentialFor(options(), SERVER, "share")).token).toBe("jwt");
  });

  it("reads with the device token when the sign-in has run out and cannot be renewed", async () => {
    // The device token reads its owner's own sessions (X5.10).
    await logins.save(oidcProfile({ session: { issued_at: at(-70), expires_at: at(-10) } }), {
      session: "old",
      device: "seshi_d",
      refresh: "rt",
    });
    let asked = 0;
    const fetch = async () => {
      asked++;
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    };
    const read = await credentialFor(options({ fetch }), SERVER, "read");
    expect(read.token).toBe("seshi_d");
    expect(read.fallback).toMatch(
      /sign-in for https:\/\/seshi.acme.com has run out .* device token, which sees only your own sessions: run seshi login/,
    );
    // The refused refresh token is forgotten, so the next read does not ask the IdP again.
    expect(await logins.secret(SERVER, "refresh")).toBeNull();
    expect((await credentialFor(options({ fetch }), SERVER, "read")).token).toBe("seshi_d");
    expect(asked).toBe(1);
    // Reading another owner's sessions never falls back: the device token finds none of theirs.
    await expect(credentialFor(options({ fetch }), SERVER, "read_others")).rejects.toThrow(
      /has expired/,
    );
    // An IdP that cannot be reached is no reason to stop reading one's own, nor to forget it.
    await logins.update(SERVER, {}, { refresh: "rt" });
    const down = async (): Promise<Response> => {
      throw new TypeError("fetch failed");
    };
    const offline = await credentialFor(options({ fetch: down }), SERVER, "read");
    expect(offline.token).toBe("seshi_d");
    expect(offline.fallback).toContain("cannot reach the IdP");
    expect(await logins.secret(SERVER, "refresh")).toBe("rt");
    // Only a device token: no sign-in at all.
    await logins.save(oidcProfile({ session: undefined }), { device: "seshi_d" });
    expect((await credentialFor(options(), SERVER, "read")).token).toBe("seshi_d");
    // A delete still needs a fresh sign-in.
    await expect(credentialFor(options(), SERVER, "delete")).rejects.toThrow(/has expired/);
    // An expired device token is no fallback.
    await logins.save(
      oidcProfile({ session: undefined, device: { id: "d1", expires_at: at(-1) } }),
      { device: "seshi_d" },
    );
    await expect(credentialFor(options(), SERVER, "read")).rejects.toThrow(/has expired/);
  });

  it("refuses an expired device token: signing in renews it", async () => {
    await logins.save(oidcProfile({ device: { id: "d1", expires_at: at(-1) } }), {
      device: "seshi_d",
    });
    await expect(credentialFor(options(), SERVER, "upload")).rejects.toThrow(
      /device token for https:\/\/seshi.acme.com has expired: run seshi login/,
    );
  });

  it("renews through the refresh token and the exchange, keeping a rotated refresh token", async () => {
    await logins.save(oidcProfile({ session: { issued_at: at(-70), expires_at: at(-10) } }), {
      session: "old",
      refresh: "rt1",
    });
    // An IdP that honours only the stored refresh token, and a server whose exchange takes only
    // the ID token the IdP issued, with its nonce.
    const claims = Buffer.from(JSON.stringify({ nonce: "n1" })).toString("base64url");
    const idToken = `h.${claims}.s`;
    const fetch = async (url: string, init?: RequestInit) => {
      if (url === "https://idp.test/token") {
        const form = new URLSearchParams(String(init?.body));
        if (form.get("refresh_token") !== "rt1") {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        return Response.json({ id_token: idToken, refresh_token: "rt2" });
      }
      const body = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array));
      if (
        url !== `${SERVER}/v1/auth/exchange` ||
        body.id_token !== idToken ||
        body.nonce !== "n1"
      ) {
        return Response.json({ error: { code: "unauthorized" } }, { status: 401 });
      }
      return Response.json({
        session_token: "new",
        expires_at: at(60),
        owner: "alice",
        role: "member",
        scopes: ["sessions:read"],
      });
    };
    const credential = await credentialFor(options({ fetch }), SERVER, "read");
    expect(credential.token).toBe("new");
    expect(await logins.secret(SERVER, "refresh")).toBe("rt2");
    expect(await logins.secret(SERVER, "session")).toBe("new");
    expect(logins.get(SERVER)?.session).toEqual({
      issued_at: NOW.toISOString(),
      expires_at: at(60),
    });
  });

  it.each([200, 401])(
    "discards an in-flight renewal after a new login, exchange status %i",
    async (status) => {
      const { oidc: _, ...base } = oidcProfile({
        session: { issued_at: at(-70), expires_at: at(-10) },
      });
      const profile = { ...base, github: { url: "https://github.com", client_id: "Ov23li" } };
      await logins.save(profile, { session: "expired", refresh: "alice-refresh" });
      const fetch = async () => {
        // Even two sign-ins stamped the same millisecond must be distinct generations.
        await logins.save(
          { ...profile, owner: "bob" },
          { session: "bob-session", refresh: "bob-refresh", device: "bob-device" },
        );
        return status === 401
          ? Response.json({ error: { code: "unauthorized" } }, { status })
          : Response.json({
              session_token: "alice-session",
              expires_at: at(60),
              owner: "alice",
              role: "member",
              scopes: ["sessions:read"],
            });
      };
      await expect(credentialFor(options({ fetch }), SERVER, "read")).rejects.toThrow(NotSignedIn);
      expect(logins.get(SERVER)?.owner).toBe("bob");
      expect(await logins.secret(SERVER, "session")).toBe("bob-session");
      expect(await logins.secret(SERVER, "refresh")).toBe("bob-refresh");
    },
  );

  it("renews a GitHub sign-in by exchanging the GitHub token again, and forgets one refused", async () => {
    const { oidc: _, ...base } = oidcProfile({
      session: { issued_at: at(-70), expires_at: at(-10) },
    });
    await logins.save(
      { ...base, github: { url: "https://github.com", client_id: "Ov23li" } },
      { session: "old", refresh: "gho_1", device: "seshi_d" },
    );
    let member = true;
    const fetch = async (url: string, init?: RequestInit) => {
      const body = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array));
      if (url !== `${SERVER}/v1/auth/exchange` || body.github_token !== "gho_1" || !member) {
        return Response.json(
          { error: { code: "unauthorized", message: "not an active member of acme" } },
          { status: 401 },
        );
      }
      return Response.json({
        session_token: "new",
        expires_at: at(60),
        owner: "alice",
        role: "member",
        scopes: ["sessions:read"],
      });
    };
    expect((await credentialFor(options({ fetch }), SERVER, "delete")).token).toBe("new");
    expect(await logins.secret(SERVER, "refresh")).toBe("gho_1");
    // Out of the org: the next renewal is refused, and the token is not tried again.
    member = false;
    await logins.update(SERVER, { session: { issued_at: at(-70), expires_at: at(-10) } }, {});
    await expect(credentialFor(options({ fetch }), SERVER, "delete")).rejects.toThrow(
      /refused the renewed sign-in/,
    );
    expect(await logins.secret(SERVER, "refresh")).toBeNull();
  });

  it("asks for a sign-in when there is nothing to renew with, or the server refuses", async () => {
    await logins.save(oidcProfile({ session: { issued_at: at(-70), expires_at: at(-10) } }), {
      session: "old",
    });
    await expect(credentialFor(options(), SERVER, "read")).rejects.toThrow(
      /session .* has expired/,
    );
    await logins.update(SERVER, {}, { refresh: "rt" });
    const fetch = async (url: string) =>
      url.endsWith("/token")
        ? Response.json({ id_token: "a.e30.c" })
        : Response.json({ error: { code: "unauthorized" } }, { status: 401 });
    await expect(credentialFor(options({ fetch }), SERVER, "read")).rejects.toThrow(
      /refused the renewed sign-in/,
    );
  });

  it("is the org key with the username resolved now, or a pasted token", async () => {
    await logins.save({ server: SERVER, mode: "org_key", signed_in_at: at(0) }, { org_key: "k" });
    const key = await credentialFor(
      options({ configuredUser: { user: "bob@acme.com", from: "SESHI_USER" } }),
      SERVER,
      "upload",
    );
    expect(key).toMatchObject({ token: "k", user: "bob@acme.com" });
    expect(
      (
        await credentialFor(
          options({ configuredUser: { user: "alice", from: "config" } }),
          SERVER,
          "read",
        )
      ).user,
    ).toBe("alice");
    await logins.save({ server: SERVER, mode: "token", signed_in_at: at(0) }, { token: "t" });
    expect(await credentialFor(options(), SERVER, "delete")).toMatchObject({ token: "t" });
  });

  it("is not signed in without a login, or when its secret is gone", async () => {
    await expect(credentialFor(options(), SERVER, "read")).rejects.toBeInstanceOf(NotSignedIn);
    await logins.save({ server: SERVER, mode: "token", signed_in_at: at(0) }, {});
    await expect(credentialFor(options(), SERVER, "read")).rejects.toThrow(/stored credential/);
  });
});

describe("the managed org key (fleet rollout)", () => {
  const managed = (read: () => string, server = SERVER) => ({
    managedOrgKey: { server, file: "/etc/seshi/org-key", read },
  });
  const user = { configuredUser: { user: "alice@acme.com", from: "config" as const } };

  it("uploads with the org key when the user has not signed in", async () => {
    const credential = await credentialFor(
      options({ ...managed(() => "org-key\n"), ...user }),
      SERVER,
      "upload",
    );
    expect(credential.token).toBe("org-key");
    expect(credential.user).toBe("alice@acme.com");
    expect(credential.profile.mode).toBe("org_key");
  });

  it("is never sent to another server", async () => {
    await expect(
      credentialFor(
        options({ ...managed(() => "k", "https://other.example"), ...user }),
        SERVER,
        "upload",
      ),
    ).rejects.toBeInstanceOf(NotSignedIn);
  });

  it("gives way to the user's own sign-in", async () => {
    await logins.save(oidcProfile(), { session: "jwt", device: "seshi_d", refresh: "rt" });
    const credential = await credentialFor(
      options({ ...managed(() => "k"), ...user }),
      SERVER,
      "upload",
    );
    expect(credential.token).toBe("seshi_d");
  });

  it("says why a key file cannot be used", async () => {
    const unreadable = managed(() => {
      throw new Error("can be written by its group or others");
    });
    await expect(
      credentialFor(options({ ...unreadable, ...user }), SERVER, "upload"),
    ).rejects.toThrow(/managed org key \(\/etc\/seshi\/org-key\) cannot be used: can be written/);
    await expect(
      credentialFor(options({ ...managed(() => " \n"), ...user }), SERVER, "upload"),
    ).rejects.toThrow(/is empty/);
  });

  it("uses SESHI_TOKEN only when server matches normalized loopback SESHI_SERVER", async () => {
    const loopbackEnv = {
      SESHI_SERVER: "http://127.0.0.1:7300/",
      SESHI_TOKEN: "seshi_local_tok",
      SESHI_USER: "dev",
    };
    const matching = await credentialFor(
      options({ env: loopbackEnv }),
      "http://127.0.0.1:7300",
      "read",
    );
    expect(matching.token).toBe("seshi_local_tok");
    expect(matching.user).toBe("dev");

    await expect(
      credentialFor(options({ env: loopbackEnv }), "http://127.0.0.1:7301", "read"),
    ).rejects.toBeInstanceOf(NotSignedIn);
    await expect(
      credentialFor(options({ env: loopbackEnv }), "https://seshi.example", "read"),
    ).rejects.toBeInstanceOf(NotSignedIn);
  });
});
