/** Gate 4 of members' `sql` at start-up (docs/seshi/session-tools.md, "Who may use it"): an API
 * instance with `[search.sql] members = true` on a LanceDB index starts only when
 * `[search.sql.storage]` is refused a write where the index lives. Its own file: it gives this
 * process LanceDB and DuckDB, as the `-sql` build's entry does. The config's own refusals (no
 * credential, a folder index) are in @seshi/config's tests. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type ServerConfig, serverConfigSchema } from "@seshi/config";
import { BUILTIN_FORMATS, FormatRegistry } from "@seshi/formats";
import { type LanceOpener, provideLance, provideSql } from "@seshi/search";
import { AccessDenied, FsStore, type Store } from "@seshi/store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildInstance, InstanceError } from "./instance";

const formats = new FormatRegistry([...BUILTIN_FORMATS]);

// Nothing here opens the index or runs a statement.
provideLance((() => async () => {
  throw new Error("the index is not opened in this test");
}) as unknown as LanceOpener);
provideSql({
  warm: async () => {},
  run: async () => {
    throw new Error("no statement runs in this test");
  },
  script: "unused",
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seshi-members-sql-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function config(members: boolean): ServerConfig {
  const text = [
    "[store]",
    `url = "file://${join(dir, "bucket")}"`,
    "[search]",
    'backend = "lance"',
    "[search.lance]",
    'uri = "s3://index-bucket/seshi"',
    'credentials = { access_key_id = "own", secret_access_key = "own-secret" }',
    "[search.sql]",
    `members = ${members}`,
    "[search.sql.storage]",
    'access_key_id = "reader"',
    'secret_access_key = "reader-secret"',
    "",
  ].join("\n");
  return loadConfig(serverConfigSchema, {
    file: "seshi.toml",
    env: {},
    fs: { readFile: () => text, mode: () => 0o100600 },
  }).config;
}

/** The index's location as the read-only credential reaches it: refusing writes, letting them
 * through (a folder), or failing otherwise. */
const readOnly = (): Store =>
  ({
    put: async (key: string) => {
      throw new AccessDenied("write", key);
    },
    list: async () => ({ keys: [], truncated: false }),
  }) as unknown as Store;
/** Refused every write and every list too: a wrong or expired key. */
const badKey = (): Store =>
  ({
    put: async (key: string) => {
      throw new AccessDenied("write", key);
    },
    list: async () => {
      throw new AccessDenied("list", "");
    },
  }) as unknown as Store;
/** Refused a write at the index's root but let write inside a table (`*.lance/*`). */
const tablesWritable = (): Store => {
  const store = writable();
  return {
    put: async (key: string, body: Uint8Array) => {
      if (!key.includes(".lance/")) throw new AccessDenied("write", key);
      await store.put(key, body);
    },
    delete: (key: string) => store.delete(key),
    list: (prefix: string) => store.list(prefix),
  } as unknown as Store;
};
const writable = (): Store => new FsStore(`file://${join(dir, "index")}`);
const unreachable = (): Store =>
  ({
    put: async () => {
      throw new Error("connect ECONNREFUSED");
    },
  }) as unknown as Store;

describe("seshi serve with [search.sql] members = true (gate 4)", () => {
  it("starts when [search.sql.storage] is refused a write where the index lives", async () => {
    const instance = await buildInstance(config(true), { formats, env: {}, sqlProbe: readOnly() });
    expect(instance.roles).toContain("api");
    await instance.close();
  });

  it("refuses to start when the credential can write there, and leaves nothing behind", async () => {
    const store = writable();
    const started = buildInstance(config(true), { formats, env: {}, sqlProbe: store });
    await expect(started).rejects.toBeInstanceOf(InstanceError);
    await expect(started).rejects.toThrow(
      "search.sql.members: [search.sql.storage] can write where the LanceDB index lives; members' sql needs one that can only read and list it",
    );
    expect((await store.list("")).keys).toEqual([]);
  });

  it("refuses to start when the credential can write inside a table though not at the root", async () => {
    await expect(
      buildInstance(config(true), { formats, env: {}, sqlProbe: tablesWritable() }),
    ).rejects.toThrow(/can write where the LanceDB index lives/);
    expect((await writable().list("")).keys).toEqual([]);
  });

  it("refuses to start when the credential is refused writes and lists alike (a wrong key)", async () => {
    await expect(
      buildInstance(config(true), { formats, env: {}, sqlProbe: badKey() }),
    ).rejects.toThrow(/could not tell .*could not list the index either/);
  });

  it("refuses to start when it cannot tell", async () => {
    await expect(
      buildInstance(config(true), { formats, env: {}, sqlProbe: unreachable() }),
    ).rejects.toThrow(
      /^search\.sql\.members: could not tell whether \[search\.sql\.storage\] can write .*ECONNREFUSED/,
    );
  });

  it("checks nothing for an instance that serves no API, or with members off", async () => {
    const worker = await buildInstance(config(true), {
      formats,
      env: {},
      roles: ["worker"],
      sqlProbe: unreachable(),
    });
    await worker.close();
    const off = await buildInstance(config(false), { formats, env: {}, sqlProbe: unreachable() });
    await off.close();
  });
});
