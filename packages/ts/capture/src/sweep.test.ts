import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type CaptureAgent, handedTranscriptPath } from "@seshi/kit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FIRST_LINE_BYTES, HEAD_BYTES, identifyFile, readHead, sweepAgent } from "./sweep";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seshi-sweep-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("readHead", () => {
  it("reads a first line longer than the head whole, and no more than it needs", () => {
    const path = join(dir, "log.jsonl");
    const first = `${JSON.stringify({ pad: "x".repeat(HEAD_BYTES * 3) })}\n`;
    writeFileSync(path, `${first}${"y".repeat(HEAD_BYTES * 8)}\n`);
    const head = readHead(path);
    expect(head.startsWith(first)).toBe(true);
    expect(head.length).toBeLessThan(first.length * 2);
  });

  it("reads up to its limit of a first line that never ends", () => {
    const path = join(dir, "log.json");
    writeFileSync(path, "z".repeat(FIRST_LINE_BYTES * 2));
    expect(readHead(path)).toHaveLength(FIRST_LINE_BYTES);
  });

  it("reads the head of a file with short lines as before", () => {
    const path = join(dir, "log.jsonl");
    writeFileSync(path, "a\n".repeat(HEAD_BYTES));
    expect(readHead(path)).toHaveLength(HEAD_BYTES);
  });
});

describe("the sweep of a folder another agent sweeps too", () => {
  it("leaves the files its path says are the other agent's, though it identifies them", async () => {
    const host = { env: {}, home: dir, platform: "linux" as const };
    const sessions = join(dir, "sessions");
    mkdirSync(sessions);
    writeFileSync(join(sessions, "mine.jsonl"), "mine\n");
    writeFileSync(join(sessions, "theirs.jsonl"), "theirs\n");
    const agent: CaptureAgent = {
      name: "fake",
      format: "fake",
      encoding: "jsonl",
      chunkable: true,
      hooks: [],
      sweep: [
        {
          root: sessions,
          depths: [1],
          match: () => true,
          leaves: (_path, head, by) => by === host && head.startsWith("theirs"),
        },
      ],
      identify: (path) => ({ session_id: path.slice(sessions.length + 1, -".jsonl".length) }),
    };
    const found = await sweepAgent(agent, host, 0);
    expect(found.map((f) => f.info.session_id)).toEqual(["mine"]);
  });
});

describe("identifyFile", () => {
  it("takes a file two agents identify as the one whose sweep folder holds it, unless it leaves it", () => {
    // The platform the paths below are built for.
    const host = { env: {}, home: dir, platform: process.platform };
    const agent = (
      name: string,
      root: string,
      leaves?: (head: string) => boolean,
    ): CaptureAgent => ({
      name,
      format: name,
      encoding: "jsonl",
      chunkable: true,
      hooks: [],
      sweep: [
        {
          root: join(dir, root),
          depths: [1],
          match: () => true,
          ...(leaves ? { leaves: (_path: string, head: string) => leaves(head) } : {}),
        },
      ],
      identify: () => ({ session_id: "s1" }),
    });
    const agents = [agent("first", "a"), agent("second", "b", (head) => head === "left")];
    const name = (path: string, head = "") => identifyFile(agents, path, head, host)?.agent.name;
    expect(name(join(dir, "b", "x", "s.jsonl"))).toBe("second");
    expect(name(join(dir, "a", "s.jsonl"))).toBe("first");
    // Outside every sweep folder, or left by the agent whose folder it is: the first.
    expect(name(join(dir, "c", "s.jsonl"))).toBe("first");
    expect(name(join(dir, "b", "s.jsonl"), "left")).toBe("first");
    expect(identifyFile([], join(dir, "b", "s.jsonl"), "", host)).toBeUndefined();
  });

  it("asks no agent past one that identifies a file its sweep folder holds, nor one whose doesn't", () => {
    const host = { env: {}, home: dir, platform: process.platform };
    const asked: string[] = [];
    const agent = (name: string, root: string, mine: boolean): CaptureAgent => ({
      name,
      format: name,
      encoding: "jsonl",
      chunkable: true,
      hooks: [],
      sweep: [{ root: join(dir, root), depths: [1], match: () => true }],
      identify: () => {
        asked.push(name);
        return mine ? { session_id: "s1" } : null;
      },
    });
    const agents = [
      agent("none", "n", false),
      agent("outside", "o", true),
      agent("elsewhere", "e", true),
      agent("holder", "h", true),
      agent("after", "h", true),
    ];
    expect(identifyFile(agents, join(dir, "h", "s.jsonl"), "", host)?.agent.name).toBe("holder");
    expect(asked).toEqual(["none", "outside", "holder"]);
    asked.length = 0;
    expect(identifyFile(agents.slice(3), join(dir, "h", "s.jsonl"), "", host)?.agent.name).toBe(
      "holder",
    );
    expect(asked).toEqual(["holder"]);
  });
});

describe("a store's sessions in the sweep", () => {
  it("asks the store whether a copy dated as its last change is current", async () => {
    const host = { env: { XDG_STATE_HOME: dir }, home: dir, platform: "linux" as const };
    const changed = new Date("2026-12-10T12:00:00Z");
    let current: boolean | undefined;
    const agent: CaptureAgent = {
      name: "fake",
      format: "fake",
      encoding: "json",
      chunkable: false,
      hooks: [],
      sweep: [],
      identify: () => null,
      stored: async () => [
        {
          info: { session_id: "s1" },
          updatedMs: changed.getTime(),
          transcript: () => "{}",
          ...(current === undefined ? {} : { current: () => current as boolean }),
        },
      ],
    };
    const copy = handedTranscriptPath(host, agent, "s1") as string;
    mkdirSync(dirname(copy), { recursive: true });
    writeFileSync(copy, "{}");
    utimesSync(copy, changed, changed);
    const found = async () => (await sweepAgent(agent, host, 0, { known: () => true })).length;
    // A store that cannot tell: as new is current.
    expect(await found()).toBe(0);
    current = true;
    expect(await found()).toBe(0);
    // Changed again within the second.
    current = false;
    expect(await found()).toBe(1);
  });
});
