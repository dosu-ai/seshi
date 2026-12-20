import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type CaptureHost, handedTranscriptDir } from "@seshi/kit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  AMP_CAPTURE,
  AMP_HOOKS,
  ampInstaller,
  finishedTurns,
  identifyAmpThread,
  locateAmpThread,
  pluginPath,
} from "./capture";
import { PLUGIN_MARKER } from "./plugin";

const THREAD = "T-00000000-0000-4000-8000-000000000001";
const exported = {
  id: THREAD,
  messages: [
    { messageId: 1, role: "user", content: [{ type: "text", text: "Check this" }] },
    {
      messageId: 2,
      role: "assistant",
      createdAt: "2026-12-15T01:00:02Z",
      usage: {
        model: "m",
        inputTokens: 3,
        outputTokens: 1,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
      content: [{ type: "text", text: "OK" }],
    },
  ],
};

let dir: string;
let host: CaptureHost;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seshi-amp-capture-"));
  host = {
    home: join(dir, "home"),
    platform: process.platform,
    env: { PATH: join(dir, "bin"), XDG_CONFIG_HOME: join(dir, "config") },
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function parse(event: string, payload: unknown) {
  const handler = AMP_HOOKS.find((h) => h.event === event);
  if (!handler) throw new Error(`no ${event} hook`);
  return handler.parse(payload, host);
}

/** A stand-in `amp` on PATH: it prints `$3.json` and records seshi's variables. */
function fakeAmp(): void {
  mkdirSync(join(dir, "bin"));
  writeFileSync(
    join(dir, "bin", "amp"),
    `#!/bin/sh\necho "$@ $SESHI_TOKEN$AMP_THREADS_TOKEN" >> "${join(dir, "calls")}"\n/bin/cat "${dir}/$3.json"\n`,
    { mode: 0o700 },
  );
}

it("leaves out a turn that is still running when its export is taken", () => {
  const [prompt, reply] = exported.messages;
  const calling = {
    messageId: 4,
    role: "assistant",
    state: { type: "complete" },
    content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }],
  };
  const streaming = { messageId: 5, role: "assistant", state: { type: "streaming" }, content: [] };
  const next = { ...prompt, messageId: 3 };
  expect(
    finishedTurns({ ...exported, messages: [prompt, reply, next, calling, streaming] }),
  ).toEqual(exported);
  // A thread with no finished turn is left for the converter to refuse.
  const early = { ...exported, messages: [prompt, calling] };
  expect(finishedTurns(early)).toBe(early);
  const cut = { ...exported, messages: [prompt, { ...reply, state: { type: "cancelled" } }, next] };
  expect(finishedTurns(cut)).toEqual({ ...cut, messages: cut.messages.slice(0, 2) });
});

it.skipIf(process.platform === "win32")(
  "reads a finished turn's thread through amp threads export, as an ATIF document",
  async () => {
    fakeAmp();
    writeFileSync(join(dir, `${THREAD}.json`), JSON.stringify(exported));
    host = { ...host, env: { ...host.env, SESHI_TOKEN: "secret", AMP_THREADS_TOKEN: "api" } };
    const result = parse("Stop", { session_id: THREAD, cwd: dir });
    expect(result.captures).toMatchObject([{ session_id: THREAD, cwd: dir }]);
    const read = result.captures[0]?.read;
    if (!read) throw new Error("no read");
    const { transcript } = (await read()) ?? { transcript: "" };
    expect(JSON.parse(transcript)).toMatchObject({
      schema_version: "ATIF-v1.8",
      session_id: THREAD,
      agent: { name: "amp" },
      steps: [{ source: "user" }, { source: "agent", message: "OK" }],
    });
    // seshi's own credentials stay out of Amp's environment.
    expect(readFileSync(join(dir, "calls"), "utf8")).toBe(`threads export ${THREAD} \n`);
    expect(identifyAmpThread(`/x/${THREAD}.json`, transcript)).toEqual({ session_id: THREAD });
  },
);

it.skipIf(process.platform === "win32")(
  "fails the read without echoing Amp's output when the export fails or is another thread",
  async () => {
    fakeAmp();
    const read = parse("Stop", { session_id: THREAD }).captures[0]?.read;
    await expect(read?.()).rejects.toThrow(/amp threads export failed/);
    writeFileSync(
      join(dir, `${THREAD}.json`),
      JSON.stringify({ ...exported, id: THREAD.replace(/1$/, "2") }),
    );
    await expect(read?.()).rejects.toThrow(/another thread/);
  },
);

it("announces a new thread and refuses a payload without a thread id", () => {
  expect(parse("SessionStart", { session_id: THREAD, cwd: "/w" })).toEqual({
    captures: [],
    announce: { session_id: THREAD, cwd: "/w" },
  });
  expect(() => parse("Stop", { session_id: "not-a-thread" })).toThrow(/thread id/);
  expect(() => parse("Stop", {})).toThrow(/thread id/);
});

it("identifies and locates only the documents seshi wrote for a thread", () => {
  const head = `{"schema_version":"ATIF-v1.8","session_id":"${THREAD}","agent":{}}`;
  expect(identifyAmpThread(`/x/${THREAD}.json`, head)).toEqual({ session_id: THREAD });
  expect(identifyAmpThread(`/x/${THREAD.replace(/1$/, "2")}.json`, head)).toBeNull();
  expect(identifyAmpThread(`/x/${THREAD}.jsonl`, head)).toBeNull();
  expect(identifyAmpThread(`/x/${THREAD}.json`, '{"info":{}}')).toBeNull();

  expect(locateAmpThread(THREAD, host)).toBeUndefined();
  const kept = join(handedTranscriptDir(host, "amp"), `${THREAD}.json`);
  mkdirSync(handedTranscriptDir(host, "amp"), { recursive: true });
  writeFileSync(kept, head);
  expect(locateAmpThread(THREAD, host)).toBe(kept);
  expect(locateAmpThread("../escape", host)).toBeUndefined();
  expect(AMP_CAPTURE.sweep?.[0]?.match(`${THREAD}.json`)).toBe(true);
  expect(AMP_CAPTURE.sweep?.[0]?.match("notes.json")).toBe(false);
});

it("installs, reports and removes its plugin in Amp's settings folder", async () => {
  const context = { ...host, command: ["/usr/local/bin/seshi"] };
  expect(ampInstaller.detect(host)).toBe(false);
  mkdirSync(join(dir, "config", "amp"), { recursive: true });
  expect(ampInstaller.detect(host)).toBe(true);
  expect(pluginPath(host)).toBe(join(dir, "config", "amp", "plugins", "seshi.ts"));

  const plan = await ampInstaller.plan?.(context);
  expect(plan?.files).toMatchObject([{ path: pluginPath(host), action: "create" }]);
  const report = await ampInstaller.install(context);
  expect(report.changed).toEqual([pluginPath(host)]);
  expect(report.notes.join("\n")).toContain("restart Amp");
  expect(readFileSync(pluginPath(host), "utf8")).toContain(PLUGIN_MARKER);
  expect((await ampInstaller.status(context)).installed).toBe(true);
  expect((await ampInstaller.install(context)).changed).toEqual([]);

  expect((await ampInstaller.uninstall(context)).changed).toEqual([pluginPath(host)]);
  expect((await ampInstaller.status(context)).installed).toBe(false);
  // Without XDG_CONFIG_HOME it falls back to ~/.config/amp.
  expect(pluginPath({ ...host, env: {} })).toBe(
    join(host.home, ".config", "amp", "plugins", "seshi.ts"),
  );
});

it.skipIf(process.platform === "win32")(
  "the plugin hands each finished turn and new thread to seshi without waiting",
  async () => {
    const record = join(dir, "hooks");
    const fake = join(dir, "fake-seshi.mjs");
    writeFileSync(
      fake,
      `import { appendFileSync } from "node:fs";
let input = "";
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => {
  appendFileSync(${JSON.stringify(record)}, JSON.stringify({ args: process.argv.slice(2), input }) + "\\n");
  if (process.argv[4] === "SessionStart") console.log(JSON.stringify({ message: "captured" }));
});
`,
    );
    const context = { ...host, command: [process.execPath, fake] };
    mkdirSync(join(dir, "config", "amp"), { recursive: true });
    await ampInstaller.install(context);
    const plugin = await import(pathToFileURL(pluginPath(host)).href);

    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    plugin.default({ on: (name: string, handler: never) => handlers.set(name, handler) });
    expect([...handlers.keys()].sort()).toEqual(["agent.end", "session.start"]);

    const notes: string[] = [];
    const ctx = { ui: { notify: async (message: string) => notes.push(message) } };
    // Three turns end at once: one hand-over runs, and one more after it covers the other two.
    for (let turn = 0; turn < 3; turn++) {
      expect(handlers.get("agent.end")?.({ thread: { id: THREAD }, status: "done" }, ctx)).toBe(
        undefined,
      );
    }
    handlers.get("session.start")?.({ thread: { id: THREAD } }, ctx);
    handlers.get("agent.end")?.({ thread: {} }, ctx);

    const calls = () =>
      readFileSync(record, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .map(({ args, input }) => ({ args, input: JSON.parse(input) }));
    await vi.waitFor(() => expect(calls()).toHaveLength(3), { timeout: 10_000 });
    const cwd = process.cwd();
    const stops = calls().filter((call) => call.args[2] === "Stop");
    expect(calls().filter((call) => call.args[2] === "SessionStart")).toEqual([
      { args: ["hook", "amp", "SessionStart"], input: { session_id: THREAD, cwd } },
    ]);
    expect(stops).toEqual([
      {
        args: ["hook", "amp", "Stop"],
        input: { session_id: THREAD, cwd, ended_at: expect.any(Number) },
      },
      {
        args: ["hook", "amp", "Stop"],
        input: { session_id: THREAD, cwd, ended_at: expect.any(Number) },
      },
    ]);
    await vi.waitFor(() => expect(notes).toEqual(["captured"]));
  },
);
