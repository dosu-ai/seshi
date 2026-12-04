import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Unauthorized } from "@seshi/model";
import { FsStore } from "@seshi/store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Auth } from "./auth";
import type { GithubSettings } from "./settings";

let dir: string;
let store: FsStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seshi-github-"));
  store = new FsStore(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

interface Person {
  id: number;
  login: string;
  email?: string;
  type?: string;
  orgs: Record<string, "active" | "pending">;
  teams?: string[];
  /** Issued to the server's app. */
  app?: boolean;
}

/** GitHub's API for the tokens in `people`; records each request. */
function fakeGithub(people: Record<string, Person>, requests: string[] = []) {
  return async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    requests.push(`${init?.method ?? "GET"} ${url.pathname}`);
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    if (url.pathname === "/applications/Ov23li/token") {
      if (auth !== `Basic ${Buffer.from("Ov23li:app-secret").toString("base64")}`) {
        return new Response("", { status: 401 });
      }
      const { access_token } = JSON.parse(String(init?.body)) as { access_token: string };
      return people[access_token]?.app ? Response.json({}) : new Response("", { status: 404 });
    }
    const person = people[auth.replace(/^Bearer /, "")];
    if (!person) return new Response("", { status: 401 });
    if (url.pathname === "/user") {
      return Response.json({
        id: person.id,
        login: person.login,
        type: person.type ?? "User",
        email: person.email ?? null,
        name: "Ann Example",
      });
    }
    const org = /^\/user\/memberships\/orgs\/([^/]+)$/.exec(url.pathname)?.[1];
    if (org && person.login === "busy") {
      return new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0" } });
    }
    if (org) {
      const state = person.orgs[org.toLowerCase()];
      return state ? Response.json({ state }) : new Response("", { status: 404 });
    }
    const team = /^\/orgs\/([^/]+)\/teams\/([^/]+)\/memberships\/([^/]+)$/.exec(url.pathname);
    if (team && person.teams?.includes(`${team[1]}/${team[2]}`)) {
      return Response.json({ state: "active" });
    }
    return new Response("", { status: 404 });
  };
}

const PEOPLE: Record<string, Person> = {
  ann: {
    id: 101,
    login: "Ann-Dev",
    email: "ann@acme.com",
    orgs: { acme: "active" },
    teams: ["acme/seshi-admins"],
    app: true,
  },
  bob: { id: 102, login: "bob", orgs: { acme: "active" }, app: true },
  pending: { id: 103, login: "newbie", orgs: { acme: "pending" }, app: true },
  outsider: { id: 104, login: "mallory", orgs: { other: "active" }, app: true },
  otherApp: { id: 105, login: "carol", orgs: { acme: "active" }, app: false },
  limited: { id: 107, login: "busy", orgs: { acme: "active" }, app: true },
  bot: { id: 106, login: "ci[bot]", type: "Bot", orgs: { acme: "active" }, app: true },
};

const GITHUB: GithubSettings = {
  client_id: "Ov23li",
  client_secret: "app-secret",
  orgs: ["acme"],
  admin_team: "acme/seshi-admins",
  owner: "login",
  url: "https://github.com",
  api_url: "https://api.github.com",
};

function auth(github: Partial<GithubSettings> = {}, requests?: string[]): Auth {
  return new Auth(
    {
      staticTokens: [],
      orgKey: false,
      admins: ["bob@acme.com"],
      aliases: {},
      sessionKeys: { k1: "k".repeat(32) },
      github: { ...GITHUB, ...github },
    },
    { store, deployment: "prod", fetch: fakeGithub(PEOPLE, requests) },
  );
}

describe("sign-in with GitHub", () => {
  it("redeems an invite with a GitHub sign-in, for the person it names", async () => {
    const a = auth();
    const by = (await a.initAdmin({ owner: "ops" })).admin as { token: string };
    const admin = await a.authenticate(by.token);
    const forBob = await a.issue({ kind: "invite", owner: "bob" }, admin);
    const machine = { id: "laptop" };
    await expect(
      a.redeemInvite({ invite: forBob.token, machine, github_token: "ann" }),
    ).rejects.toThrow("this invite is for bob");
    const bob = await a.redeemInvite({ invite: forBob.token, machine, github_token: "bob" });
    expect(bob).toMatchObject({ owner: "bob", role: "member" });
    expect(bob.session_token).toBeDefined();
    await expect(
      a.redeemInvite({ invite: forBob.token, machine, github_token: "bob" }),
    ).rejects.toThrow("used");
  });

  it("signs in an active member of the org, admin through the admin team", async () => {
    const a = auth();
    const ann = await a.exchange({ github_token: "ann", machine: { id: "laptop" } });
    expect(ann).toMatchObject({ owner: "ann-dev", role: "admin" });
    expect(ann.device_token).toBeDefined();
    const principal = await a.authenticate(ann.session_token);
    expect(principal).toMatchObject({ owner: "ann-dev", owner_basis: "verified" });
    expect(principal.claims).toEqual({ email: "ann@acme.com", name: "Ann Example" });
    const device = await a.authenticate(ann.device_token?.token);
    expect(device.claims).toMatchObject({ username: "Ann-Dev", account_ids: { github: "101" } });
    expect(await a.exchange({ github_token: "bob" })).toMatchObject({
      owner: "bob",
      role: "member",
    });
  });

  it("takes the numeric user id as the owner when asked", async () => {
    expect((await auth({ owner: "id" }).exchange({ github_token: "ann" })).owner).toBe("101");
  });

  it("refuses anyone outside the org, a pending invite, a bot, and another app's token", async () => {
    const a = auth();
    for (const token of ["outsider", "pending", "bot", "otherApp", "nobody"]) {
      await expect(a.exchange({ github_token: token })).rejects.toBeInstanceOf(Unauthorized);
    }
    await expect(a.exchange({ github_token: "outsider" })).rejects.toThrow(
      "not an active member of acme",
    );
    await expect(a.exchange({ github_token: "otherApp" })).rejects.toThrow("this server's GitHub");
  });

  it("takes a rate limit for an error to retry, not for leaving the org", async () => {
    const outcome = auth().exchange({ github_token: "limited" });
    await expect(outcome).rejects.toThrow("rate limit");
    await expect(auth().exchange({ github_token: "limited" })).rejects.not.toBeInstanceOf(
      Unauthorized,
    );
  });

  it("asks GitHub about a made-up token with the token, never with the app's secret", async () => {
    const requests: string[] = [];
    await expect(auth({}, requests).exchange({ github_token: "nobody" })).rejects.toThrow(
      "revoked or expired",
    );
    expect(requests).toEqual(["GET /user"]);
  });

  it("does not ask GitHub about the app without its client secret", async () => {
    const requests: string[] = [];
    const a = auth({ client_secret: undefined, admin_team: undefined }, requests);
    expect((await a.exchange({ github_token: "otherApp" })).owner).toBe("carol");
    expect(requests).toEqual(["GET /user", "GET /user/memberships/orgs/acme"]);
  });

  it("says what to send, and has no ID token way in", async () => {
    const a = auth();
    await expect(a.exchange({})).rejects.toThrow("github_token is required");
    await expect(a.exchange({ github_token: "" })).rejects.toThrow("github_token is required");
    await expect(a.exchange({ id_token: "x.y.z" })).rejects.toThrow("send github_token");
    await expect(a.exchange({ id_token: "a", github_token: "b" })).rejects.toThrow("not both");
    expect(a.modes()).toMatchObject({
      oidc: null,
      github: { client_id: "Ov23li", url: "https://github.com", scopes: ["read:org"] },
    });
  });
});
