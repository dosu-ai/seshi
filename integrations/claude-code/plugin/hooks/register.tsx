import type { EngineInterface, Register } from "claude-code";
import { atom, read, update } from "claude-code";

import type { Banner, Capture, CaptureShape } from "../types";

const LABEL = "Session Capture";
const CAPTURING = "◉";
const NOT_CAPTURING = "⏸";
const BANNER_MS = 5_000;
const SIGN_IN_FAILED_MS = 20_000;
/** Longer where the line has a page to open. */
const CLOUD_FAILED_MS = 60_000;
const CLOUD_SETUP =
  "https://github.com/dosu-ai/seshi/blob/main/docs/claude-code-cloud.md#prepare-each-cloud-environment";
const REFRESH_MS = 30_000;
/** The problem `seshi statusline` names while uploads wait for a sign-in. */
const SIGN_IN = "sign in";
/** The problem shown when seshi could not be run at all. */
const NOT_FOUND = "seshi not found";
/** `/session-capture` as the engine names it: this plugin's own skill, or the one `seshi capture
 * install` wrote. A skill holds the name, so `$.command.register` refuses it. */
const COMMANDS = ["seshi:session-capture", "session-capture"] as const;
/** How long after a session ends in /clear or /resume the next one's id is in place. */
const NEXT_SESSION_MS = 500;
const CAPTURE_SHAPE: CaptureShape = "capture-1";

const capture = atom({ plugin: "seshi", key: "capture" } as const, null, { shape: CAPTURE_SHAPE });
const banner = atom({ plugin: "seshi", key: "banner" } as const, null);
const signInPage = atom({ plugin: "seshi", key: "signIn" } as const, null);

let hide: { cancel(): void } | undefined;
let tick: { cancel(): void } | undefined;
/** Whether this module's `seshi login` runs: a reload ends the child and starts this over. */
let signingIn = false;

/** The seshi that captures this session: how to run it, and in a cloud session the server it
 * signs in to with the token the environment's proxy adds. */
type Seshi = {
  program: string;
  env?: Record<string, string>;
  isCloud?: true;
  server?: string;
};

type Ran = { exitCode: number; stdout: string; stderr: string };

/** A repository's own cloud hooks (`.claude/seshi-cloud.sh`), once they have signed in: they
 * capture the session, with a seshi and folders of their own, and the plugin's hooks leave it to
 * them. The same test as `leftToRepository` in ../../src/capture.ts. */
async function repositorySeshi($: EngineInterface): Promise<Seshi | undefined> {
  try {
    const { CLAUDE_PROJECT_DIR } = await $.process.hookEnv();
    const script = await $.fs.read(`${CLAUDE_PROJECT_DIR}/.claude/seshi-cloud.sh`);
    const server = /^server='([^']+)'$/m.exec(script)?.[1];
    if (!server) return undefined;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(server));
    const key = [...new Uint8Array(digest)]
      .slice(0, 8)
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    const host = new URL(server).hostname.replace(/[^A-Za-z0-9.-]/g, "_");
    const home = await $.env.get("HOME");
    const state = `${home}/.local/state/seshi-cloud-${host}-${key}`;
    // Rejects until they have signed in.
    await $.fs.stat(`${state}/signed-in`);
    return {
      program: `${state}/npm/bin/seshi`,
      env: {
        SESHI_SERVER: server,
        XDG_CONFIG_HOME: `${home}/.config/seshi-cloud-${host}-${key}`,
        XDG_STATE_HOME: state,
      },
      isCloud: true,
      server,
    };
  } catch {
    return undefined;
  }
}

async function seshiHere($: EngineInterface, program: string): Promise<Seshi> {
  if ((await $.env.get("CLAUDE_CODE_REMOTE")) !== "true") return { program };
  const server = await $.env.get("CLOUD_SESHI_SERVER");
  return (await repositorySeshi($)) ?? { program, isCloud: true, ...(server ? { server } : {}) };
}

async function seshi(
  $: EngineInterface,
  program: string,
  args: readonly string[],
  stdin?: string,
): Promise<Ran | undefined> {
  try {
    const here = await seshiHere($, program);
    return await $.process.run([here.program, ...args], {
      timeoutMs: 15_000,
      ...(here.env ? { env: here.env } : {}),
      ...(stdin === undefined ? {} : { stdin }),
    });
  } catch {
    return undefined;
  }
}

function firstLine(text: string): string | undefined {
  return text
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l !== "");
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function failure(ran: Ran): string {
  for (const text of [ran.stdout, ran.stderr]) {
    const parsed = tryParseJson(text) as { error?: unknown } | null | undefined;
    const said =
      parsed?.error && typeof parsed.error === "object" && "message" in parsed.error
        ? String((parsed.error as { message: unknown }).message)
        : typeof parsed?.error === "string"
          ? parsed.error
          : undefined;
    const line = said === undefined ? undefined : firstLine(said);
    if (line) return line;
  }
  return firstLine(`${ran.stderr}\n${ran.stdout}`) ?? `seshi exited ${ran.exitCode}`;
}

async function refresh($: EngineInterface, program: string): Promise<Capture> {
  const session_id = await $.session.id();
  const ran = await seshi(
    $,
    program,
    ["statusline", "--json", "--agent", "claude-code"],
    JSON.stringify({ session_id }),
  );
  let next: Capture;
  if (ran === undefined) {
    next = { capturing: false, reason: "seshi was not found", problems: [NOT_FOUND] };
  } else {
    try {
      const said = JSON.parse(ran.stdout) as Partial<Capture>;
      next = {
        capturing: said.capturing === true,
        reason: typeof said.reason === "string" ? said.reason : "",
        problems: Array.isArray(said.problems) ? said.problems.map(String) : [],
      };
    } catch {
      next = { capturing: false, reason: failure(ran), problems: ["seshi failed"] };
    }
  }
  await update($, capture, () => next);
  return next;
}

async function flash($: EngineInterface, text: string | Banner, ms = BANNER_MS): Promise<void> {
  await update($, banner, () => text);
  hide?.cancel();
  hide = $.clock.after(ms, () => {
    void update($, banner, () => null);
  });
}

/** What happened, or undefined when seshi could not be run. */
async function setCapture(
  $: EngineInterface,
  program: string,
  which: "on" | "off",
): Promise<string | undefined> {
  const session_id = await $.session.id();
  const ran = await seshi($, program, [
    "capture",
    which,
    "--session",
    session_id,
    "--agent",
    "claude-code",
    "--json",
  ]);
  if (ran === undefined) {
    await refresh($, program);
    return undefined;
  }
  if (ran.exitCode !== 0) {
    await flash($, `${NOT_CAPTURING} ${LABEL} could not change`);
    return `${LABEL} could not change: ${failure(ran)}`;
  }
  let said: { retracting?: boolean; fresh?: boolean; unfrozen?: boolean } = {};
  try {
    said = JSON.parse(ran.stdout);
  } catch {
    said = {};
  }
  const now = await refresh($, program);
  if (which === "off") {
    const retracting = said.retracting === true;
    await flash(
      $,
      `${NOT_CAPTURING} ${LABEL} is off${retracting ? " · retracting what was uploaded" : ""}`,
    );
    return `${LABEL} is now OFF.${retracting ? " What was uploaded is being retracted from the session store." : " Nothing of this session was uploaded."}`;
  }
  if (!now.capturing) {
    await flash($, `${NOT_CAPTURING} ${LABEL} is still off: ${now.reason}`);
    return `${LABEL} is on for this session, but it is still not captured: ${now.reason}.`;
  }
  await flash($, `${CAPTURING} ${LABEL} is on`);
  const more = [
    said.fresh ? "It is uploaded again from its start, as a new session." : "",
    said.unfrozen ? "A pause had stopped it: all of it is uploaded now." : "",
  ].filter(Boolean);
  return [`${LABEL} is now ON.`, ...more].join(" ");
}

/** The page `seshi login` asks the person to open, once its prompt is whole. */
function pageOf(said: string): { url: string; code?: string } | undefined {
  const device =
    /^To sign in, open (\S+) and enter the code (.+)\n(?: +or open (\S+)\n)?Waiting/m.exec(said);
  if (device?.[1] && device[2]) return { url: device[3] ?? device[1], code: device[2] };
  const url = /If it does not open, visit:\n +(\S+)\n/.exec(said)?.[1];
  return url ? { url } : undefined;
}

/** Open `url` in the browser of the machine the session runs on. Where there is none (a remote
 * session, a headless one) nothing opens, and the line above the prompt links to it. */
async function openPage($: EngineInterface, url: string): Promise<void> {
  if (!/^https?:\/\//.test(url)) return;
  try {
    const { sysname } = await $.session.machine();
    await $.process.run(
      sysname === "Darwin"
        ? ["open", url]
        : sysname === "Windows_NT"
          ? ["rundll32", "url.dll,FileProtocolHandler", url]
          : // In the background: xdg-open can last as long as the browser it starts.
            ["sh", "-c", 'xdg-open "$1" >/dev/null 2>&1 &', "sh", url],
    );
  } catch {}
}

/** Sign in as the cloud setup (capture.sh) does, never as a person: the environment's proxy sends
 * its own token whatever seshi holds. Why it failed, or undefined once signed in. */
async function cloudLogin($: EngineInterface, here: Seshi): Promise<string | undefined> {
  if (!here.server) return "CLOUD_SESHI_SERVER is not set, so there is no server to sign in to";
  const ran = await seshi($, here.program, ["login", "--server", here.server, "--proxy-auth"]);
  if (ran === undefined) return "seshi login did not finish";
  if (ran.exitCode === 0) return undefined;
  const why = failure(ran).replace(/^seshi: /, "");
  return why.includes("got no credential it accepts")
    ? `${here.server} does not accept this environment's network secret (missing or wrong)`
    : `${why}. Is ${here.server} an allowed domain?`;
}

/** Run `seshi login` to its end. Why it failed, or undefined once signed in. */
async function login($: EngineInterface, program: string): Promise<string | undefined> {
  let said = "";
  let prompted = false;
  try {
    const child = $.process.spawn({ argv: [program, "login"] });
    for await (const { stream, text } of child) {
      if (stream !== "stderr") continue;
      said += text;
      const page = prompted ? undefined : pageOf(said);
      if (!page) continue;
      prompted = true;
      await update($, signInPage, () => page);
      void openPage($, page.url);
    }
    if ((await child.result).code === 0) return undefined;
  } catch {
    return "seshi login could not run";
  }
  return /^seshi: (?!warning)(.+)$/m.exec(said)?.[1] ?? "seshi login stopped";
}

async function signIn($: EngineInterface, program: string): Promise<void> {
  signingIn = true;
  try {
    await update($, signInPage, () => ({}));
    // Why the last one failed would cover this one's page and code.
    await update($, banner, () => null);
    const here = await seshiHere($, program);
    const failed = await (here.isCloud ? cloudLogin($, here) : login($, program));
    await refresh($, program);
    if (failed === undefined) {
      await flash($, `${LABEL}: signed in`);
      return;
    }
    const text = `${LABEL}: not signed in: ${failed}`;
    if (here.isCloud) await flash($, { text, href: CLOUD_SETUP }, CLOUD_FAILED_MS);
    else await flash($, text, SIGN_IN_FAILED_MS);
  } finally {
    signingIn = false;
    await update($, signInPage, () => null);
  }
}

function describe(now: Capture): string {
  const state = now.capturing ? "ON" : "OFF";
  const why = now.reason ? `: ${now.reason}` : "";
  const problems = now.problems.length > 0 ? ` (${now.problems.join(", ")})` : "";
  return `${LABEL} is ${state}${why}.${problems}`;
}

function chipLabel(now: Capture, isSigningIn: boolean): string {
  const glyph = now.capturing ? CAPTURING : NOT_CAPTURING;
  const problems = isSigningIn
    ? ["signing in…", ...now.problems.filter((p) => p !== SIGN_IN)]
    : now.problems;
  return [`${LABEL} ${glyph}`, ...problems].join(" · ");
}

function startTicking($: EngineInterface, program: string): void {
  tick?.cancel();
  tick = $.clock.every(REFRESH_MS, () => {
    void refresh($, program);
  });
}

/** A click does what the chip says needs doing: it signs in while uploads wait for that (paused
 * or not), opens the page again while a sign-in runs, and else turns capture off or on. */
async function press($: EngineInterface, program: string): Promise<void> {
  const notFound = () =>
    flash(
      $,
      `${NOT_CAPTURING} ${LABEL}: seshi was not found. Set its full path in the seshi plugin's options.`,
    );
  const now = (await read($, capture)) ?? (await refresh($, program));
  if (signingIn) {
    const url = (await read($, signInPage))?.url;
    if (url) await openPage($, url);
    return;
  }
  if (now.problems.includes(SIGN_IN)) {
    // The person may have signed in elsewhere since the chip last asked. Then the chip now says
    // so, and this click, meant as a sign-in, does not pause capture.
    const { problems } = await refresh($, program);
    if (problems.includes(NOT_FOUND)) return notFound();
    // Another click may have started one meanwhile.
    if (!problems.includes(SIGN_IN) || signingIn) return;
    // Not awaited: a sign-in lasts as long as the person takes.
    void signIn($, program);
    return;
  }
  const said = await setCapture($, program, now.capturing ? "off" : "on");
  if (said === undefined) await notFound();
}

export const register: Register = (on, options) => {
  const program =
    typeof options.command === "string" && options.command.trim() !== ""
      ? options.command.trim()
      : "seshi";

  on("session.start", async ($, e, next) => {
    const started = await next(e);
    // What a sign-in left when a reload ended it.
    if (!signingIn) await update($, signInPage, () => null);
    startTicking($, program);
    await refresh($, program);
    return started;
  });

  // /clear and /resume go on as another session, and raise no session.start for it.
  on("session.end", async ($, e, next) => {
    const ended = await next(e);
    if (e.reason === "clear" || e.reason === "resume") {
      $.clock.after(NEXT_SESSION_MS, () => {
        void refresh($, program);
      });
    }
    return ended;
  });

  on("turn.complete", async ($, e, next) => {
    const done = await next(e);
    await refresh($, program);
    return done;
  });

  // Answered here without a turn; anything else (share, unshare, a sentence) is the skill's. So
  // are these where seshi cannot be run from here: the session's shell may still find it.
  on("command.run", { command: COMMANDS }, async ($, e, next) => {
    const arg = e.args.trim().toLowerCase();
    if (arg === "on" || arg === "off") {
      const text = await setCapture($, program, arg);
      return text === undefined ? next(e) : { text };
    }
    if (arg === "" || arg === "status") {
      const now = await refresh($, program);
      return now.problems.includes(NOT_FOUND) ? next(e) : { text: describe(now) };
    }
    return next(e);
  });

  on("ui.render", { component: "SessionMode" }, async ($, e, next) => {
    const now = await read($, capture);
    const isSigningIn = (await read($, signInPage)) !== null;
    const engine = await next(e);
    if (now === null) return engine;
    const { Box, Button } = $.ui.resolve(e);
    return (
      <Box key="seshi-session-mode" flexDirection="row" gap={1}>
        <Button
          key="session-capture"
          label={chipLabel(now, isSigningIn)}
          plain
          dimColor
          onPress={() => press($, program)}
        />
        {engine}
      </Box>
    );
  });

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    const said = await read($, banner);
    const page = await read($, signInPage);
    if ((said === null && !page?.url) || e.props.hasSurvey) return next(e);
    const { Box, Link, Text } = $.ui.resolve(e);
    if (said === null && page?.url) {
      return (
        <Box key="seshi-sign-in" flexDirection="row" gap={1}>
          <Text dimColor>To sign in, open</Text>
          <Link href={page.url} {...(page.code ? {} : { label: "this page" })} />
          {page.code ? <Text>{`and enter the code ${page.code}`}</Text> : null}
        </Box>
      );
    }
    const [text, href] = typeof said === "string" ? [said] : [said?.text, said?.href];
    return (
      <Box key="seshi-banner" flexDirection="row" flexWrap="wrap" gap={1}>
        <Text dimColor>{text}</Text>
        {href ? <Link href={href} label="Cloud setup" /> : null}
      </Box>
    );
  });
};
