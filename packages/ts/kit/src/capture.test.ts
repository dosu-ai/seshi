import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { apiUrlOverride } from "./connector";
import {
  applyFileChanges,
  type CaptureAgent,
  capturesOf,
  commandLine,
  commandWords,
  expandTilde,
  hookHandler,
  isSeshiHook,
  isSeshiStatusline,
  legacyHookPrograms,
  onPath,
  payloadObject,
  readJsonConfig,
  stringField,
  usesStatusLineChain,
  writeFileAtomic,
} from "./index";

const agent = (name: string): CaptureAgent => ({
  name,
  format: name,
  encoding: "jsonl",
  chunkable: true,
  hooks: [{ event: "Stop", parse: () => ({ captures: [] }) }],
  sweep: [],
  identify: () => null,
});

describe("the capture contract", () => {
  it("lists each agent once", () => {
    const a = agent("a");
    expect(capturesOf([{ name: "x", capture: a }, { name: "y" }])).toEqual([a]);
    expect(() =>
      capturesOf([
        { name: "x", capture: a },
        { name: "y", capture: agent("a") },
      ]),
    ).toThrow("capture agent 'a' is provided by both 'x' and 'y'");
  });

  it("finds a handler by its exact event name", () => {
    expect(hookHandler(agent("a"), "Stop")?.event).toBe("Stop");
    expect(hookHandler(agent("a"), "stop")).toBeUndefined();
  });

  it("reads payload fields", () => {
    expect(() => payloadObject(null, "a")).toThrow("not a JSON object");
    expect(stringField({ a: "x", b: "", c: 1 }, "a")).toBe("x");
    expect(stringField({ a: "x", b: "", c: 1 }, "b")).toBeUndefined();
    expect(stringField({ a: "x", b: "", c: 1 }, "c")).toBeUndefined();
  });

  it("expands ~", () => {
    expect(expandTilde("~", "/h")).toBe("/h");
    expect(expandTilde("~/x", "/h")).toBe(join("/h", "x"));
    expect(expandTilde("~\\x", "/h")).toBe(join("/h", "x"));
    expect(expandTilde("~x", "/h")).toBe("~x");
  });
});

describe("hook commands", () => {
  it("quotes only words that need it", () => {
    expect(commandLine(["seshi", "hook", "claude-code", "Stop"])).toBe(
      "seshi hook claude-code Stop",
    );
    expect(commandLine(["C:\\Program Files\\seshi\\seshi.exe", "hook"])).toBe(
      '"C:/Program Files/seshi/seshi.exe" hook',
    );
    expect(commandLine(["C:\\Users\\dev\\AppData\\Local\\Programs\\seshi\\seshi.exe"])).toBe(
      "C:/Users/dev/AppData/Local/Programs/seshi/seshi.exe",
    );
  });

  it("splits a command line into words, as a shell does", () => {
    expect(commandWords('"/Applications/Se shi/seshi" --x')).toEqual([
      "/Applications/Se shi/seshi",
      "--x",
    ]);
    expect(commandWords("env 'A B'=1 \"/h\"/x.json")).toEqual(["env", "A B=1", "/h/x.json"]);
  });

  it.skipIf(!existsSync("/bin/sh"))(
    "gives sh (Git Bash on Windows) back the same words, Windows paths included",
    () => {
      const cases = [
        ["C:\\Users\\dev\\AppData\\Local\\Programs\\seshi\\seshi.exe", "hook", "claude-code"],
        ["C:\\Program Files\\seshi\\seshi.exe", "statusline"],
        ["\\\\server\\share\\seshi.exe", "hook"],
        ["/opt/se shi/seshi", 'say "hi"', "back\\slash", "trailing\\", 'mid\\"quote'],
      ];
      for (const words of cases) {
        const line = commandLine(words);
        const run = Bun.spawnSync(["/bin/sh", "-c", `printf '%s\\n' ${line}`]);
        const got = run.stdout.toString().split("\n").slice(0, -1);
        // Windows paths come back with forward slashes, which Windows takes as the same path.
        const want = words.map((w) =>
          /^(?:[A-Za-z]:\\|\\\\)/.test(w) ? w.replace(/\\/g, "/") : w,
        );
        expect(got, line).toEqual(want);
      }
    },
  );

  it("tells seshi's own entries from everyone else's", () => {
    expect(isSeshiHook("seshi hook claude-code Stop", "claude-code")).toBe(true);
    expect(isSeshiHook("/opt/bin/seshi hook claude-code Stop", "claude-code")).toBe(true);
    expect(isSeshiHook('"C:\\seshi\\seshi.exe" hook cursor stop', "cursor")).toBe(true);
    expect(isSeshiHook("seshi hook codex notify", "claude-code")).toBe(false);
    expect(isSeshiHook("say seshi", "claude-code")).toBe(false);
    expect(isSeshiHook("npx --yes seshi hook claude-code Stop", "claude-code")).toBe(true);
    expect(isSeshiHook("env A=1 B=2 /opt/seshi hook claude-code Stop", "claude-code")).toBe(false);
    expect(isSeshiHook("npx -y audit seshi hook claude-code Stop", "claude-code")).toBe(false);
    expect(isSeshiHook("env A=1 audit seshi hook claude-code Stop", "claude-code")).toBe(false);
    expect(isSeshiHook(undefined, "claude-code")).toBe(false);
    // The form install writes, with a wrapper this install knows.
    expect(isSeshiHook("my-wrap hook claude-code Stop", "claude-code", ["my-wrap"])).toBe(true);
    expect(isSeshiHook("/opt/tools/run --quiet hook claude-code Stop", "claude-code")).toBe(false);
    expect(isSeshiHook("my-wrap hook cursor stop", "claude-code")).toBe(false);
    expect(isSeshiHook("my-wrap hook claude-code", "claude-code")).toBe(false);
    expect(isSeshiHook("my-tool --hook claude-code Stop", "claude-code")).toBe(false);
    expect(isSeshiHook("hook claude-code Stop", "claude-code")).toBe(false);
    // A hand edit may space or quote it differently.
    expect(isSeshiHook("seshi  hook  claude-code  Stop", "claude-code")).toBe(true);
    expect(isSeshiHook("'/opt/wrap' hook claude-code Stop", "claude-code", ["/opt/wrap"])).toBe(
      true,
    );
    expect(isSeshiStatusline("seshi  statusline")).toBe(true);
    expect(isSeshiStatusline("'my-wrap' statusline", "my-wrap")).toBe(true);
    expect(isSeshiStatusline("/opt/seshi statusline")).toBe(true);
    expect(isSeshiStatusline("my-line")).toBe(false);
    expect(isSeshiStatusline("my-wrap statusline --chain f")).toBe(false);
    expect(isSeshiStatusline("my-wrap statusline --chain f", "my-wrap")).toBe(true);
    expect(isSeshiStatusline("my-wrap statusline", "my-wrap")).toBe(true);
    expect(isSeshiStatusline("my-wrapper statusline", "my-wrap")).toBe(false);
    // The file a status line chains, however its path is quoted.
    const target = { label: "X", chain: "/h/.x/seshi-statusline.json", args: ["--agent", "x"] };
    for (const line of [
      "seshi statusline --agent x --chain /h/.x/seshi-statusline.json",
      'seshi statusline --agent x --chain "/h/.x/seshi-statusline.json"',
      "seshi statusline --chain '/h/.x/seshi-statusline.json' --agent x",
      'seshi statusline --agent x --chain "/h"/.x/seshi-statusline.json',
    ]) {
      expect(usesStatusLineChain(line, target), line).toBe(true);
    }
    for (const line of [
      "seshi statusline --agent x",
      "seshi statusline --chain /h/.x/other.json",
      "seshi statusline --chain",
      "other --chain /h/.x/seshi-statusline.json",
      undefined,
    ]) {
      expect(usesStatusLineChain(line, target), line).toBe(false);
    }
    const windows = { ...target, chain: "C:\\Users\\a b\\.x\\seshi-statusline.json" };
    expect(
      usesStatusLineChain(`seshi statusline --chain ${commandLine([windows.chain])}`, windows),
    ).toBe(true);
  });

  it("finds a program in seshi's hook form however it is spaced", () => {
    const hooks = () => ["my-wrap  hook  claude-code  Stop \t"];
    expect(legacyHookPrograms("claude-code", ["Stop"], hooks, () => true, [])).toMatchObject({
      programs: ["my-wrap"],
    });
  });
});

describe("config files", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "seshi-kit-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("reads a missing or empty JSON file as {}, and refuses one that is not an object", () => {
    expect(readJsonConfig(join(dir, "none.json"))).toEqual({});
    writeFileSync(join(dir, "empty.json"), "\n");
    expect(readJsonConfig(join(dir, "empty.json"))).toEqual({});
    writeFileSync(join(dir, "list.json"), "[]");
    expect(() => readJsonConfig(join(dir, "list.json"))).toThrow(/JSON object/);
  });

  it("writes whole files and keeps an existing file's mode", () => {
    const file = join(dir, "sub", "c.json");
    writeFileAtomic(file, "a", 0o600);
    writeFileAtomic(file, "b");
    expect(readFileSync(file, "utf8")).toBe("b");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("leaves no temporary file behind when the file cannot be replaced", () => {
    // A folder in the file's place: the rename fails, as it does onto a file that is immutable.
    const file = join(dir, "c.json");
    mkdirSync(join(file, "inside"), { recursive: true });
    expect(() => writeFileAtomic(file, "a")).toThrow();
    expect(readdirSync(dir)).toEqual(["c.json"]);
  });

  it("removes nothing when a write fails", () => {
    const kept = join(dir, "saved.json");
    writeFileSync(kept, "{}");
    const blocked = join(dir, "c.json");
    mkdirSync(join(blocked, "inside"), { recursive: true });
    // The removal is listed first: writes still go before it.
    expect(() => applyFileChanges([{ path: kept }, { path: blocked, text: "{}" }])).toThrow();
    expect(existsSync(kept)).toBe(true);
  });
});

describe("onPath", () => {
  it("finds a program on the host's PATH", () => {
    const dir = mkdtempSync(join(tmpdir(), "seshi-onpath-"));
    try {
      // This machine's own conventions: Windows finds claude.exe through PATHEXT and splits
      // PATH on ";" (its folders hold a ":").
      const windows = process.platform === "win32";
      writeFileSync(join(dir, windows ? "claude.EXE" : "claude"), "", { mode: 0o755 });
      const host = {
        env: { PATH: [join(dir, "nowhere"), dir].join(delimiter), PATHEXT: ".EXE;.CMD" },
        home: dir,
        platform: process.platform,
      };
      expect(onPath(host, "claude")).toBe(true);
      expect(onPath(host, "cursor-agent")).toBe(false);
      expect(onPath({ ...host, env: {} }, "claude")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("skips a file that is not executable", () => {
    const dir = mkdtempSync(join(tmpdir(), "seshi-onpath-"));
    try {
      writeFileSync(join(dir, "claude"), "", { mode: 0o644 });
      expect(onPath({ env: { PATH: dir }, home: dir, platform: process.platform }, "claude")).toBe(
        false,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("apiUrlOverride", () => {
  it("takes an https API URL, or http to localhost only", () => {
    expect(apiUrlOverride(undefined, "x", "the key")).toBeUndefined();
    expect(apiUrlOverride("https://api.example.com", "x", "the key")).toBe(
      "https://api.example.com",
    );
    expect(apiUrlOverride("http://127.0.0.1:8080", "x", "the key")).toBe("http://127.0.0.1:8080");
    expect(() => apiUrlOverride("http://example.com", "x", "the key")).toThrow("must be https");
    expect(() => apiUrlOverride("ftp://example.com", "x", "the key")).toThrow("must be https");
    expect(() => apiUrlOverride("not a url", "x", "the key")).toThrow("is not a URL");
  });
});
