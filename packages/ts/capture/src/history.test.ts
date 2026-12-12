/** A session's history: what its transcript and its parents' logs say of where it has been. Its
 * own file, since it wraps `openSync` and `readSync` to write over a transcript as it is read. */

import { createHash } from "node:crypto";
import {
  closeSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CaptureAgent, CaptureHost } from "@seshi/kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  keepHistory,
  type LocateCache,
  type ScanCache,
  scannedBytes,
  sessionHistory,
  withFound,
} from "./history";
import { emptyState, type SessionState } from "./state";

/** Run once, just before the next file is opened. */
let onOpen: ((path: string) => void) | undefined;
/** Run once, just after the next read. */
let afterRead: (() => void) | undefined;

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      const run = onOpen;
      onOpen = undefined;
      run?.(String(args[0]));
      return fs.openSync(...args);
    },
    readSync: ((...args: unknown[]) => {
      const n = (fs.readSync as (...all: unknown[]) => number)(...args);
      const run = afterRead;
      afterRead = undefined;
      run?.();
      return n;
    }) as typeof fs.readSync,
  };
});

let dir: string;
let host: CaptureHost;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seshi-history-"));
  host = { env: {}, home: dir, platform: process.platform };
  onOpen = undefined;
  afterRead = undefined;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const logOf = (id: string) => join(dir, `${id}.jsonl`);
const write = (path: string, rows: object[]) =>
  writeFileSync(path, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));

/** An agent whose first line names the session and whose `{ moved }` lines say where it went. */
const agent = {
  name: "fake",
  identify: (_path: string, head: string) => {
    const first = head.split("\n")[0];
    if (!first) return null;
    const row = JSON.parse(first) as { id: string; cwd?: string; parent?: string };
    return {
      session_id: row.id,
      ...(row.cwd ? { cwd: row.cwd } : {}),
      ...(row.parent ? { parent_session_id: row.parent } : {}),
    };
  },
  locate: (id: string) => {
    const path = logOf(id);
    try {
      statSync(path);
      return path;
    } catch {
      return undefined;
    }
  },
  folders: (text: string) =>
    text
      .split("\n")
      .filter((l) => l.includes('"moved"'))
      .map((l) => (JSON.parse(l) as { moved: string }).moved),
} as unknown as CaptureAgent;

const entry = (id: string, more: Partial<SessionState> = {}): SessionState => ({
  agent: "fake",
  session_id: id,
  first_seen: "x",
  ...more,
});

describe("sessionHistory", () => {
  it("reads a parent's log where it is now, when the file it was recorded at has moved", () => {
    write(logOf("mom"), [
      { id: "mom", cwd: "/app" },
      { id: "mom", moved: "/clients" },
    ]);
    const state = emptyState();
    state.sessions["fake:mom"] = entry("mom", {
      cwd: "/app",
      path: join(dir, "before", "mom.jsonl"),
    });
    const kid = entry("kid", { cwd: "/app", parent_session_id: "mom" });
    const history = sessionHistory(agent, host, state, kid, undefined);
    expect(history.state.sessions["fake:mom"]?.folders).toContain("/clients");
    expect(history.parents.get("fake:mom")?.folders_read?.path).toBe(logOf("mom"));
  });

  it("judges a session by the folder a known parent's log says it started in", () => {
    write(logOf("mid"), [{ id: "mid", cwd: "/opening", parent: "gp" }]);
    const state = emptyState();
    state.sessions["fake:mid"] = entry("mid", {
      cwd: "/current",
      parent_session_id: "gp",
      path: logOf("mid"),
    });
    const kid = entry("kid", { cwd: "/app", parent_session_id: "mid" });
    const history = sessionHistory(agent, host, state, kid, undefined);
    expect(history.state.sessions["fake:mid"]).toMatchObject({
      cwd: "/current",
      folders: ["/current", "/opening"],
    });
  });

  it("follows a parent's own parent named on a first line longer than a read at a time", () => {
    // As a Codex rollout's session_meta can be, with a long AGENTS.md in it.
    write(logOf("mid"), [{ id: "mid", cwd: "/app", parent: "gp", pad: "x".repeat(200_000) }]);
    const kid = entry("kid", { cwd: "/app", parent_session_id: "mid" });
    const history = sessionHistory(agent, host, emptyState(), kid, undefined);
    expect(history.unreadable).toBe(false);
    expect(history.state.sessions["fake:mid"]?.parent_session_id).toBe("gp");
  });

  it("decides nothing while a parent's log does not say whose it is", () => {
    const kid = entry("kid", { cwd: "/app", parent_session_id: "mid" });
    // Nothing written yet, then a first line not finished.
    for (const text of ["", '{"id":"mid","parent":"g']) {
      writeFileSync(logOf("mid"), text);
      expect(sessionHistory(agent, host, emptyState(), kid, undefined).unreadable, text).toBe(true);
    }
  });

  it("keeps the identity of the file whose folders it read, when another took its place as it was opened", () => {
    const path = logOf("s1");
    write(path, [{ id: "s1", cwd: "/app" }]);
    // The first file stays on disk under another name, so its inode is not handed to another.
    mkdirSync(join(dir, "kept"));
    onOpen = (opened) => {
      if (opened !== path) return;
      linkSync(path, join(dir, "kept", "s1.jsonl"));
      write(`${path}.next`, [
        { id: "s1", cwd: "/app" },
        { id: "s1", moved: "/clients" },
      ]);
      renameSync(`${path}.next`, path);
    };
    const s1 = entry("s1", { cwd: "/app", parent_session_id: "none" });
    const history = sessionHistory(agent, host, emptyState(), s1, path);
    expect(history.session.folders_read?.ino).toBe(statSync(path).ino);
    expect(history.session.folders).toContain("/clients");
  });
});

describe("a pass's scans", () => {
  it("read a parent of many sessions once", () => {
    let reads = 0;
    const counting = {
      ...agent,
      folders: (text: string) => {
        reads++;
        return agent.folders?.(text) ?? [];
      },
    } as CaptureAgent;
    write(logOf("mom"), [{ id: "mom", cwd: "/app" }]);
    for (const id of ["a", "b"]) write(logOf(id), [{ id, cwd: "/app", parent: "mom" }]);
    const cache: ScanCache = new Map();
    for (const id of ["a", "b"]) {
      const kid = entry(id, { cwd: "/app", parent_session_id: "mom" });
      const history = sessionHistory(counting, host, emptyState(), kid, logOf(id), cache);
      expect(history.parentLogs.map((log) => log.path)).toEqual([logOf("mom")]);
    }
    // Each one's own log, and their parent's once.
    expect(reads).toBe(3);
  });

  it("locate each unrecorded parent once, and reuse paths already found by the sweep", () => {
    let locates = 0;
    const counting = {
      ...agent,
      locate: (id: string, h: CaptureHost) => {
        locates++;
        return agent.locate?.(id, h);
      },
    } as CaptureAgent;
    write(logOf("mom"), [{ id: "mom", cwd: "/app" }]);
    write(logOf("swept-mom"), [{ id: "swept-mom", cwd: "/app" }]);
    for (const id of ["a", "b"]) write(logOf(id), [{ id, cwd: "/app", parent: "mom" }]);
    write(logOf("c"), [{ id: "c", cwd: "/app", parent: "swept-mom" }]);
    const cache: ScanCache = new Map();
    const located: LocateCache = new Map([["fake:swept-mom", logOf("swept-mom")]]);
    for (const [id, parent] of [
      ["a", "mom"],
      ["b", "mom"],
      ["c", "swept-mom"],
    ] as const) {
      const kid = entry(id, { cwd: "/app", parent_session_id: parent });
      const history = sessionHistory(counting, host, emptyState(), kid, logOf(id), cache, located);
      expect(history.unreadable).toBe(false);
    }
    // `mom` was located once for both `a` and `b`; `swept-mom` was already in the pass map.
    expect(locates).toBe(1);
  });

  it("revalidates cached parent paths when a parent moves or appears mid-pass", () => {
    const moved = join(dir, "renamed.jsonl");
    let momPath: string | undefined = logOf("mom");
    let latePath: string | undefined;
    const dynamic = {
      ...agent,
      locate: (id: string) => (id === "mom" ? momPath : id === "late" ? latePath : undefined),
    } as CaptureAgent;
    write(logOf("mom"), [{ id: "mom", cwd: "/app" }]);
    write(logOf("a"), [{ id: "a", cwd: "/app", parent: "mom" }]);
    write(logOf("b"), [{ id: "b", cwd: "/app", parent: "mom" }]);
    const cache: ScanCache = new Map();
    const located: LocateCache = new Map();
    expect(
      sessionHistory(
        dynamic,
        host,
        emptyState(),
        entry("a", { cwd: "/app", parent_session_id: "mom" }),
        logOf("a"),
        cache,
        located,
      ).parentLogs.map((l) => l.path),
    ).toEqual([logOf("mom")]);
    // Parent moves to a new file with an excluded folder mid-pass.
    rmSync(logOf("mom"));
    write(moved, [
      { id: "mom", cwd: "/app" },
      { id: "mom", moved: "/excluded" },
    ]);
    momPath = moved;
    const bHistory = sessionHistory(
      dynamic,
      host,
      emptyState(),
      entry("b", { cwd: "/app", parent_session_id: "mom" }),
      logOf("b"),
      cache,
      located,
    );
    expect(bHistory.state.sessions["fake:mom"]?.folders).toContain("/excluded");
    expect(located.get("fake:mom")).toBe(moved);

    // A parent missing earlier in the pass is not cached as undefined and is found once created.
    write(logOf("c"), [{ id: "c", cwd: "/app", parent: "late" }]);
    expect(
      sessionHistory(
        dynamic,
        host,
        emptyState(),
        entry("c", { cwd: "/app", parent_session_id: "late" }),
        logOf("c"),
        cache,
        located,
      ).state.sessions["fake:late"],
    ).toBeUndefined();
    latePath = logOf("late");
    write(latePath, [
      { id: "late", cwd: "/app" },
      { id: "late", moved: "/excluded" },
    ]);
    expect(
      sessionHistory(
        dynamic,
        host,
        emptyState(),
        entry("c", { cwd: "/app", parent_session_id: "late" }),
        logOf("c"),
        cache,
        located,
      ).state.sessions["fake:late"]?.folders,
    ).toContain("/excluded");
  });
});

describe("scannedBytes", () => {
  const before = `${JSON.stringify({ id: "s1", cwd: "/app" })}\n${JSON.stringify({ id: "s1", text: "one" })}\n`;
  const hash = createHash("sha256").update(before).digest("hex");
  const offset = Buffer.byteLength(before);

  it("gives the bytes the check read, not ones written over them after", () => {
    writeFileSync(logOf("s1"), before);
    const fd = openSync(logOf("s1"), "r");
    try {
      // Written over in place, at the same length, as soon as the file is first read: an earlier
      // folder, and the line to be sent.
      afterRead = () =>
        writeFileSync(logOf("s1"), before.replace('"/app"', '"/xyz"').replace('"one"', '"two"'));
      const got = scannedBytes(fd, { offset, hash }, before.indexOf("\n") + 1, offset);
      expect(got === "changed" ? got : got.toString("utf8")).toBe(
        `${JSON.stringify({ id: "s1", text: "one" })}\n`,
      );
    } finally {
      closeSync(fd);
    }
  });

  it("gives a piece that spans the chunks it reads the log in", () => {
    const big = `${JSON.stringify({ id: "s1", text: "x".repeat(1536 * 1024) })}\n${JSON.stringify({ id: "s1", text: "tail" })}\n`;
    writeFileSync(logOf("s1"), big);
    const size = Buffer.byteLength(big);
    const all = createHash("sha256").update(big).digest("hex");
    const fd = openSync(logOf("s1"), "r");
    try {
      const start = 1024 * 1024 - 10;
      const got = scannedBytes(fd, { offset: size, hash: all }, start, size);
      expect(got === "changed" ? got : got.equals(Buffer.from(big).subarray(start))).toBe(true);
    } finally {
      closeSync(fd);
    }
  });

  it("gives nothing past what the check covered", () => {
    writeFileSync(logOf("s1"), `${before}${JSON.stringify({ id: "s1", text: "more" })}\n`);
    const fd = openSync(logOf("s1"), "r");
    try {
      expect(scannedBytes(fd, { offset, hash }, 0, offset + 5)).toBe("changed");
    } finally {
      closeSync(fd);
    }
  });

  it("says the bytes changed when they no longer hash as they were read", () => {
    writeFileSync(logOf("s1"), before.replace('"/app"', '"/xyz"'));
    const fd = openSync(logOf("s1"), "r");
    try {
      expect(scannedBytes(fd, { offset, hash }, 0, offset)).toBe("changed");
    } finally {
      closeSync(fd);
    }
  });
});

describe("withFound", () => {
  it("adds the folder a find names to those it was in, and keeps the one it is in now", () => {
    expect(withFound(entry("s1", { cwd: "/b" }), { cwd: "/a" })).toMatchObject({
      cwd: "/b",
      folders: ["/b", "/a"],
    });
    const known = entry("s1", { cwd: "/b", folders: ["/a", "/b"], parent_session_id: "p" });
    expect(withFound(known, { cwd: "/a", parent_session_id: "q" })).toBe(known);
  });

  it("adds every workspace a find names (an Antigravity conversation's)", () => {
    expect(
      withFound(entry("s1", { cwd: "/b" }), { cwd: "/a", folders: ["/a", "/c"] }),
    ).toMatchObject({ cwd: "/b", folders: ["/b", "/a", "/c"] });
    // An entry with no folder yet takes the find's, and its folder.
    expect(withFound(entry("s1"), { cwd: "/a", folders: ["/a", "/c"] })).toMatchObject({
      cwd: "/a",
      folders: ["/a", "/c"],
    });
    const known = entry("s1", { cwd: "/a", folders: ["/a", "/c"] });
    expect(withFound(known, { cwd: "/a", folders: ["/c", "/a"] })).toBe(known);
  });
});

describe("keepHistory", () => {
  it("keeps a session's current folder when what was found of it is its own entry", () => {
    // In /app, then /other, then back in /app.
    const s1 = entry("s1", { cwd: "/app", folders: ["/app", "/other"] });
    keepHistory(s1, s1);
    expect(s1).toMatchObject({ cwd: "/app", folders: ["/app", "/other"] });
  });

  it("moves a session to the folder found of it", () => {
    const into = entry("s1", { cwd: "/app" });
    keepHistory(into, entry("s1", { cwd: "/other", folders: ["/app", "/other"] }));
    expect(into).toMatchObject({ cwd: "/other", folders: ["/app", "/other"] });
  });
});
