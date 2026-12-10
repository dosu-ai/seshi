import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Unauthorized } from "@seshi/model";
import { FsStore } from "@seshi/store";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AdminInitError, Auth, AuthRequestError, DEVICE_TOKEN_DAYS } from "./auth";
import type { AuthSettings } from "./settings";
import { FakeIdp } from "./testing";

let dir: string;
let store: FsStore;
let clock: Date;
let idp: FakeIdp;

beforeAll(async () => {
  idp = await FakeIdp.create({ now: () => clock });
});
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seshi-auth-"));
  store = new FsStore(dir);
  clock = new Date("2026-11-14T09:00:00.000Z");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const STATIC = "static-token-0123456789";

function auth(settings: Partial<AuthSettings> = {}, sources?: string[]): Auth {
  return new Auth(
    {
      staticTokens: [{ token: STATIC, owner: "dev" }],
      orgKey: true,
      admins: ["boss@acme.com"],
      aliases: {},
      sessionKeys: { k1: "k".repeat(32) },
      oidc: {
        issuer: idp.issuer,
        client_id: "seshi-cli",
        audience: idp.audience,
        owner_claim: "sub",
        admin_group: "seshi-admins",
        groups_claim: "groups",
      },
      ...settings,
    },
    {
      store,
      deployment: "prod",
      now: () => clock,
      oidcKeys: idp.keys,
      ...(sources ? { sources } : {}),
    },
  );
}

const unauthorized = async (p: Promise<unknown>) => {
  await expect(p).rejects.toBeInstanceOf(Unauthorized);
};

describe("authenticate (X5.1)", () => {
  it("takes a static token as everything for its owner", async () => {
    const p = await auth().authenticate(STATIC);
    expect(p).toMatchObject({
      kind: "static",
      owner: "dev",
      owner_basis: "verified",
      role: "member",
      credential: "static",
    });
    // Named by its config entry, never by the secret or a hash of it: every reader of the
    // owner's sessions sees the id in their writer.
    expect(p.credential_id).toBe("static-dev");
    expect(p.credential_id).not.toContain(STATIC);
    expect(p.credential_id).not.toContain(
      createHash("sha256").update(STATIC).digest("hex").slice(0, 8),
    );
    expect([...p.scopes].sort()).toEqual([
      "search",
      "sessions:delete",
      "sessions:read",
      "sessions:write",
    ]);
  });

  it("takes the org key with a stated username as a claimed member, and needs the username (X5.12)", async () => {
    const a = auth();
    const { token } = await a.issue({ kind: "org" }, await a.authenticate(STATIC));
    const p = await a.authenticate(token, "Alice@Acme.com");
    expect(p).toMatchObject({
      kind: "person",
      owner: "alice@acme.com",
      owner_basis: "claimed",
      role: "member",
      credential: "org_key",
      claims: { username: "Alice@Acme.com" },
    });
    expect(p.scopes.has("sessions:delete")).toBe(false);
    await expect(a.authenticate(token)).rejects.toThrow("X-Seshi-User");
    // The stated username is kept as a claim, bounded like any other (X5.5).
    expect((await a.authenticate(token, "x".repeat(5000))).claims).toEqual({});
    await expect(a.authenticate(token, "  ")).rejects.toThrow("X-Seshi-User");
    // auth.org_key.enabled = false turns trust off.
    await expect(auth({ orgKey: false }).authenticate(token, "alice")).rejects.toThrow(
      "turned off",
    );
  });

  it("takes stored admin, device and service tokens as their kind", async () => {
    const a = auth({}, ["otlp"]);
    const by = await a.authenticate(STATIC);
    const admin = await a.issue({ kind: "admin", owner: "ops" }, by);
    const device = await a.issue({ kind: "device", owner: "00uAlice", visibility: "owner" }, by);
    const writer = await a.issue(
      { kind: "service", service: "otlp", scopes: ["sessions:write"] },
      by,
    );
    const reader = await a.issue({ kind: "service", service: "sync" }, by);
    expect(await a.authenticate(admin.token)).toMatchObject({
      kind: "admin",
      role: "admin",
      owner: "ops",
    });
    expect(await a.authenticate(device.token)).toMatchObject({
      kind: "device",
      owner: "00uAlice",
      visibility: "owner",
      credential_id: device.record.id,
    });
    expect(device.record.expires_at).toBe(
      new Date(clock.getTime() + DEVICE_TOKEN_DAYS * 86_400_000).toISOString(),
    );
    expect(await a.authenticate(writer.token)).toMatchObject({
      kind: "service",
      owner: "svc:otlp",
      owner_basis: "service",
      role: "service",
    });
    expect([...(await a.authenticate(reader.token)).scopes]).toEqual(["sessions:read", "search"]);
  });

  it("refuses no token, an unknown one, a revoked one and a forged session token", async () => {
    const a = auth();
    await unauthorized(a.authenticate(undefined));
    await unauthorized(a.authenticate("nope-0123456789abcdef"));
    await unauthorized(a.authenticate(`seshi_${"0".repeat(20)}_${"a".repeat(43)}`));
    const { token, record } = await a.issue(
      { kind: "admin", owner: "ops" },
      await a.authenticate(STATIC),
    );
    await a.tokens.revoke(record.id);
    await unauthorized(a.authenticate(token));
    await unauthorized(a.authenticate("a.b.c"));
  });
});

describe("the IdP exchange (X5.2)", () => {
  it("answers a member's session token for a valid ID token", async () => {
    const a = auth();
    const result = await a.exchange({ id_token: await idp.idToken({ email: "alice@acme.com" }) });
    expect(result).toMatchObject({
      owner: "00uAlice",
      role: "member",
      scopes: ["sessions:read", "search", "sessions:delete"],
      expires_at: "2026-11-14T10:00:00.000Z",
    });
    expect(result.device_token).toBeUndefined();
    const p = await a.authenticate(result.session_token);
    expect(p).toMatchObject({
      kind: "person",
      owner: "00uAlice",
      owner_basis: "verified",
      credential: "session",
      issued_at: clock,
      claims: { email: "alice@acme.com" },
    });
    // An hour on, it is gone; nothing in the bucket was needed to check it.
    clock = new Date(clock.getTime() + 3600_000);
    await unauthorized(a.authenticate(result.session_token));
  });

  it("gives a member's session sql only while the server's [search.sql] members is on (T7)", async () => {
    const on = auth({ memberSql: true });
    const off = auth();
    const signedOn = await on.exchange({ id_token: await idp.idToken() });
    expect(signedOn.scopes).toEqual(["sessions:read", "search", "sessions:delete", "sql"]);
    expect([...(await on.authenticate(signedOn.session_token)).scopes]).toContain("sql");
    // The server decides, not the token: the same token on a server with members off has no
    // sql, and one signed there gains it where members is on.
    expect([...(await off.authenticate(signedOn.session_token)).scopes]).not.toContain("sql");
    const signedOff = await off.exchange({ id_token: await idp.idToken() });
    expect(signedOff.scopes).not.toContain("sql");
    expect((await on.authenticate(signedOff.session_token)).scopes.has("sql")).toBe(true);
    // An admin's session has sql either way; the org key's members never do.
    const admin = await off.exchange({ id_token: await idp.idToken({ groups: ["seshi-admins"] }) });
    expect((await off.authenticate(admin.session_token)).scopes.has("sql")).toBe(true);
    const init = await on.initAdmin({ owner: "ops" });
    const byOrgKey = await on.authenticate(init.org_key?.token, "alice");
    expect(byOrgKey.scopes.has("sql")).toBe(false);
  });

  it("makes admins from the IdP group or the admins list (X5.3)", async () => {
    const a = auth();
    const byGroup = await a.exchange({ id_token: await idp.idToken({ groups: ["seshi-admins"] }) });
    expect(byGroup.role).toBe("admin");
    expect((await a.authenticate(byGroup.session_token)).kind).toBe("admin");
    const byEmail = await a.exchange({
      id_token: await idp.idToken({ email: "Boss@Acme.com", email_verified: true }),
    });
    expect(byEmail.role).toBe("admin");
    const unverified = await a.exchange({
      id_token: await idp.idToken({ email: "boss@acme.com", email_verified: false }),
    });
    expect(unverified.role).toBe("member");
  });

  it("gives a device token on the first sign-in from a machine, and renews it on the next", async () => {
    const a = auth();
    const first = await a.exchange({
      id_token: await idp.idToken({ email: "alice@acme.com" }),
      machine: { id: "mbp-7", name: "Alice's laptop" },
      visibility: "owner",
    });
    expect(first.device_token).toBeDefined();
    const device = await a.authenticate(first.device_token?.token);
    expect(device).toMatchObject({
      kind: "device",
      owner: "00uAlice",
      visibility: "owner",
      claims: { email: "alice@acme.com" },
    });
    expect([...device.scopes]).toEqual(["sessions:write"]);
    const record = await a.tokens.get(first.device_token?.id as string);
    expect(record).toMatchObject({
      machine: { id: "mbp-7", name: "Alice's laptop" },
      label: "Alice's laptop",
    });
    const second = await a.exchange({ id_token: await idp.idToken(), machine: { id: "mbp-7" } });
    await unauthorized(a.authenticate(first.device_token?.token));
    expect((await a.authenticate(second.device_token?.token)).owner).toBe("00uAlice");
    // Another machine keeps its own.
    const other = await a.exchange({ id_token: await idp.idToken(), machine: { id: "desk" } });
    expect((await a.authenticate(second.device_token?.token)).owner).toBe("00uAlice");
    expect(other.device_token?.id).not.toBe(second.device_token?.id);
  });

  it("refuses a bad ID token, one without the owner claim, and has nothing to do without an IdP", async () => {
    const a = auth();
    await unauthorized(a.exchange({ id_token: await idp.idToken({ aud: "elsewhere" }) }));
    await unauthorized(a.exchange({ id_token: await idp.idToken({ nonce: "x" }), nonce: "y" }));
    const byEmail = auth({
      oidc: {
        issuer: idp.issuer,
        client_id: "c",
        audience: idp.audience,
        owner_claim: "email",
        groups_claim: "groups",
      },
    });
    await expect(byEmail.exchange({ id_token: await idp.idToken() })).rejects.toThrow(
      "email claim",
    );
    expect(
      (await byEmail.exchange({ id_token: await idp.idToken({ email: "A@B.co" }) })).owner,
    ).toBe("a@b.co");
    // An email the IdP calls unverified could be anyone's: it never becomes an owner id.
    await expect(
      byEmail.exchange({
        id_token: await idp.idToken({ email: "boss@acme.com", email_verified: false }),
      }),
    ).rejects.toThrow("not verified");
    const none = auth({ oidc: undefined });
    await expect(none.exchange({ id_token: "x" })).rejects.toBeInstanceOf(AuthRequestError);
    await expect(
      a.exchange({ id_token: await idp.idToken(), machine: { id: "bad id/../" } }),
    ).rejects.toThrow("machine.id");
  });

  it("lets in only the Workspace domains named, from Google's issuer either way it is spelled", async () => {
    const google = await FakeIdp.create({
      issuer: "https://accounts.google.com",
      now: () => clock,
    });
    const a = new Auth(
      {
        staticTokens: [],
        orgKey: false,
        admins: [],
        aliases: {},
        sessionKeys: { k1: "k".repeat(32) },
        oidc: {
          issuer: google.issuer,
          client_id: "seshi-cli",
          audience: google.audience,
          owner_claim: "email",
          groups_claim: "groups",
          hosted_domains: ["acme.com"],
          issuers: [google.issuer, "accounts.google.com"],
        },
      },
      { store, deployment: "prod", now: () => clock, oidcKeys: google.keys },
    );
    const token = (claims: Record<string, unknown>) =>
      google.idToken({ email: "ann@acme.com", email_verified: true, ...claims });
    expect((await a.exchange({ id_token: await token({ hd: "acme.com" }) })).owner).toBe(
      "ann@acme.com",
    );
    expect(
      (await a.exchange({ id_token: await token({ hd: "acme.com", iss: "accounts.google.com" }) }))
        .owner,
    ).toBe("ann@acme.com");
    // A personal Google account has no hd, and another company's has its own.
    await expect(a.exchange({ id_token: await token({}) })).rejects.toThrow("personal account");
    await expect(
      a.exchange({ id_token: await token({ hd: "evil.com", email: "x@evil.com" }) }),
    ).rejects.toBeInstanceOf(Unauthorized);
    await expect(a.exchange({ github_token: "gho_x" })).rejects.toThrow("send id_token");
  });

  it("needs a session key to sign with when an IdP is set", () => {
    expect(() => auth({ sessionKeys: {} })).toThrow("auth.session_keys");
  });

  it("tells the CLI which ways in the server takes (X5.7)", () => {
    expect(auth().modes()).toEqual({
      org_key: true,
      oidc: {
        issuer: idp.issuer,
        client_id: "seshi-cli",
        audience: idp.audience,
        scopes: ["openid", "email", "profile"],
      },
      github: null,
      session_token_seconds: 3600,
      delete_fresh_seconds: 600,
    });
    expect(auth({ oidc: undefined, orgKey: false }).modes()).toMatchObject({
      org_key: false,
      oidc: null,
    });
  });
});

describe("issuing tokens (X5.9)", () => {
  it("refuses requests that make no sense", async () => {
    const a = auth({}, ["otlp"]);
    const by = await a.authenticate(STATIC);
    const refused = (p: Promise<unknown>, message: string) => expect(p).rejects.toThrow(message);
    await refused(a.issue({ kind: "device" }, by), "person's owner id");
    await refused(a.issue({ kind: "admin", owner: "svc:otlp" }, by), "person's owner id");
    await refused(a.issue({ kind: "service" }, by), "needs service");
    await refused(a.issue({ kind: "service", service: "Bad Name" }, by), "words of a-z");
    await refused(
      a.issue({ kind: "service", service: "otlp", scopes: ["sessions:write", "search"] }, by),
      "not both",
    );
    await refused(
      a.issue({ kind: "service", service: "nope", scopes: ["sessions:write"] }, by),
      "no source has id 'nope'",
    );
    await refused(
      a.issue({ kind: "admin", owner: "ops", expires_at: new Date(clock.getTime() - 1) }, by),
      "in the future",
    );
    await refused(auth({ orgKey: false }).issue({ kind: "org" }, by), "turned off");
  });

  it("records who created a token", async () => {
    const a = auth();
    const { record } = await a.issue(
      { kind: "admin", owner: "ops", label: "break glass" },
      await a.authenticate(STATIC),
    );
    expect(record).toMatchObject({
      label: "break glass",
      created_by: { kind: "static", principal: "dev" },
    });
  });
});

describe("seshi admin init (X5.12)", () => {
  it("makes the first admin token and the org key once", async () => {
    const a = auth();
    const first = await a.initAdmin({ owner: "ops@acme.com" });
    expect(first.admin?.record).toMatchObject({
      kind: "admin",
      owner: "ops@acme.com",
      expires_at: null,
    });
    expect(first.org_key?.record).toMatchObject({ kind: "org", owner: "*" });
    expect((await a.authenticate(first.admin?.token)).role).toBe("admin");
    expect((await a.authenticate(first.org_key?.token, "bob")).owner).toBe("bob");
    await expect(a.initAdmin({ owner: "ops" })).rejects.toBeInstanceOf(AdminInitError);
    await expect(a.initAdmin({ owner: "ops" })).rejects.toThrow("already set up");
  });

  it("makes another admin with --force, and rotates the org key with --rotate-org-key (X5.11)", async () => {
    const a = auth();
    const first = await a.initAdmin({ owner: "ops" });
    const forced = await a.initAdmin({ owner: "ops2", force: true });
    expect(forced.admin?.record.owner).toBe("ops2");
    expect(forced.org_key).toBeUndefined();
    const rotated = await a.initAdmin({ owner: "ops", rotateOrgKey: true });
    expect(rotated.admin).toBeUndefined();
    expect(rotated.revoked.map((r) => r.id)).toEqual([first.org_key?.record.id]);
    await unauthorized(a.authenticate(first.org_key?.token, "bob"));
    expect((await a.authenticate(rotated.org_key?.token, "bob")).owner).toBe("bob");
  });

  it("makes no org key when the org key is off, and checks the owner", async () => {
    const a = auth({ orgKey: false });
    const result = await a.initAdmin({ owner: "ops" });
    expect(result.org_key).toBeUndefined();
    await expect(a.initAdmin({ owner: "ops", rotateOrgKey: true })).rejects.toThrow("turned off");
    await expect(auth().initAdmin({ owner: "svc:x" })).rejects.toThrow("--owner");
  });
});

describe("invites", () => {
  const machine = { id: "m-1", name: "alice-laptop" };

  it("redeems once, on a server without an IdP, as the owner the admin named", async () => {
    const a = auth({ oidc: undefined });
    const by = await a.authenticate(STATIC);
    const invite = await a.issue({ kind: "invite", owner: "alice", label: "for alice" }, by);
    expect(invite.record).toMatchObject({ kind: "invite", owner: "alice", scopes: [] });
    // A week unless the admin says otherwise.
    expect(invite.record.expires_at).toBe("2026-11-21T09:00:00.000Z");
    // An invite is not a credential.
    await expect(a.authenticate(invite.token)).rejects.toThrow("not a credential");

    const result = await a.redeemInvite({ invite: invite.token, machine });
    expect(result).toMatchObject({
      owner: "alice",
      role: "member",
      scopes: ["sessions:write", "sessions:read", "search"],
    });
    expect(result.session_token).toBeUndefined();
    expect(result.device_token.expires_at).toBeNull();
    const p = await a.authenticate(result.device_token.token);
    expect(p).toMatchObject({ kind: "device", owner: "alice", owner_basis: "verified" });
    // No header can make it someone else: the owner is the token's.
    expect((await a.authenticate(result.device_token.token, "bob")).owner).toBe("alice");

    // Single-use: the second try is refused, and the record says who used it.
    await expect(a.redeemInvite({ invite: invite.token, machine })).rejects.toThrow("used");
    const used = await a.tokens.get(invite.record.id);
    expect(used).toMatchObject({
      revoked: true,
      redeemed: { owner: "alice", machine, at: clock.toISOString() },
    });
  });

  it("lets only one of two redemptions at once win, and revokes what the loser minted", async () => {
    const a = auth({ oidc: undefined });
    const invite = await a.issue({ kind: "invite", owner: "alice" }, await a.authenticate(STATIC));
    const results = await Promise.allSettled([
      a.redeemInvite({ invite: invite.token, machine }),
      a.redeemInvite({ invite: invite.token, machine: { id: "m-2" } }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await a.tokens.list({ owner: "alice", kind: "device" })).toHaveLength(1);
  });

  it("keeps the admin's visibility, and replaces the machine's earlier token only once used", async () => {
    const a = auth({ oidc: undefined });
    const by = await a.authenticate(STATIC);
    const first = await a.issue({ kind: "invite", owner: "alice", visibility: "org" }, by);
    const redeemed = await a.redeemInvite({ invite: first.token, machine, visibility: "owner" });
    expect((await a.authenticate(redeemed.device_token.token)).visibility).toBe("org");
    // A used invite takes nothing from the machine.
    await unauthorized(a.redeemInvite({ invite: first.token, machine }));
    expect((await a.authenticate(redeemed.device_token.token)).owner).toBe("alice");
    // A new one replaces the machine's token.
    const second = await a.issue({ kind: "invite", owner: "alice" }, by);
    const again = await a.redeemInvite({ invite: second.token, machine });
    await unauthorized(a.authenticate(redeemed.device_token.token));
    expect((await a.authenticate(again.device_token.token)).owner).toBe("alice");
    // "30d" computed on a clock a little ahead is still 30 days.
    await a.issue(
      {
        kind: "invite",
        owner: "a",
        expires_at: new Date(clock.getTime() + 30 * 86400_000 + 5_000),
      },
      by,
    );
  });

  it("refuses expired and revoked invites, and needs an owner without an IdP", async () => {
    const a = auth({ oidc: undefined });
    const by = await a.authenticate(STATIC);
    await expect(a.issue({ kind: "invite" }, by)).rejects.toThrow("names who it is for");
    await expect(a.issue({ kind: "invite", email: "a@acme.com", owner: "a" }, by)).rejects.toThrow(
      "no IdP to check an email",
    );
    await expect(
      a.issue({ kind: "invite", owner: "a", expires_at: new Date("2027-01-01T00:00:00Z") }, by),
    ).rejects.toThrow("at most 30 days");
    const expiring = await a.issue({ kind: "invite", owner: "alice" }, by);
    const revoked = await a.issue({ kind: "invite", owner: "bob" }, by);
    await a.tokens.revoke(revoked.record.id);
    await unauthorized(a.redeemInvite({ invite: revoked.token, machine }));
    clock = new Date(clock.getTime() + 8 * 24 * 3600_000);
    await unauthorized(a.redeemInvite({ invite: expiring.token, machine }));
    // Another kind of token is no invite.
    const device = await a.issue({ kind: "device", owner: "carol" }, by);
    await unauthorized(a.redeemInvite({ invite: device.token, machine }));
  });

  it("signs in through the IdP, and keeps an invite for the person it names", async () => {
    const a = auth();
    const by = await a.authenticate(STATIC);
    const open = await a.issue({ kind: "invite" }, by);
    expect(open.record.owner).toBe("*");
    await expect(a.redeemInvite({ invite: open.token, machine })).rejects.toThrow("id_token");
    const result = await a.redeemInvite({
      invite: open.token,
      machine,
      id_token: await idp.idToken({ email: "alice@acme.com" }),
    });
    expect(result).toMatchObject({ owner: "00uAlice", role: "member" });
    expect(result.session_token).toBeDefined();
    expect(result.device_token.expires_at).not.toBeNull();

    // The wrong person is refused and does not use the invite up.
    const forBob = await a.issue({ kind: "invite", email: "Bob@Acme.com" }, by);
    await expect(
      a.redeemInvite({
        invite: forBob.token,
        machine,
        id_token: await idp.idToken({ email: "alice@acme.com" }),
      }),
    ).rejects.toThrow("this invite is for bob@acme.com");
    expect((await a.tokens.get(forBob.record.id))?.revoked).toBe(false);
    const bob = await a.redeemInvite({
      invite: forBob.token,
      machine,
      id_token: await idp.idToken({ sub: "00uBob", email: "bob@acme.com" }),
    });
    expect(bob.owner).toBe("00uBob");
  });
});
