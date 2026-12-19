import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claimHook } from "./hook-once";
import { type CapturePaths, capturePaths } from "./paths";

let dir: string;
let paths: CapturePaths;
let clock: number;
const now = () => clock;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seshi-hook-once-"));
  paths = capturePaths({ env: { XDG_STATE_HOME: dir }, home: dir, platform: "darwin" });
  clock = Date.now();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("a second copy of the same hook call", () => {
  const transcript = () => join(dir, "t.jsonl");
  const payload = () => ({ session_id: "s1", transcript_path: transcript() });
  const claim = () => claimHook(paths, "droid", "Stop", JSON.stringify(payload()), payload(), now);

  it("is a copy while running and just after, and the agent's next event after that", () => {
    writeFileSync(transcript(), "one\n");
    const first = claim();
    expect(first.copy).toBe(false);
    expect(claim().copy).toBe(true);
    clock += 1_000;
    first.done();
    clock += 1_500;
    expect(claim().copy).toBe(true);
    clock += 2_500;
    expect(claim().copy).toBe(false);
  });

  it("is a new call once the transcript has grown", () => {
    writeFileSync(transcript(), "one\n");
    claim().done();
    appendFileSync(transcript(), "two\n");
    expect(claim().copy).toBe(false);
  });

  it("differs by agent, event and payload", () => {
    const text = JSON.stringify(payload());
    claimHook(paths, "droid", "Stop", text, payload(), now).done();
    expect(claimHook(paths, "devin", "Stop", text, payload(), now).copy).toBe(false);
    expect(claimHook(paths, "droid", "SessionEnd", text, payload(), now).copy).toBe(false);
    expect(claimHook(paths, "droid", "Stop", `${text} `, payload(), now).copy).toBe(false);
  });

  it("leaves a call it cannot claim to run as it would without one", () => {
    mkdirSync(paths.dir, { recursive: true });
    writeFileSync(join(paths.dir, "hook-calls"), "not a folder");
    const first = claim();
    expect(first.copy).toBe(false);
    expect(() => first.done()).not.toThrow();
    expect(claim().copy).toBe(false);
  });

  it("removes old claims as calls finish", () => {
    const old = claim();
    old.done();
    const calls = join(paths.dir, "hook-calls");
    const [name] = readdirSync(calls);
    const long = new Date(clock - 20 * 60_000);
    utimesSync(join(calls, name as string), long, long);
    claimHook(paths, "droid", "SessionEnd", "{}", {}, now).done();
    expect(readdirSync(calls)).toHaveLength(1);
    expect(readdirSync(calls)).not.toContain(name);
  });
});
