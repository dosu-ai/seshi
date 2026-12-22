/**
 * The Session Capture chip and /session-capture (F9.4), under `claude plugin test` (the engine's
 * own test kit; vitest does not run this file). The hooks registered on `on` here stand for the
 * engine and for the seshi CLI: `process.run` answers as `seshi statusline --json` and
 * `seshi capture off|on --json` would, from a small in-memory session state.
 */

import type { On } from "claude-code";
import { type Engine, expect, mock, test } from "claude-code/testing";

const SESSION = "s-1";
const SURFACES = ["terminal", "desktop"] as const;

const CHIP = {
  plugin: "seshi",
  component: "SessionMode",
  props: { modes: ["plan"] },
} as const;

const BAND = {
  plugin: "seshi",
  component: "AbovePrompt",
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 4,
    bodyColumns: 80,
    scroll: { offset: 0, bodyRows: 4 },
    view: {},
  },
} as const;

/** What the fake seshi knows, and every command line it was run with. */
type World = {
  capturing: boolean;
  /** Set when a shared rule keeps the session off whatever its toggle says. */
  excluded?: string;
  sent: boolean;
  problems: string[];
  missing?: boolean;
  /** The session's id, once /clear or /resume moved on from `SESSION`. */
  session?: string;
  calls: string[][];
  /** The `seshi login` runs, and how the test's person ends the one under way. */
  logins?: number;
  finish?: (exitCode: number, said?: string) => void;
  /** What `seshi login` says first; the device flow's prompt when left out. */
  prompt?: string[];
  /** The session's environment: a laptop's, with nothing of a cloud VM, when left out. */
  env?: Record<string, string>;
  /** Files on the VM, by path. */
  files?: Record<string, string>;
  /** The environment each command line ran with, beside `calls`. */
  envs?: (Record<string, string> | undefined)[];
  /** How `seshi login --proxy-auth` ends. */
  proxyLogin?: { exitCode: number; stderr: string };
};

const PAGE = "https://idp.test/activate";
/** As `seshi login` writes it to stderr, in pieces that end anywhere. */
const DEVICE = [
  `To sign in, open ${PAGE} and enter the co`,
  "de WDJB-MJHT\nWaiting for you to sign in…\n",
];

/** The engine and seshi beneath the plugin, and a clock the test moves. */
function seshi(on: On, world: World) {
  const clock = mock.clock(on);
  // The engine's own drawing: the footer's mode labels, or the band's rows.
  on("ui.render", ($, e) => {
    const { Text } = $.ui.resolve(e);
    return <Text>plan mode</Text>;
  });
  on("session.id", () => ({ value: world.session ?? SESSION }));
  // As the engine answers for a name one of the plugin's own skills holds.
  on("command.register", () => ({
    deny: '"/session-capture" refused: it is the plugin\'s /seshi:session-capture',
  }));
  // The skill, for the model.
  on("command.run", (_, e) => ({ text: `skill: ${e.args}` }));
  on("session.end", (_, e) => ({ sessionId: e.sessionId }));
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  on("session.machine", () => ({
    value: {
      sysname: "Darwin",
      release: "24",
      machine: "arm64",
      packageManagers: [],
      runtimes: [],
    },
  }));
  on("env.get", (_, e) => ({ value: world.env?.[e.name] }));
  on("process.hookEnv", () => ({ value: { CLAUDE_PROJECT_DIR: "/repo" } }));
  on("fs.read", (_, e) => {
    const text = world.files?.[e.path];
    if (text === undefined) throw new Error("ENOENT");
    return { value: text };
  });
  on("fs.stat", (_, e) => {
    if (world.files?.[e.path] === undefined) throw new Error("ENOENT");
    return { value: { kind: "file", size: 0, mtimeMs: 0, isLink: false } };
  });
  on("process.spawn", async function* (_, e) {
    world.calls.push([...e.argv]);
    if (world.missing) throw new Error("spawn seshi ENOENT");
    world.logins = (world.logins ?? 0) + 1;
    const ended = new Promise<{ exitCode: number; said?: string }>((resolve) => {
      world.finish = (exitCode, said) => resolve({ exitCode, ...(said ? { said } : {}) });
    });
    for (const text of world.prompt ?? DEVICE) yield { stream: "stderr", text };
    const { exitCode, said } = await ended;
    if (said) yield { stream: "stderr", text: said };
    return { value: { code: exitCode, signal: null } };
  });
  on("process.run", (_, e) => {
    const argv = [...e.argv];
    world.calls.push(argv);
    if (world.missing) throw new Error("spawn seshi ENOENT");
    world.envs?.push(e.init?.env);
    const [, sub, which] = argv;
    if (sub === "login") {
      const { exitCode, stderr } = world.proxyLogin ?? { exitCode: 0, stderr: "" };
      if (exitCode === 0) world.problems = [];
      return {
        value: { exitCode, stdout: "", stderr, isStdoutTruncated: false, isStderrTruncated: false },
      };
    }
    if (sub === "statusline") {
      const capturing = world.capturing && world.excluded === undefined;
      const reason = world.excluded ?? (capturing ? "captured" : "turned off for this session");
      return {
        value: {
          exitCode: 0,
          stdout: JSON.stringify({ capturing, level: "session", reason, problems: world.problems }),
          stderr: "",
          isStdoutTruncated: false,
          isStderrTruncated: false,
        },
      };
    }
    if (sub === "capture" && (which === "on" || which === "off")) {
      const retracting = which === "off" && world.sent;
      world.capturing = which === "on";
      return {
        value: {
          exitCode: 0,
          stdout: JSON.stringify({
            agent: "claude-code",
            session_id: SESSION,
            capture: which === "on",
            retracting,
            fresh: false,
            unfrozen: false,
          }),
          stderr: "",
          isStdoutTruncated: false,
          isStderrTruncated: false,
        },
      };
    }
    return {
      value: {
        exitCode: 2,
        stdout: "",
        stderr: "usage: seshi …",
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    };
  });
  return clock;
}

/** `/session-capture <args>` typed at the prompt. */
const typed = ($: Engine, args: string, command = "seshi:session-capture") =>
  $.command.run({
    command,
    args,
    origin: { kind: "composer" },
    presentation: { isFullscreen: false, columns: 100 },
  });

const start = ($: Engine) =>
  $.session.start({ cwd: "/repo", surface: "desktop", isInteractive: true });

test("the chip shows what seshi says, on every surface, with the engine's mode labels", async ($, on) => {
  const world: World = { capturing: true, sent: true, problems: [], calls: [] };
  seshi(on, world);
  await start($);
  // It asked seshi about this session, by its id, on stdin.
  expect(world.calls[0]).toEqual(["seshi", "statusline", "--json", "--agent", "claude-code"]);
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...CHIP, surface });
    expect((await ui.find({ key: "session-capture" }))?.text).toBe("Session Capture ◉");
    expect(await ui.find({ type: "Text", text: /plan mode/ })).toBeDefined();
    await ui.unmount();
  }
});

test("the chip says ⏸ and what needs action when the session is not captured", async ($, on) => {
  const world: World = { capturing: false, sent: false, problems: ["3 queued"], calls: [] };
  seshi(on, world);
  await start($);
  const ui = await $.ui.mount({ ...CHIP, surface: "desktop" });
  expect((await ui.find({ key: "session-capture" }))?.text).toBe("Session Capture ⏸ · 3 queued");
  await ui.unmount();
});

test("without seshi on the PATH the chip says so, a click says how to fix it, and the skill gets the command", async ($, on) => {
  const world: World = { capturing: false, sent: false, problems: [], missing: true, calls: [] };
  seshi(on, world);
  await start($);
  const ui = await $.ui.mount({ ...CHIP, surface: "desktop" });
  expect((await ui.find({ key: "session-capture" }))?.text).toBe(
    "Session Capture ⏸ · seshi not found",
  );
  await ui.unmount();
  const chip = await footer($, "desktop");
  await chip.click();
  await until(async () =>
    (await chip.band()).text.endsWith("Set its full path in the seshi plugin's options."),
  );
  await chip.unmount();
  // The session's shell may find a seshi that this module cannot.
  for (const args of ["off", "on", "status", ""]) {
    expect((await typed($, args)).text).toBe(`skill: ${args}`);
  }
});

test("clicking the chip turns capture off, retracts, shows the banner for five seconds", async ($, on) => {
  const world: World = { capturing: true, sent: true, problems: [], calls: [] };
  const clock = seshi(on, world);
  await start($);
  for (const surface of SURFACES) {
    // Captured again, and the chip has asked seshi since (its half-minute refresh).
    world.capturing = true;
    await clock.advance(30_000);
    const chip = await $.ui.mount({ ...CHIP, surface });
    expect((await chip.find({ key: "session-capture" }))?.text).toBe("Session Capture ◉");
    await chip.press({ key: "session-capture" });
    expect(world.calls.at(-2)).toEqual([
      "seshi",
      "capture",
      "off",
      "--session",
      SESSION,
      "--agent",
      "claude-code",
      "--json",
    ]);
    expect((await chip.find({ key: "session-capture" }))?.text).toBe("Session Capture ⏸");
    await chip.unmount();

    const band = await $.ui.mount({ ...BAND, surface });
    expect((await band.find({ type: "Text" }))?.text).toBe(
      "⏸ Session Capture is off · retracting what was uploaded",
    );
    await band.unmount();
    await clock.advance(5_000);
    const later = await $.ui.mount({ ...BAND, surface });
    expect((await later.find({ type: "Text" }))?.text).toBe("plan mode");
    await later.unmount();
  }
});

test("/session-capture sets and reports, and leaves the rest to the skill", async ($, on) => {
  const world: World = { capturing: true, sent: true, problems: [], calls: [] };
  seshi(on, world);
  await start($);
  // The plugin's skill, and the one `seshi capture install` writes.
  for (const command of ["seshi:session-capture", "session-capture"]) {
    const run = async (args: string) => (await typed($, args, command)).text;
    world.calls = [];
    expect(await run("off")).toBe(
      "Session Capture is now OFF. What was uploaded is being retracted from the session store.",
    );
    expect(await run("ON")).toBe("Session Capture is now ON.");
    expect(await run("status")).toBe("Session Capture is ON: captured.");
    // With no word it reports, as the skill does in every agent.
    expect(await run("")).toBe("Session Capture is ON: captured.");
    expect(await run("share")).toBe("skill: share");
    expect(world.calls.filter((c) => c[1] === "capture")).toHaveLength(2);
  }
});

test("the chip shows and refreshes before the first turn, though the command's name is taken", async ($, on) => {
  const world: World = { capturing: true, sent: true, problems: [], calls: [] };
  const clock = seshi(on, world);
  await start($);
  const ui = await footer($, "desktop");
  expect(await ui.label()).toBe("Session Capture ◉");
  // Started again (a reload), it still asks once each half minute.
  await start($);
  world.calls = [];
  world.problems = ["upload failing"];
  await clock.advance(30_000);
  expect(await ui.label()).toBe("Session Capture ◉ · upload failing");
  expect(world.calls).toHaveLength(1);
  await ui.unmount();
});

test("a first refresh that fails does not stop the next ones", async ($, on) => {
  const world: World = { capturing: true, sent: true, problems: [], missing: true, calls: [] };
  const clock = seshi(on, world);
  await start($);
  const ui = await footer($, "desktop");
  expect(await ui.label()).toBe("Session Capture ⏸ · seshi not found");
  world.missing = false;
  await clock.advance(30_000);
  expect(await ui.label()).toBe("Session Capture ◉");
  await ui.unmount();
});

test("after /clear or /resume the chip soon shows the session it went on as", async ($, on) => {
  const world: World = { capturing: false, sent: true, problems: [], calls: [] };
  const clock = seshi(on, world);
  await start($);
  const ui = await footer($, "desktop");
  for (const reason of ["clear", "resume"] as const) {
    expect(await ui.label()).toBe("Session Capture ⏸");
    await $.session.end({ reason, sessionId: SESSION, resume: { id: SESSION } });
    Object.assign(world, { session: "s-2", capturing: true });
    await clock.advance(500);
    expect(await ui.label()).toBe("Session Capture ◉");
    world.capturing = false;
    await clock.advance(30_000);
  }
  await ui.unmount();
});

test("turning it on where a shared rule keeps it off says so", async ($, on) => {
  const world: World = {
    capturing: false,
    excluded: "the repo turns capture off (.seshi/config.toml)",
    sent: false,
    problems: [],
    calls: [],
  };
  seshi(on, world);
  await start($);
  const answer = await typed($, "on");
  expect(answer.text).toBe(
    "Session Capture is on for this session, but it is still not captured: the repo turns capture off (.seshi/config.toml).",
  );
  const ui = await $.ui.mount({ ...CHIP, surface: "desktop" });
  expect((await ui.find({ key: "session-capture" }))?.text).toBe("Session Capture ⏸");
  await ui.unmount();
});

test("the chip asks seshi again every half minute", async ($, on) => {
  const world: World = { capturing: true, sent: true, problems: [], calls: [] };
  const clock = seshi(on, world);
  await start($);
  world.capturing = false;
  world.problems = ["sign in"];
  await clock.advance(30_000);
  const ui = await $.ui.mount({ ...CHIP, surface: "desktop" });
  expect((await ui.find({ key: "session-capture" }))?.text).toBe("Session Capture ⏸ · sign in");
  await ui.unmount();
});

/** Until the sign-in a click started in the background has got as far as `done`. */
async function until(done: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await done()) return;
    await Promise.resolve();
  }
  throw new Error("the sign-in did not get there");
}

/** The chip on `surface`, and what it and the line above the prompt say now. */
async function footer($: Engine, surface: (typeof SURFACES)[number]) {
  const chip = await $.ui.mount({ ...CHIP, surface });
  return {
    click: () => chip.press({ key: "session-capture" }),
    label: async () => (await chip.find({ key: "session-capture" }))?.text,
    band: async () => {
      const band = await $.ui.mount({ ...BAND, surface });
      const link = await band.find({ type: "Link" });
      const texts = await band.findAll({ type: "Text" });
      await band.unmount();
      // The mount draws the engine's own row too ("plan mode").
      const ours = texts.map((t) => t.text).filter((text) => text !== "plan mode");
      return { href: link?.props.href, text: ours.join(" ") };
    },
    unmount: () => chip.unmount(),
  };
}

const toggles = (world: World) => world.calls.filter((c) => c[1] === "capture");
const opened = (world: World) => world.calls.filter((c) => c[0] === "open");

test("signed out, a click signs in, opens the page once, and never pauses capture", async ($, on) => {
  const world: World = { capturing: true, sent: true, problems: [], calls: [] };
  const clock = seshi(on, world);
  await start($);
  for (const surface of SURFACES) {
    Object.assign(world, {
      capturing: true,
      problems: ["sign in", "1 queued"],
      calls: [],
      logins: 0,
    });
    await clock.advance(30_000);
    const ui = await footer($, surface);
    expect(await ui.label()).toBe("Session Capture ◉ · sign in · 1 queued");

    await ui.click();
    await until(() => opened(world).length === 1);
    expect(world.calls).toContainEqual(["seshi", "login"]);
    expect(opened(world)).toEqual([["open", PAGE]]);
    expect(await ui.label()).toBe("Session Capture ◉ · signing in… · 1 queued");
    expect(await ui.band()).toEqual({
      href: PAGE,
      text: "To sign in, open and enter the code WDJB-MJHT",
    });

    // Clicking again opens the same page: one sign-in runs.
    await ui.click();
    await ui.click();
    expect(opened(world)).toHaveLength(3);
    expect(world.logins).toBe(1);

    world.problems = [];
    world.finish?.(0);
    await until(async () => (await ui.label()) === "Session Capture ◉");
    expect(await ui.band()).toEqual({ href: undefined, text: "Session Capture: signed in" });
    expect(toggles(world)).toEqual([]);

    // Signed in, a click pauses again.
    await ui.click();
    expect(await ui.label()).toBe("Session Capture ⏸");
    expect(toggles(world)).toHaveLength(1);
    await ui.unmount();
  }
});

test("signed in elsewhere since the chip last asked, a click starts no login and does not pause", async ($, on) => {
  const world: World = { capturing: true, sent: true, problems: ["sign in"], calls: [] };
  seshi(on, world);
  await start($);
  const ui = await footer($, "desktop");
  expect(await ui.label()).toBe("Session Capture ◉ · sign in");
  world.problems = [];
  await ui.click();
  await until(async () => (await ui.label()) === "Session Capture ◉");
  expect(world.logins ?? 0).toBe(0);
  expect(toggles(world)).toEqual([]);
  await ui.unmount();
});

test("a sign-in that fails says why, and the chip can be clicked again", async ($, on) => {
  const world: World = { capturing: true, sent: true, problems: ["sign in"], calls: [] };
  const clock = seshi(on, world);
  await start($);
  const ui = await footer($, "desktop");
  await ui.click();
  await until(() => opened(world).length === 1);
  world.finish?.(5, "seshi: the sign-in code expired; run seshi login again\n");
  await until(async () => (await ui.label()) === "Session Capture ◉ · sign in");
  expect((await ui.band()).text).toBe(
    "Session Capture: not signed in: the sign-in code expired; run seshi login again",
  );

  // The next one's page and code replace why the last failed.
  await ui.click();
  await until(() => opened(world).length === 2);
  expect(await ui.band()).toEqual({
    href: PAGE,
    text: "To sign in, open and enter the code WDJB-MJHT",
  });
  expect(world.logins).toBe(2);
  expect(toggles(world)).toEqual([]);
  world.finish?.(5);
  await until(async () => (await ui.band()).text.endsWith("seshi login stopped"));
  await clock.advance(20_000);
  expect((await ui.band()).text).toBe("");
  await ui.unmount();
});

test("a server the chip cannot sign in to says what to run", async ($, on) => {
  const world: World = {
    capturing: true,
    sent: true,
    problems: ["sign in"],
    prompt: [],
    calls: [],
  };
  seshi(on, world);
  await start($);
  const ui = await footer($, "desktop");
  await ui.click();
  await until(() => world.logins === 1);
  world.finish?.(2, "seshi: which server? seshi login --server <url>\nusage: seshi login …\n");
  await until(async () => (await ui.label()) === "Session Capture ◉ · sign in");
  expect((await ui.band()).text).toBe(
    "Session Capture: not signed in: which server? seshi login --server <url>",
  );
  expect(opened(world)).toEqual([]);

  world.missing = true;
  await ui.click();
  await until(async () => (await ui.label()) === "Session Capture ⏸ · seshi not found");
  expect(toggles(world)).toEqual([]);
  await ui.unmount();
});

test("an IdP without a device flow gets its browser page opened, with no code", async ($, on) => {
  const page = "https://idp.test/authorize?client_id=seshi&state=1";
  const world: World = {
    capturing: true,
    sent: true,
    problems: ["sign in"],
    prompt: [`Opening your browser to sign in. If it does not open, visit:\n  ${page}\n`],
    calls: [],
  };
  seshi(on, world);
  await start($);
  const ui = await footer($, "desktop");
  await ui.click();
  await until(() => opened(world).length === 1);
  expect(opened(world)).toEqual([["open", page]]);
  expect(await ui.band()).toEqual({ href: page, text: "To sign in, open" });
  world.finish?.(0);
  await ui.unmount();
});

test("paused and signed out, a click signs in and leaves the pause; the command still pauses", async ($, on) => {
  const world: World = { capturing: false, sent: true, problems: ["sign in"], calls: [] };
  seshi(on, world);
  await start($);
  const ui = await footer($, "desktop");
  await ui.click();
  await until(() => opened(world).length === 1);
  expect(await ui.label()).toBe("Session Capture ⏸ · signing in…");
  expect(toggles(world)).toEqual([]);
  expect((await typed($, "on")).text).toBe("Session Capture is now ON.");
  expect((await typed($, "off")).text).toContain("Session Capture is now OFF.");
  world.finish?.(0);
  await ui.unmount();
});

const CLOUD = {
  CLAUDE_CODE_REMOTE: "true",
  CLOUD_SESHI_SERVER: "https://seshi.acme.com",
  HOME: "/root",
};
const SETUP =
  "https://github.com/dosu-ai/seshi/blob/main/docs/claude-code-cloud.md#prepare-each-cloud-environment";

test("in a cloud session a click signs in through the environment's proxy, with no page", async ($, on) => {
  const world: World = {
    capturing: true,
    sent: true,
    problems: ["sign in"],
    env: CLOUD,
    calls: [],
  };
  seshi(on, world);
  await start($);
  const ui = await footer($, "desktop");
  await ui.click();
  await until(async () => (await ui.label()) === "Session Capture ◉");
  expect(world.calls).toContainEqual([
    "seshi",
    "login",
    "--server",
    "https://seshi.acme.com",
    "--proxy-auth",
  ]);
  expect(await ui.band()).toEqual({ href: undefined, text: "Session Capture: signed in" });
  expect(opened(world)).toEqual([]);
  expect(world.logins).toBeUndefined();
  expect(toggles(world)).toEqual([]);
  await ui.unmount();
});

test("a cloud sign-in that fails says why, with the setup page, for a minute", async ($, on) => {
  const world: World = {
    capturing: true,
    sent: true,
    problems: ["sign in"],
    env: CLOUD,
    calls: [],
  };
  const clock = seshi(on, world);
  await start($);
  const ui = await footer($, "desktop");
  const cases = [
    [
      "seshi: https://seshi.acme.com got no credential it accepts: does the network's proxy add a token for its host?\n",
      "Session Capture: not signed in: https://seshi.acme.com does not accept this environment's network secret (missing or wrong)",
    ],
    [
      "seshi: not allowed: HTTP 403\n",
      "Session Capture: not signed in: not allowed: HTTP 403. Is https://seshi.acme.com an allowed domain?",
    ],
  ] as const;
  for (const [stderr, text] of cases) {
    world.proxyLogin = { exitCode: 5, stderr };
    await ui.click();
    await until(async () => (await ui.band()).text !== "");
    expect(await ui.band()).toEqual({ href: SETUP, text });
    await until(async () => (await ui.label()) === "Session Capture ◉ · sign in");
    await clock.advance(59_000);
    expect((await ui.band()).href).toBe(SETUP);
    await clock.advance(1_000);
    expect((await ui.band()).text).toBe("");
  }
  expect(toggles(world)).toEqual([]);
  await ui.unmount();
});

test("a cloud session with no server set starts no login, and says so", async ($, on) => {
  const world: World = {
    capturing: true,
    sent: true,
    problems: ["sign in"],
    env: { CLAUDE_CODE_REMOTE: "true", HOME: "/root" },
    calls: [],
  };
  seshi(on, world);
  await start($);
  const ui = await footer($, "desktop");
  await ui.click();
  await until(async () => (await ui.band()).text !== "");
  expect(await ui.band()).toEqual({
    href: SETUP,
    text: "Session Capture: not signed in: CLOUD_SESHI_SERVER is not set, so there is no server to sign in to",
  });
  expect(world.calls.filter((c) => c[1] === "login")).toEqual([]);
  await ui.unmount();
});

test("where a repository's cloud hooks capture the session, the chip runs their seshi", async ($, on) => {
  // `cloudFolder("https://repo.acme.com")`, which src/cloud.test.ts pins.
  const folder = "seshi-cloud-repo.acme.com-e8263b5baa25992f";
  const world: World = {
    capturing: true,
    sent: true,
    problems: ["sign in"],
    env: CLOUD,
    files: { "/repo/.claude/seshi-cloud.sh": "#!/bin/sh\nserver='https://repo.acme.com'\n" },
    calls: [],
    envs: [],
  };
  const clock = seshi(on, world);
  await start($);
  // Until those hooks have signed in, the plugin's own capture the session.
  expect(world.calls[0]?.[0]).toBe("seshi");
  world.files = { ...world.files, [`/root/.local/state/${folder}/signed-in`]: "" };
  await clock.advance(30_000);
  Object.assign(world, { calls: [], envs: [] });

  const ui = await footer($, "desktop");
  await ui.click();
  await until(async () => (await ui.label()) === "Session Capture ◉");
  const theirs = `/root/.local/state/${folder}/npm/bin/seshi`;
  expect(world.calls.find((c) => c[1] === "login")).toEqual([
    theirs,
    "login",
    "--server",
    "https://repo.acme.com",
    "--proxy-auth",
  ]);
  expect((await typed($, "off")).text).toContain("Session Capture is now OFF.");
  expect(world.calls.map((c) => c[0]).filter((program) => program !== theirs)).toEqual([]);
  for (const env of world.envs ?? []) {
    expect(env).toEqual({
      SESHI_SERVER: "https://repo.acme.com",
      XDG_CONFIG_HOME: `/root/.config/${folder}`,
      XDG_STATE_HOME: `/root/.local/state/${folder}`,
    });
  }
  await ui.unmount();
});
