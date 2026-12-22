/** Rebuilds of stale sessions (X4.9) with `capture.rebuilds`: automatic lists every stale
 * session as before; manual lists a format's only once an admin started a rebuild for its current
 * normalizer version, and a later version waits for another start. Uploaders in the field mark
 * only what `GET /v1/sessions/stale` lists, so its answer is the whole switch. */

import { createHash } from "node:crypto";
import type { App } from "@seshi/api";
import { Auth } from "@seshi/auth";
import { FormatRegistry } from "@seshi/formats";
import type { RebuildsStatus, StaleSessionsPage } from "@seshi/model";
import { archiveId, keys, readJson } from "@seshi/store";
import { buildFormats } from "seshi/integrations";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { serverConfig, tempStore, testApp } from "../tooling/instance";
import { transcript } from "../tooling/testdata";

const CLAUDE = `${transcript("claude-basic.claude-code.jsonl").trim()}\n${JSON.stringify({
  type: "assistant",
  uuid: "a3",
  timestamp: "2026-09-01T00:00:08.000Z",
  sessionId: "sess1",
  message: {
    role: "assistant",
    model: "claude-x",
    content: [{ type: "text", text: `The auth flow: ${"details ".repeat(400)}` }],
  },
})}\n`;

/** A Codex session long enough for the session filter. */
const CODEX = transcript("codex-usage.codex.jsonl");

const FORMATS = buildFormats();
const CURRENT = FORMATS.versionOf("claude-code") as string;
const OLDER = "1+trajectory.0.4.4";
const LATER = "99+trajectory.0.5.0";

/** This binary's formats, with the normalizers named at these versions. */
function formatsAt(versions: Record<string, string>): FormatRegistry {
  return new FormatRegistry(
    FORMATS.sources.map((source) => {
      const adapter = FORMATS.get(source);
      if (!adapter) throw new Error(source);
      const version = versions[source];
      return version === undefined ? adapter : { ...adapter, version };
    }),
  );
}

let temp: ReturnType<typeof tempStore>;
let auth: Auth;
let admin: string;
let orgKey: string;

beforeEach(async () => {
  temp = tempStore("seshi-rebuilds-");
  auth = new Auth(
    { staticTokens: [], orgKey: true, admins: [], aliases: {}, sessionKeys: {} },
    { store: temp.store, deployment: "test" },
  );
  const made = await auth.initAdmin({ owner: "ops" });
  admin = made.admin?.token as string;
  orgKey = made.org_key?.token as string;
});

afterEach(() => temp.cleanup());

/** A server over the shared bucket: `toml` its config, `formats` what its normalizers are. */
function server(toml = "", formats: FormatRegistry = FORMATS): App {
  return testApp({ store: temp.store, auth, formats, config: toml });
}

const MANUAL = '[capture]\nrebuilds = "manual"\n';

async function call(
  app: App,
  method: string,
  path: string,
  as: { token?: string; user?: string; headers?: Record<string, string> } = {},
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = { ...as.headers };
  if (as.token) headers.authorization = `Bearer ${as.token}`;
  if (as.user) headers["x-seshi-user"] = as.user;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await app.fetch(
    new Request(`http://seshi.test${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
  );
  return { status: response.status, body: await response.json() };
}

const alice = () => ({ token: orgKey, user: "alice" });
const asAdmin = () => ({ token: admin });

/** alice's sessions the server tells her uploader to rebuild. */
async function stale(app: App): Promise<StaleSessionsPage["sessions"]> {
  const answer = await call(app, "GET", "/v1/sessions/stale", alice());
  expect(answer.status).toBe(200);
  return (answer.body as StaleSessionsPage).sessions;
}

const LISTED = [{ format: "claude-code", session_id: "s1", built_with: OLDER, current: CURRENT }];

/** The retraction secret alice's uploader keeps for s1: with the org key, a rebuild needs it. */
const SECRET = "s".repeat(43);

/** alice's session s1, stored by a server whose claude-code normalizer is older. */
async function storeStale(): Promise<void> {
  const older = server("", formatsAt({ "claude-code": OLDER }));
  const upload = {
    format: "claude-code",
    session_id: "s1",
    transcript: CLAUDE,
    retract_hash: createHash("sha256").update(SECRET).digest("hex"),
  };
  expect((await call(older, "POST", "/v1/sessions", alice(), upload)).status).toBe(201);
}

describe("GET /v1/sessions/stale by capture.rebuilds", () => {
  beforeEach(storeStale);

  it("automatic (the default) lists a stale session as it always has", async () => {
    expect(await stale(server())).toEqual(LISTED);
    expect(await stale(server('[capture]\nrebuilds = "automatic"\n'))).toEqual(LISTED);
  });

  it("manual lists nothing, in the same shape, until an admin starts a rebuild", async () => {
    const app = server(MANUAL);
    const answer = await call(app, "GET", "/v1/sessions/stale", alice());
    expect(answer).toEqual({ status: 200, body: { sessions: [], truncated: false } });

    // Another format's rebuild opens nothing for claude-code.
    expect(
      (await call(app, "POST", "/v1/admin/rebuilds", asAdmin(), { formats: ["codex"] })).status,
    ).toBe(200);
    expect(await stale(app)).toEqual([]);

    const started = await call(app, "POST", "/v1/admin/rebuilds", asAdmin(), {
      formats: ["claude-code"],
    });
    expect(started.status).toBe(200);
    expect(await stale(app)).toEqual(LISTED);
  });

  it("manual: a rebuild covers the version current when it started; a later one waits for another", async () => {
    const app = server(MANUAL);
    await call(app, "POST", "/v1/admin/rebuilds", asAdmin(), { formats: ["claude-code"] });
    expect(await stale(app)).toEqual(LISTED);

    // The next release bumps claude-code's normalizer: the rebuild started for CURRENT is closed.
    const bumped = server(MANUAL, formatsAt({ "claude-code": LATER }));
    expect(await stale(bumped)).toEqual([]);
    const status = (await call(bumped, "GET", "/v1/admin/rebuilds", asAdmin()))
      .body as RebuildsStatus;
    expect(status.formats.find((f) => f.format === "claude-code")).toMatchObject({
      current: LATER,
      open: false,
      started: { version: CURRENT, by: "ops" },
    });

    await call(bumped, "POST", "/v1/admin/rebuilds", asAdmin(), { formats: ["claude-code"] });
    expect(await stale(bumped)).toEqual([{ ...LISTED[0], current: LATER }]);
    // A server still on CURRENT does not take the newer start for its own version.
    expect(await stale(app)).toEqual([]);
  });

  it("manual still takes a rebuild upload: seshi capture resend, and rebuilds already queued", async () => {
    const app = server(MANUAL);
    const rebuilt = await call(
      app,
      "POST",
      "/v1/sessions",
      { ...alice(), headers: { "x-seshi-retract": SECRET } },
      {
        format: "claude-code",
        session_id: "s1",
        transcript: CLAUDE,
        rebuild: true,
      },
    );
    expect(rebuilt.status).toBe(201);
    expect(rebuilt.body).toMatchObject({ status: "stored" });
    // Rebuilt with the current normalizer, it is no longer stale anywhere.
    expect(await stale(server())).toEqual([]);
  });

  it("follows a reload of the config, with no restart", async () => {
    let toml = "";
    const app = testApp({
      store: temp.store,
      auth,
      loadConfig: () => serverConfig(toml, { storeUrl: temp.store.url }),
    });
    expect(await stale(app)).toEqual(LISTED);
    toml = MANUAL;
    const reload = await call(app, "POST", "/v1/admin/reload", asAdmin());
    expect(reload.body).toMatchObject({ reload: { outcome: "applied", changed: ["capture"] } });
    expect(await stale(app)).toEqual([]);
    expect(
      ((await call(app, "GET", "/v1/admin/rebuilds", asAdmin())).body as RebuildsStatus).mode,
    ).toBe("manual");
  });
});

describe("paging the stale list with manual rebuilds", () => {
  it("a page of only closed formats' sessions is empty but truncated, and its cursor leads on", async () => {
    // Two stale sessions of alice's: the one whose key comes first is of a format that stays
    // closed, the other of the format a rebuild is started for.
    // The Codex fixture is shorter than the session filter keeps.
    const older = server(
      "[filter]\nenabled = false\n",
      formatsAt({ "claude-code": OLDER, codex: OLDER }),
    );
    const uploads = [
      { format: "claude-code", session_id: "s1", transcript: CLAUDE },
      { format: "codex", session_id: "c1", transcript: CODEX },
    ];
    for (const upload of uploads) {
      expect((await call(older, "POST", "/v1/sessions", alice(), upload)).status).toBe(201);
    }
    const [closed, open] = [...uploads].sort((a, b) =>
      archiveId("alice", a.format, a.session_id) < archiveId("alice", b.format, b.session_id)
        ? -1
        : 1,
    ) as [(typeof uploads)[0], (typeof uploads)[0]];
    const app = server(MANUAL);
    await call(app, "POST", "/v1/admin/rebuilds", asAdmin(), { formats: [open.format] });

    const page = async (after?: string) => {
      const query = `limit=1${after === undefined ? "" : `&after=${encodeURIComponent(after)}`}`;
      const answer = await call(app, "GET", `/v1/sessions/stale?${query}`, alice());
      expect(answer.status).toBe(200);
      return answer.body as StaleSessionsPage;
    };
    const first = await page();
    expect(first.sessions).toEqual([]);
    expect(first.truncated).toBe(true);
    expect(first.cursor).toBe(
      `${keys.metadata("alice", archiveId("alice", closed.format, closed.session_id))}`,
    );
    const listed: StaleSessionsPage["sessions"] = [];
    let cursor = first.cursor;
    for (let n = 0; n < 20 && cursor !== undefined; n++) {
      const next = await page(cursor);
      listed.push(...next.sessions);
      cursor = next.truncated ? next.cursor : undefined;
    }
    expect(listed).toEqual([
      {
        format: open.format,
        session_id: open.session_id,
        built_with: OLDER,
        current: FORMATS.versionOf(open.format),
      },
    ]);
  });
});

describe("the admin rebuild routes", () => {
  it("report the mode and each format's version, and record who started a rebuild and when", async () => {
    const app = server(MANUAL);
    const before = (await call(app, "GET", "/v1/admin/rebuilds", asAdmin())).body as RebuildsStatus;
    expect(before.mode).toBe("manual");
    expect(before.formats.map((f) => f.format)).toEqual([...FORMATS.sources].sort());
    expect(before.formats.every((f) => !f.open && f.started === undefined)).toBe(true);
    expect(before.formats.find((f) => f.format === "claude-code")?.current).toBe(CURRENT);

    // No body: every format.
    const all = await app.fetch(
      new Request("http://seshi.test/v1/admin/rebuilds", {
        method: "POST",
        headers: { authorization: `Bearer ${admin}` },
      }),
    );
    expect(all.status).toBe(200);
    const after = (await all.json()) as RebuildsStatus;
    expect(after.formats.every((f) => f.open && f.started?.version === f.current)).toBe(true);
    expect(after.formats[0]?.started?.by).toBe("ops");
    expect(Date.parse(after.formats[0]?.started?.at ?? "")).not.toBeNaN();
    expect(await call(app, "GET", "/v1/admin/rebuilds", asAdmin())).toEqual({
      status: 200,
      body: after,
    });

    // Kept in the server's own state in the bucket.
    const kept = await readJson<{ schema: string; formats: Record<string, unknown> }>(
      temp.store,
      keys.rebuilds(),
    );
    expect(kept?.value.schema).toBe("seshi/rebuilds/1");
    expect(kept?.value.formats["claude-code"]).toEqual(
      after.formats.find((f) => f.format === "claude-code")?.started,
    );
  });

  it("in automatic mode, report every format open", async () => {
    const status = (await call(server(), "GET", "/v1/admin/rebuilds", asAdmin()))
      .body as RebuildsStatus;
    expect(status.mode).toBe("automatic");
    expect(status.formats.every((f) => f.open)).toBe(true);
  });

  it("refuse org and device tokens, and a caller with none", async () => {
    const app = server(MANUAL);
    const device = await call(app, "POST", "/v1/tokens", asAdmin(), {
      kind: "device",
      owner: "alice",
    });
    const deviceToken = { token: (device.body as { token: string }).token };
    for (const as of [alice(), deviceToken]) {
      expect((await call(app, "GET", "/v1/admin/rebuilds", as)).status).toBe(403);
      expect((await call(app, "POST", "/v1/admin/rebuilds", as, {})).status).toBe(403);
    }
    expect((await call(app, "GET", "/v1/admin/rebuilds")).status).toBe(401);
    expect((await call(app, "POST", "/v1/admin/rebuilds", {}, {})).status).toBe(401);
    // Nothing was recorded.
    expect(await readJson(temp.store, keys.rebuilds())).toBeNull();
  });

  it("refuse a format list that is not one, any other field, and a format the server does not read", async () => {
    const app = server(MANUAL);
    // Only a body without formats means every format: null, a misspelt or an extra field is
    // refused before that default is chosen.
    for (const body of [
      { formats: [] },
      { formats: "claude-code" },
      { formats: [1] },
      { formats: null },
      { format: "codex" },
      { formats: ["codex"], all: true },
    ]) {
      const refused = await call(app, "POST", "/v1/admin/rebuilds", asAdmin(), body);
      expect(refused.status, JSON.stringify(body)).toBe(400);
      expect(refused.body, JSON.stringify(body)).toMatchObject({ error: { code: "bad_field" } });
    }
    const unknown = await call(app, "POST", "/v1/admin/rebuilds", asAdmin(), {
      formats: ["claude-code", "nope"],
    });
    expect(unknown.status).toBe(422);
    expect(unknown.body).toMatchObject({ error: { code: "unsupported_agent" } });
    expect(await readJson(temp.store, keys.rebuilds())).toBeNull();
  });
});
