import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureSkill, hookHandler, type InstallContext, parseJsonc } from "@seshi/kit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  configPath,
  DEVIN_CAPTURE,
  DEVIN_EVENTS,
  devinInstaller,
  identifyDevinDocument,
} from "./capture";
import { devinDataDir } from "./paths";
import { devinFixture, writeDevinDb } from "./testing";

let home: string;
let context: InstallContext;
const host = (env: Record<string, string> = {}) => ({ env, home, platform: "darwin" as const });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "seshi-devin-"));
  context = { ...host(), command: ["/opt/seshi/bin/seshi"] };
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const parse = (event: string, payload: unknown, env: Record<string, string> = {}) => {
  const handler = hookHandler(DEVIN_CAPTURE, event);
  if (!handler) throw new Error(`no ${event} hook`);
  return handler.parse(payload, host(env));
};

describe("Devin's hooks", () => {
  const project = { DEVIN_PROJECT_DIR: "/Users/dev/code/calc" };
  beforeEach(() => {
    mkdirSync(devinDataDir(host()), { recursive: true });
    writeFileSync(join(devinDataDir(host()), "installation_id"), "3fa2c1d0-aaaa-bbbb");
  });

  it("capture a turn under the session's key, in the folder Devin names, read from its database", async () => {
    writeDevinDb(join(devinDataDir(host()), "sessions.db"), [devinFixture("dawn-lilac")]);
    const stop = parse("Stop", { hook_event_name: "Stop", session_id: "dawn-lilac" }, project);
    const [capture] = stop.captures;
    expect(capture).toMatchObject({
      session_id: "dawn-lilac.3fa2c1d0",
      cwd: "/Users/dev/code/calc",
    });
    const read = await capture.read?.();
    expect(JSON.parse(read?.transcript ?? "")).toMatchObject({
      session_id: "dawn-lilac.3fa2c1d0",
      extra: { devin_session: "dawn-lilac" },
    });
    const end = parse("SessionEnd", { session_id: "dawn-lilac", reason: "other" }, project);
    expect(end.captures[0]).toMatchObject({ session_id: "dawn-lilac.3fa2c1d0", final: true });
    expect(parse("PreCompact", { session_id: "dawn-lilac" }).captures).toHaveLength(1);
  });

  it("record at a session's start which session the run is, for the commands Devin runs", () => {
    const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    const start = parse(
      "SessionStart",
      { session_id: "dawn-lilac", source: "resume" },
      { ...project, DEVIN_TRACEPARENT: traceparent },
    );
    expect(start).toEqual({
      captures: [],
      traced: { trace: "0af7651916cd43dd8448eb211c80319c", session_id: "dawn-lilac.3fa2c1d0" },
    });
    expect(parse("SessionStart", { session_id: "dawn-lilac" }, project)).toEqual({ captures: [] });
    // Only a whole traceparent, as the CLI reads it: one it never matches is not recorded.
    const cut = { ...project, DEVIN_TRACEPARENT: "00-0af7651916cd43dd8448eb211c80319c-" };
    expect(parse("SessionStart", { session_id: "dawn-lilac" }, cut)).toEqual({ captures: [] });
  });

  it("carry out /session-capture typed by the person, for the session the payload names", () => {
    const prompt = (text: string) =>
      parse("UserPromptSubmit", { session_id: "dawn-lilac", prompt: text }, project);
    expect(prompt("/session-capture off")).toEqual({
      captures: [],
      request: {
        action: "off",
        session: { session_id: "dawn-lilac.3fa2c1d0", cwd: "/Users/dev/code/calc" },
      },
    });
    // Devin shows no hook output: a status is the skill's to answer.
    expect(prompt("/session-capture status\n")).toEqual({ captures: [] });
    expect(prompt("add a subtract function")).toEqual({ captures: [] });
  });

  it("refuse a payload with no session", () => {
    expect(() => parse("Stop", { hook_event_name: "Stop" })).toThrow(
      "devin: Stop has no session_id",
    );
  });

  it("refuse a session before Devin wrote its install id, rather than file it under another key", () => {
    rmSync(join(devinDataDir(host()), "installation_id"));
    expect(() => parse("Stop", { session_id: "dawn-lilac" }, project)).toThrow(
      /no Devin install id/,
    );
  });
});

describe("seshi's copy of a Devin session", () => {
  const head = (id: string) =>
    JSON.stringify({
      schema_version: "ATIF-v1.7",
      session_id: id,
      agent: { name: "devin", version: "unknown" },
      extra: {
        devin_session: "dawn-lilac",
        cwd: "/Users/dev/code/calc",
        started_at: "2026-12-09T00:06:55.000Z",
      },
      steps: [],
    });

  it("is known by its file name, folder and start", () => {
    expect(
      identifyDevinDocument("/x/dawn-lilac.3fa2c1d0.json", head("dawn-lilac.3fa2c1d0")),
    ).toEqual({
      session_id: "dawn-lilac.3fa2c1d0",
      cwd: "/Users/dev/code/calc",
      started_at: "2026-12-09T00:06:55.000Z",
    });
    // Every workspace it lists, for the rules.
    const two = head("dawn-lilac.3fa2c1d0").replace(
      '"cwd":"/Users/dev/code/calc",',
      '"cwd":"/Users/dev/code/calc","workspace_dirs":["/Users/dev/code/calc","/Users/dev/clients[old]"],',
    );
    expect(identifyDevinDocument("/x/dawn-lilac.3fa2c1d0.json", two)?.folders).toEqual([
      "/Users/dev/code/calc",
      "/Users/dev/clients[old]",
    ]);
    expect(identifyDevinDocument("/x/other.json", head("dawn-lilac"))).toBeNull();
    expect(identifyDevinDocument("/x/dawn-lilac.json", '{"info":{}}')).toBeNull();
  });
});

describe("the installer", () => {
  // biome-ignore lint/suspicious/noExplicitAny: a test walks Devin's config by path
  const config = () => parseJsonc(readFileSync(configPath(context), "utf8")) as Record<string, any>;
  const skill = () => join(home, ".config", "devin", "skills", "session-capture", "SKILL.md");

  it("ships the hooks and skill install writes as a plugin", async () => {
    const plugin = join(import.meta.dirname, "../plugin");
    await devinInstaller.install({ ...context, command: ["seshi"] });
    expect(JSON.parse(readFileSync(join(plugin, "hooks.json"), "utf8"))).toEqual(config().hooks);
    expect(readFileSync(join(plugin, "skills", "session-capture", "SKILL.md"), "utf8")).toBe(
      captureSkill(["seshi"]),
    );
    expect(
      JSON.parse(readFileSync(join(plugin, ".devin-plugin", "plugin.json"), "utf8")).name,
    ).toBe("seshi");
  });

  it("adds seshi's hooks to Devin's config beside the person's, and takes only them out", async () => {
    mkdirSync(join(home, ".config", "devin"), { recursive: true });
    const theirs = { type: "command", command: "/usr/local/bin/audit.sh", timeout: 5 };
    writeFileSync(
      configPath(context),
      `{\n  // set up by the person\n  "version": 1,\n  "hooks": { "Stop": [{ "hooks": [${JSON.stringify(theirs)}] }] }\n}\n`,
    );
    expect(devinInstaller.detect(context)).toBe(true);
    const report = await devinInstaller.install(context);
    expect(report.changed).toEqual([configPath(context), skill()]);
    const hooks = config().hooks;
    expect(Object.keys(hooks)).toEqual(["Stop", ...DEVIN_EVENTS.filter((e) => e !== "Stop")]);
    expect(hooks.Stop).toEqual([
      { hooks: [theirs] },
      {
        hooks: [{ type: "command", command: "/opt/seshi/bin/seshi hook devin Stop", timeout: 30 }],
      },
    ]);
    expect(readFileSync(configPath(context), "utf8")).toContain("// set up by the person");
    expect(readFileSync(skill(), "utf8")).toContain("`devin` in Devin CLI");
    expect(await devinInstaller.status(context)).toMatchObject({ installed: true, notes: [] });
    // Twice is once, and the dry run plans nothing.
    expect((await devinInstaller.install(context)).changed).toEqual([]);
    expect((await devinInstaller.plan?.(context))?.files.map((f) => f.action)).toEqual([
      "unchanged",
      "unchanged",
    ]);

    expect((await devinInstaller.uninstall(context)).changed).toEqual([
      configPath(context),
      skill(),
    ]);
    expect(config()).toEqual({ version: 1, hooks: { Stop: [{ hooks: [theirs] }] } });
    expect(existsSync(skill())).toBe(false);
    expect(await devinInstaller.status(context)).toMatchObject({ installed: false });
  });

  it("keeps another program's hook with seshi's arguments, and seshi's under each matcher", async () => {
    mkdirSync(join(home, ".config", "devin"), { recursive: true });
    const audit = { type: "command", command: "/opt/team/audit hook devin Stop" };
    const ours = "/opt/seshi/bin/seshi hook devin SessionStart";
    const groups = ["startup", "resume"].map((matcher) => ({
      matcher,
      hooks: [{ type: "command", command: ours }],
    }));
    writeFileSync(
      configPath(context),
      JSON.stringify({ hooks: { Stop: [{ hooks: [audit] }], SessionStart: groups } }),
    );
    await devinInstaller.install(context);
    await devinInstaller.install(context);
    const hooks = config().hooks;
    expect(hooks.Stop[0].hooks).toEqual([audit]);
    expect(hooks.SessionStart.map((g: { matcher?: string }) => g.matcher)).toEqual([
      "startup",
      "resume",
    ]);
    await devinInstaller.uninstall(context);
    expect(config()).toEqual({ hooks: { Stop: [{ hooks: [audit] }] } });
  });

  it("moves seshi's hooks to another command where they are, keeping a timeout", async () => {
    await devinInstaller.install(context);
    const raised = config();
    raised.hooks.Stop[0].hooks[0].timeout = 73;
    writeFileSync(configPath(context), JSON.stringify(raised));
    const moved = { ...context, command: ["/opt/new/seshi"], recorded: ["/opt/seshi/bin/seshi"] };
    await devinInstaller.install(moved);
    expect(config().hooks.Stop).toEqual([
      { hooks: [{ type: "command", command: "/opt/new/seshi hook devin Stop", timeout: 73 }] },
    ]);
  });

  it("refuses to install over an event it cannot read, and uninstall leaves unreadable hooks", async () => {
    mkdirSync(join(home, ".config", "devin"), { recursive: true });
    const odd = JSON.stringify({ hooks: { Stop: { hooks: [] } } });
    writeFileSync(configPath(context), odd);
    await expect(devinInstaller.install(context)).rejects.toThrow(
      "Devin's config.json has hooks for Stop that are not a list of groups",
    );
    expect(readFileSync(configPath(context), "utf8")).toBe(odd);
    writeFileSync(configPath(context), JSON.stringify({ hooks: "theirs" }));
    expect((await devinInstaller.uninstall(context)).changed).not.toContain(configPath(context));
    expect(config()).toEqual({ hooks: "theirs" });
  });

  it("takes out seshi's hooks under any event, not only the ones it installs", async () => {
    mkdirSync(join(home, ".config", "devin"), { recursive: true });
    const old = { type: "command", command: "/opt/seshi/bin/seshi hook devin Retired" };
    writeFileSync(configPath(context), JSON.stringify({ hooks: { Retired: [{ hooks: [old] }] } }));
    await devinInstaller.uninstall(context);
    expect(config()).toEqual({});
  });

  it("is found by a Devin install that has not written its config yet", () => {
    expect(devinInstaller.detect(context)).toBe(false);
    mkdirSync(devinDataDir(context), { recursive: true });
    expect(devinInstaller.detect(context)).toBe(true);
  });
});
