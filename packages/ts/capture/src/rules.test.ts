import { describe, expect, it } from "vitest";
import {
  type CaptureRules,
  DEFAULT_RULES,
  type DecideInput,
  decide,
  type ExcludeRule,
  excludedBy,
  excludePattern,
  folderExcluded,
  folderRule,
  normalizeRemote,
  type Place,
  remoteMatches,
  repoExcluded,
  toolCallsRedactedBy,
  within,
} from "./rules";

const repo = (config: Place["repo"] extends infer R ? Partial<NonNullable<R>> : never = {}) => ({
  root: "/work/app",
  name: "app",
  config: {},
  remotes: ["github.com/acme/app"],
  ...config,
});

const judge = (input: Partial<DecideInput>, platform: NodeJS.Platform = "linux") =>
  decide({ rules: DEFAULT_RULES, place: { cwd: "/work/app" }, ...input }, platform);

describe("remotes", () => {
  it("normalizes https, scp-like and ssh remotes to host/path", () => {
    expect(normalizeRemote("https://github.com/acme/app.git")).toBe("github.com/acme/app");
    expect(normalizeRemote("git@github.com:acme/app.git")).toBe("github.com/acme/app");
    expect(normalizeRemote("ssh://git@GitHub.com:22/acme/app")).toBe("github.com/acme/app");
    expect(normalizeRemote("https://user:pw@gitlab.example.com/a/b/")).toBe(
      "gitlab.example.com/a/b",
    );
    // One repository, one name, however it was cloned: owner and repo ignore case too.
    for (const remote of [
      "https://github.com/acme/App.GIT",
      "https://GitHub.com/Acme/App.git",
      "git@github.com:ACME/app.git",
      "ssh://git@github.com:22/Acme/App",
    ]) {
      expect(normalizeRemote(remote), remote).toBe("github.com/acme/app");
    }
  });

  it("matches a pattern with wildcards, or everything under one without", () => {
    expect(remoteMatches("github.com/acme/app", "github.com/acme")).toBe(true);
    expect(remoteMatches("github.com/acme/app", "github.com/acme/*")).toBe(true);
    expect(remoteMatches("github.com/acme-evil/app", "github.com/acme")).toBe(false);
    expect(remoteMatches("github.com/acme/team/app", "github.com/acme/*")).toBe(false);
    expect(remoteMatches("github.com/acme/team/app", "github.com/acme/**")).toBe(true);
    expect(remoteMatches("github.com/acme/app", "github.com/**/app")).toBe(true);
    expect(remoteMatches("github.com/acme/app", "https://github.com/acme/app.git")).toBe(true);
  });
});

describe("folders", () => {
  it("compares whole path segments", () => {
    expect(within("/a/b", "/a/b", "linux")).toBe(true);
    expect(within("/a/b/c", "/a/b/", "linux")).toBe(true);
    expect(within("/a/bc", "/a/b", "linux")).toBe(false);
    expect(within("/A/b", "/a/b", "linux")).toBe(false);
    // A rule's folder written with a trailing backslash, on any platform.
    expect(within("/a/b/c", "/a/b\\", "linux")).toBe(true);
  });

  it("is case-insensitive on Windows, either slash", () => {
    expect(within("C:\\Users\\Me\\Work\\x", "c:/users/me/work", "win32")).toBe(true);
  });

  it("picks the longest folder rule, by the real path too", () => {
    const rules: CaptureRules = {
      enabled: true,
      remotes: [],
      exclude: [],
      paths: [
        { path: "/work", capture: false },
        { path: "/link/app", real: "/work/app", capture: true },
      ],
    };
    expect(folderRule(rules, { cwd: "/work/app/src" }, "linux")?.capture).toBe(true);
    expect(folderRule(rules, { cwd: "/work/other" }, "linux")?.capture).toBe(false);
    expect(folderRule(rules, { cwd: "/elsewhere" }, "linux")).toBeUndefined();
  });
});

describe("the decision (F9.5)", () => {
  it("captures by default once installed", () => {
    expect(judge({})).toEqual({ capture: true, level: "global", reason: "capture is on" });
  });

  it("captures nothing while the CLI config cannot be read", () => {
    expect(judge({ rulesError: "bad" })).toMatchObject({ capture: false, level: "config" });
  });

  it("refuses a session whose folder is not known", () => {
    expect(judge({ place: {} })).toMatchObject({ capture: false, level: "unknown" });
    expect(judge({ place: {}, toggle: "on" })).toMatchObject({ capture: false });
  });

  it("the org rule turns capture off outside the org's repos, whatever the person says", () => {
    const rules = { ...DEFAULT_RULES, remotes: ["github.com/acme"] };
    expect(judge({ rules, place: { cwd: "/work/app", repo: repo() } }).capture).toBe(true);
    const other = { cwd: "/x", repo: repo({ remotes: ["github.com/other/x"] }) };
    expect(judge({ rules, place: other, toggle: "on" })).toMatchObject({
      capture: false,
      level: "org",
    });
    expect(judge({ rules, place: { cwd: "/tmp" } })).toMatchObject({
      capture: false,
      level: "org",
    });
  });

  it("a repo's capture = false beats a session turned on and a folder rule", () => {
    const place = { cwd: "/work/app", repo: repo({ config: { capture: false } }) };
    const rules = { ...DEFAULT_RULES, paths: [{ path: "/work", capture: true }] };
    expect(judge({ rules, place, toggle: "on" })).toMatchObject({ capture: false, level: "repo" });
  });

  it("marks a denial only where a repo's or folder's own capture = false decides", () => {
    const off = repo({ config: { capture: false } });
    const offFolder = { ...DEFAULT_RULES, paths: [{ path: "/work", capture: false }] };
    expect(judge({ place: { cwd: "/work/app", repo: off } }).denied).toEqual({
      folder: "/work/app",
    });
    expect(
      judge({ place: { cwd: "/elsewhere" }, seen: [{ cwd: "/work/app/src", repo: off }] }).denied,
    ).toEqual({ folder: "/work/app/src" });
    // A worktree its checkout's rule keeps out: the rule goes with the worktree, so it is named.
    const worktree: Place = {
      cwd: "/wt/app",
      checkoutFolders: [{ checkout: "/work/app", worktree: "/wt/app", cwd: "/work/app" }],
    };
    expect(judge({ rules: offFolder, place: worktree }).denied).toEqual({
      folder: "/wt/app",
      path: "/work",
    });
    const redacting = { ...DEFAULT_RULES, redactToolCalls: [{ entry: "/work", path: "/work" }] };
    for (const input of [
      { place: { cwd: "/work/app", repo: repo({ config: { invalid: "bad toml" } }) } },
      { rules: { ...DEFAULT_RULES, exclude: [{ entry: "/work", path: "/work" }] } },
      { rules: { ...DEFAULT_RULES, remotes: ["github.com/other"] } },
      { rules: redacting, subagent: true },
      { rules: { ...DEFAULT_RULES, enabled: false } },
      { rules: offFolder, toggle: "on" as const },
      { toggle: "off" as const },
      { paused: true },
      { rules: offFolder, moved: "/work/app" },
      // Its path alone still shows the rule.
      { rules: offFolder },
    ]) {
      expect(judge(input), JSON.stringify(input)).not.toHaveProperty("denied");
    }
  });

  it("a repo config it cannot read turns capture off there", () => {
    const place = { cwd: "/work/app", repo: repo({ config: { invalid: "bad toml" } }) };
    expect(judge({ place })).toMatchObject({ capture: false, level: "repo" });
  });

  it("a pause beats a session turned on", () => {
    expect(judge({ paused: true, toggle: "on" })).toMatchObject({ capture: false, level: "pause" });
  });

  it("a pause stops a session where it is: at what it uploaded, or nothing for a new one", () => {
    expect(judge({ paused: true, uploaded: 120 })).toMatchObject({
      capture: false,
      level: "pause",
      frozen: 120,
    });
    expect(judge({ paused: true })).toMatchObject({ capture: false, frozen: 0 });
    // A session turned off is off, pause or not: its own level says so, and nothing freezes.
    expect(judge({ paused: true, toggle: "off" })).toEqual({
      capture: false,
      level: "session",
      reason: "turned off for this session",
    });
  });

  it("a session a pause stopped stays stopped after it ends, whatever the levels below say", () => {
    expect(judge({ frozen: 80, uploaded: 80 })).toMatchObject({
      capture: false,
      level: "pause",
      frozen: 80,
    });
    const rules = { ...DEFAULT_RULES, paths: [{ path: "/work", capture: true }] };
    expect(judge({ rules, frozen: 80 })).toMatchObject({ level: "pause", frozen: 80 });
    // The shared rules still win: they say off without an offset.
    const place = { cwd: "/work/app", repo: repo({ config: { capture: false } }) };
    expect(judge({ place, frozen: 80 })).toMatchObject({ level: "repo" });
    expect(judge({ place, frozen: 80 }).frozen).toBeUndefined();
  });

  it("a session that started during a pause is off, even when first seen after it", () => {
    const pauses = [{ at: "2026-11-01T10:00:00Z", until: "2026-11-01T12:00:00Z" }];
    expect(judge({ pauses, started: "2026-11-01T11:00:00Z" })).toMatchObject({
      capture: false,
      level: "pause",
      frozen: 0,
      reason: "it started while capture was paused",
    });
    expect(judge({ pauses, started: "2026-11-01T12:00:00Z" })).toMatchObject({ capture: true });
    expect(judge({ pauses, started: "2026-11-01T09:59:59Z" })).toMatchObject({ capture: true });
    // An open-ended pause runs until resumed.
    expect(
      judge({ pauses: [{ at: "2026-11-01T10:00:00Z" }], started: "2026-11-02T00:00:00Z" }),
    ).toMatchObject({ level: "pause" });
    expect(judge({ pauses })).toMatchObject({ capture: true });
  });

  it("a session turned on after a pause began is not stopped by that pause", () => {
    const pausedAt = "2026-11-01T10:00:00Z";
    expect(
      judge({ paused: true, pausedAt, toggle: "on", toggledAt: "2026-11-01T10:30:00Z" }),
    ).toMatchObject({ capture: true, level: "session" });
    expect(
      judge({ paused: true, pausedAt, toggle: "on", toggledAt: "2026-11-01T09:30:00Z" }),
    ).toMatchObject({ capture: false, level: "pause" });
    const pauses = [{ at: pausedAt, until: "2026-11-01T12:00:00Z" }];
    expect(
      judge({
        pauses,
        started: "2026-11-01T11:00:00Z",
        toggle: "on",
        toggledAt: "2026-11-01T13:00:00Z",
      }),
    ).toMatchObject({ capture: true, level: "session" });
  });

  it("the most specific personal level decides: session, then folder, then global", () => {
    const rules: CaptureRules = {
      enabled: false,
      remotes: [],
      exclude: [],
      paths: [
        { path: "/work", capture: true },
        { path: "/work/app", capture: false },
      ],
    };
    expect(judge({ rules, toggle: "on" })).toMatchObject({ capture: true, level: "session" });
    expect(judge({ rules })).toMatchObject({ capture: false, level: "folder" });
    expect(judge({ rules, place: { cwd: "/work/lib" } })).toMatchObject({
      capture: true,
      level: "folder",
    });
    expect(judge({ rules, place: { cwd: "/home" } })).toMatchObject({
      capture: false,
      level: "global",
    });
    expect(judge({ toggle: "off" })).toMatchObject({ capture: false, level: "session" });
  });

  it("turns a session off when a shared rule excludes any folder it was seen in", () => {
    const excluded: Place = {
      cwd: "/work/secret",
      repo: repo({ root: "/work/secret", config: { capture: false } }),
    };
    const here: Place = { cwd: "/work/app", repo: repo() };
    expect(judge({ place: here, seen: [excluded], toggle: "on" })).toMatchObject({
      capture: false,
      level: "repo",
      reason: "it also ran in /work/secret, where the repo turns capture off (.seshi/config.toml)",
    });
    const rules: CaptureRules = { ...DEFAULT_RULES, remotes: ["github.com/acme"] };
    expect(judge({ rules, place: here, seen: [{ cwd: "/tmp" }] })).toMatchObject({
      capture: false,
      level: "org",
    });
    // Personal rules go by the folder it is in now.
    const paths: CaptureRules = { ...DEFAULT_RULES, paths: [{ path: "/home", capture: false }] };
    expect(judge({ rules: paths, place: here, seen: [{ cwd: "/home/x" }] })).toMatchObject({
      capture: true,
    });
  });
});

describe("the org's exclude list (capture.exclude)", () => {
  const excluded = (remote: string, entry: string) => repoExcluded(remote, excludePattern(entry));

  it("names a repository by owner/name on any host, or host/owner/name on one, ignoring case", () => {
    expect(excluded("github.com/acme/payments", "Acme/Payments")).toBe(true);
    expect(excluded("gitlab.example.com/acme/payments", "acme/payments")).toBe(true);
    expect(excluded("github.com/Acme/Payments", "acme/payments")).toBe(true);
    expect(excluded("github.com/acme/payments-ui", "acme/payments")).toBe(false);
    expect(excluded("github.com/other/acme", "acme/payments")).toBe(false);
    expect(excluded("github.com/acme/payments", "github.com/acme/payments")).toBe(true);
    expect(excluded("gitlab.com/acme/payments", "github.com/acme/payments")).toBe(false);
    // Written as a remote URL, the entry is normalized the same way.
    expect(excluded("github.com/acme/payments", "https://github.com/acme/payments.git")).toBe(true);
    expect(excluded("github.com/acme/api", "git@github.com:acme/api.git")).toBe(true);
    expect(excluded("gitlab.com/acme/api", "git@github.com:acme/api.git")).toBe(false);
  });

  it("reads a number after the host as a port, as a remote URL has it", () => {
    expect(excludePattern("git.acme.com:8443/acme/app")).toBe("git.acme.com/acme/app");
    expect(excluded("git.acme.com/acme/app", "git.acme.com:8443/acme/app")).toBe(true);
    expect(excludePattern("git@github.com:acme/app")).toBe("github.com/acme/app");
  });

  it("takes wildcards: * within one segment, ** across any number, none included", () => {
    expect(excluded("github.com/acme/anything", "acme/*")).toBe(true);
    expect(excluded("github.com/other/anything", "acme/*")).toBe(false);
    expect(excluded("github.com/acme/pay-api", "github.com/acme/pay-*")).toBe(true);
    expect(excluded("gitlab.com/acme/pay-api", "github.com/acme/pay-*")).toBe(false);
    expect(excluded("github.com/clients-x/api", "github.com/clients-**")).toBe(true);
    expect(excluded("gitlab.com/acme/team/api", "acme/*")).toBe(false);
    expect(excluded("gitlab.com/acme/team/api", "acme/**")).toBe(true);
    expect(excluded("github.com/payments", "github.com/**/payments")).toBe(true);
    expect(excluded("github.com/acme/x/payments", "github.com/**/payments")).toBe(true);
    expect(excluded("github.com/acme/payments", "**/payments")).toBe(true);
  });

  it("covers everything under a whole remote with no wildcard, as capture.remotes does", () => {
    expect(excluded("github.com/acme/app", "github.com/acme")).toBe(true);
    expect(excluded("github.com/acme-evil/app", "github.com/acme")).toBe(false);
  });

  it("matches a bare name only as the repo's own name, never an owner or a group", () => {
    expect(excluded("github.com/acme/payments", "payments")).toBe(true);
    expect(excluded("github.com/payments/website", "payments")).toBe(false);
    expect(excluded("gitlab.com/x/payments/docs", "payments")).toBe(false);
    expect(excluded("github.com/acme/app", "acme")).toBe(false);
  });

  it("names a folder and everything under it, whole segments only", () => {
    expect(folderExcluded("/home/me/a", "/home/me/a", "linux")).toBe(true);
    expect(folderExcluded("/home/me/a/x/y", "/home/me/a/", "linux")).toBe(true);
    expect(folderExcluded("/home/me/ab", "/home/me/a", "linux")).toBe(false);
    expect(folderExcluded("/work/a/secret/src", "/work/*/secret", "linux")).toBe(true);
    expect(folderExcluded("/work/a/b/secret", "/work/*/secret", "linux")).toBe(false);
    expect(folderExcluded("/work/a/b/secret", "/work/**/secret", "linux")).toBe(true);
    expect(folderExcluded("/work/secret", "/work/**/secret", "linux")).toBe(true);
    expect(folderExcluded("/home/me/clients", "/home/me/clients/**", "linux")).toBe(true);
    expect(folderExcluded("/home/me/clients-old", "/home/me/clients/**", "linux")).toBe(false);
    expect(folderExcluded("/work/a/secretive", "/work/*/secret", "linux")).toBe(false);
    expect(folderExcluded("C:\\Work\\A\\Secret\\x", "c:/work/*/secret", "win32")).toBe(true);
    expect(folderExcluded("\\\\fs01\\Projects\\x", "\\\\FS01\\projects", "win32")).toBe(true);
  });

  const folder = (path: string, real?: string): ExcludeRule => ({
    entry: path,
    path,
    ...(real ? { real } : {}),
  });
  const repoEntry = (entry: string): ExcludeRule => ({ entry, repo: excludePattern(entry) });

  it("finds the entry a place is in, by its folder, real folder or any remote", () => {
    const rules: CaptureRules = {
      ...DEFAULT_RULES,
      exclude: [
        repoEntry("acme/payments"),
        folder("/home/me/clients", "/data/clients"),
        folder("/tmp/*/secret", "/private/tmp/*/secret"),
      ],
    };
    const at = (place: Place) => excludedBy(rules, place, "linux")?.entry;
    expect(at({ cwd: "/work/app", repo: repo() })).toBeUndefined();
    expect(
      at({
        cwd: "/w",
        repo: repo({ remotes: ["github.com/me/fork", "github.com/acme/payments"] }),
      }),
    ).toBe("acme/payments");
    expect(at({ cwd: "/home/me/clients/x" })).toBe("/home/me/clients");
    expect(at({ cwd: "/link/x", real: "/data/clients/x" })).toBe("/home/me/clients");
    expect(at({ cwd: "/home/me/clients-old" })).toBeUndefined();
    // A glob's real folder: a session the agent reports by its real path.
    expect(at({ cwd: "/private/tmp/a/secret/src" })).toBe("/tmp/*/secret");
  });

  it("finds a worktree outside its checkout by the folder of the checkout it mirrors", () => {
    const rules: CaptureRules = {
      ...DEFAULT_RULES,
      exclude: [folder("/home/me/payroll", "/home/me/payroll"), folder("/home/me/web/secret")],
      redactToolCalls: [folder("/home/me/labs")],
    };
    // The GitHub Copilot app's own worktrees of a checkout.
    const wt = (checkout: string, path?: string): Place => {
      const root = `/home/me/.copilot/repos/copilot-worktrees/${checkout.split("/").pop()}/b1`;
      return {
        cwd: path ? `${root}/${path}` : root,
        checkoutFolders: [
          { checkout, worktree: root, cwd: path ? `${checkout}/${path}` : checkout },
        ],
        repo: repo({ root, ...(path ? { path } : {}) }),
      };
    };
    expect(excludedBy(rules, wt("/home/me/payroll"), "linux")?.entry).toBe("/home/me/payroll");
    expect(excludedBy(rules, wt("/home/me/payroll", "api/src"), "linux")?.entry).toBe(
      "/home/me/payroll",
    );
    expect(excludedBy(rules, wt("/home/me/web", "secret/x"), "linux")?.entry).toBe(
      "/home/me/web/secret",
    );
    expect(excludedBy(rules, wt("/home/me/web", "public"), "linux")).toBeUndefined();
    // Windows: the checkout's folder and the worktree's subfolder use different separators.
    const win: Place = {
      cwd: "C:\\Users\\me\\.copilot\\repos\\copilot-worktrees\\payroll\\b1\\api",
      checkoutFolders: [
        {
          checkout: "C:\\Users\\me\\payroll",
          worktree: "C:\\Users\\me\\.copilot\\repos\\copilot-worktrees\\payroll\\b1",
          cwd: "C:\\Users\\me\\payroll\\api",
        },
      ],
      repo: repo({ path: "api" }),
    };
    const winRules: CaptureRules = {
      ...DEFAULT_RULES,
      exclude: [folder("C:\\Users\\me\\payroll")],
    };
    expect(excludedBy(winRules, win, "win32")?.entry).toBe("C:\\Users\\me\\payroll");
    expect(toolCallsRedactedBy(rules, wt("/home/me/labs"), "linux")?.entry).toBe("/home/me/labs");
    // A folder rule that turns capture off follows it; one that turns capture on doesn't, and
    // a nested opt-in of the checkout stands.
    const optout: CaptureRules = {
      ...DEFAULT_RULES,
      paths: [{ path: "/home/me/payroll", capture: false }],
    };
    expect(folderRule(optout, wt("/home/me/payroll", "api"), "linux")?.path).toBe(
      "/home/me/payroll",
    );
    expect(decide({ rules: optout, place: wt("/home/me/payroll") }, "linux")).toMatchObject({
      capture: false,
      level: "folder",
    });
    const optin: CaptureRules = {
      ...DEFAULT_RULES,
      enabled: false,
      paths: [{ path: "/home/me/payroll", capture: true }],
    };
    expect(folderRule(optin, wt("/home/me/payroll"), "linux")).toBeUndefined();
    const nested: CaptureRules = {
      ...DEFAULT_RULES,
      paths: [
        { path: "/home/me/work", capture: false },
        { path: "/home/me/work/app", capture: true },
      ],
    };
    expect(folderRule(nested, wt("/home/me/work/app"), "linux")).toBeUndefined();
    expect(folderRule(nested, wt("/home/me/work/api"), "linux")?.path).toBe("/home/me/work");
    // The person's own opt-in for the worktree, or a folder in it, stands against the checkout's
    // opt-out; a wider one doesn't.
    const b1 = "/home/me/.copilot/repos/copilot-worktrees/payroll/b1";
    const optedIn = (path: string): CaptureRules => ({
      ...DEFAULT_RULES,
      paths: [
        { path: "/home/me/payroll", capture: false },
        { path, capture: true },
      ],
    });
    expect(folderRule(optedIn(b1), wt("/home/me/payroll", "api"), "linux")?.path).toBe(b1);
    expect(folderRule(optedIn(`${b1}/api`), wt("/home/me/payroll", "api"), "linux")?.path).toBe(
      `${b1}/api`,
    );
    expect(folderRule(optedIn("/home/me"), wt("/home/me/payroll", "api"), "linux")?.path).toBe(
      "/home/me/payroll",
    );
    // Depth decides between the worktree's rule and its checkout's: a folder the checkout turns
    // off below the one the worktree turns on stays off, as it does in the checkout.
    const deeper: CaptureRules = {
      ...DEFAULT_RULES,
      paths: [
        { path: "/home/me/payroll", capture: true },
        { path: "/home/me/payroll/secrets", capture: false },
        { path: b1, capture: true },
      ],
    };
    expect(folderRule(deeper, wt("/home/me/payroll", "secrets/x"), "linux")?.path).toBe(
      "/home/me/payroll/secrets",
    );
    expect(folderRule(deeper, wt("/home/me/payroll", "api"), "linux")?.path).toBe(b1);
    const sameDepth: CaptureRules = {
      ...deeper,
      paths: [...deeper.paths, { path: `${b1}/secrets`, capture: true }],
    };
    expect(folderRule(sameDepth, wt("/home/me/payroll", "secrets"), "linux")?.path).toBe(
      `${b1}/secrets`,
    );
    // A checkout rule above the checkout is shallower than any rule in the worktree.
    const above: CaptureRules = {
      ...DEFAULT_RULES,
      paths: [
        { path: "/home/me", capture: false },
        { path: b1, capture: true },
      ],
    };
    expect(folderRule(above, wt("/home/me/payroll", "api"), "linux")?.path).toBe(b1);
    // A folder reached through a link in the worktree: the longest rule by either of its names
    // in the checkout, as there.
    const linkedRoot = "/home/me/.copilot/repos/copilot-worktrees/work/b1";
    const linked: Place = {
      cwd: `${linkedRoot}/link`,
      real: `${linkedRoot}/app`,
      checkoutFolders: [
        { checkout: "/home/me/work", worktree: linkedRoot, cwd: "/home/me/work/link" },
        { checkout: "/home/me/work", worktree: linkedRoot, cwd: "/home/me/work/app" },
      ],
    };
    expect(folderRule(nested, linked, "linux")).toBeUndefined();
    // In a worktree nested in another's: either checkout's rule keeps it out.
    const outer = "/home/me/.copilot/repos/copilot-worktrees/app/b1";
    const both: Place = {
      cwd: `${outer}/libs/lib`,
      checkoutFolders: [
        { checkout: "/home/me/lib", worktree: `${outer}/libs/lib`, cwd: "/home/me/lib" },
        { checkout: "/home/me/payroll", worktree: outer, cwd: "/home/me/payroll/libs/lib" },
      ],
    };
    expect(excludedBy(rules, both, "linux")?.entry).toBe("/home/me/payroll");
    expect(folderRule(optout, both, "linux")?.path).toBe("/home/me/payroll");
    // Two worktrees of one checkout, one nested in the other: each is judged on its own, so the
    // inner one's opt-in there does not cancel the outer one's opt-out.
    const twice: Place = {
      cwd: `${outer}/sub/inner/api`,
      checkoutFolders: [
        { checkout: "/home/me/work", worktree: `${outer}/sub/inner`, cwd: "/home/me/work/app/api" },
        { checkout: "/home/me/work", worktree: outer, cwd: "/home/me/work/sub/inner/api" },
      ],
    };
    expect(folderRule(nested, twice, "linux")?.path).toBe("/home/me/work");
  });

  it("holds a session whose folder no longer reads as the repo seshi first saw it in", () => {
    // A worktree of ~/payroll, removed since: now a folder in no repo.
    const wt = "/home/me/.copilot/repos/copilot-worktrees/payroll/b1";
    const input: DecideInput = {
      rules: DEFAULT_RULES,
      place: { cwd: wt },
      moved: wt,
      toggle: "on",
    };
    const moved = decide(input);
    expect(moved).toEqual({
      capture: false,
      level: "unknown",
      reason: `${wt} is gone or no longer in the repo seshi first saw it in, so this session's uploads are held: restore that folder to resume them, or seshi capture resend --session <id> --release sends the rest, judged by the rules where it is now`,
      held: wt,
    });
    // Named when known.
    expect(decide({ ...input, session: { agent: "copilot", session_id: "s1" } }).reason).toContain(
      "seshi capture resend --session s1 --agent copilot --release sends the rest",
    );
    // An exclusion that matches as it is now still decides, for good.
    const out: CaptureRules = { ...DEFAULT_RULES, exclude: [folder("/home/me/.copilot")] };
    expect(decide({ rules: out, place: { cwd: wt }, moved: wt }).excluded).toBeDefined();
    // One excluded earlier names that, and the folder that must come back before a resend can
    // check it again; not --release, which keeps an exclusion.
    const earlier = "the org excludes acme/payroll (capture.exclude)";
    expect(
      decide({ rules: DEFAULT_RULES, place: { cwd: wt }, moved: wt, priorExclusion: earlier }),
    ).toEqual({
      capture: false,
      level: "session",
      reason: `excluded earlier: ${earlier}; once ${wt} is back in the repo seshi first saw it in, seshi capture resend --session checks it again`,
    });
    expect(
      decide({ rules: DEFAULT_RULES, place: { cwd: wt }, priorExclusion: earlier }).reason,
    ).toBe(`excluded earlier: ${earlier}; seshi capture resend --session checks it again`);
    // One its repo or folder rules kept out there names that, not --release, which keeps it held.
    const keptOut = [{ folder: wt, key: "as recorded", path: "/home/me" }];
    const paths = [{ path: "/home/me", capture: false }];
    expect(
      decide({ rules: { ...DEFAULT_RULES, paths }, place: { cwd: wt }, moved: wt, keptOut }),
    ).toEqual({
      capture: false,
      level: "unknown",
      reason: `${wt} is gone or no longer in the repo seshi first saw it in, where a repo or folder rule (capture = false) kept this session out, so it stays held: restore that folder to judge it there again`,
      held: wt,
      keptHeld: "denied",
    });
    // Kept out above it, it says so.
    expect(
      decide({ ...input, keptOut: [{ folder: wt, key: "as recorded", above: true }] }),
    ).toMatchObject({
      reason: `${wt} is gone or no longer in the repo seshi first saw it in, and a session above this one stays held there, so this one does too: restore that folder to resume them`,
      keptHeld: "above",
    });
    // That rule lifted, it is held as any other.
    expect(decide({ rules: DEFAULT_RULES, place: { cwd: wt }, moved: wt, keptOut })).toEqual(moved);
    // Not held, the rules where it is now decide.
    expect(decide({ rules: DEFAULT_RULES, place: { cwd: wt }, keptOut })).toMatchObject({
      capture: true,
    });
  });

  const exclude: CaptureRules = {
    ...DEFAULT_RULES,
    paths: [{ path: "/work", capture: true }],
    exclude: [repoEntry("acme/payments"), folder("/home/me/clients")],
  };
  const payments: Place = {
    cwd: "/work/payments",
    repo: repo({ root: "/work/payments", remotes: ["github.com/acme/payments"] }),
  };

  it("turns capture off whatever the person says, naming the entry", () => {
    expect(judge({ rules: exclude, place: payments, toggle: "on" })).toEqual({
      capture: false,
      level: "org",
      reason: "the org excludes acme/payments (capture.exclude)",
      excluded: { entry: "acme/payments", from: "config" },
    });
    expect(judge({ rules: exclude, place: { cwd: "/home/me/clients/x" } })).toMatchObject({
      capture: false,
      level: "org",
      reason: "the org excludes /home/me/clients (capture.exclude)",
    });
    expect(judge({ rules: exclude, place: { cwd: "/work/app", repo: repo() } })).toMatchObject({
      capture: true,
      level: "folder",
    });
  });

  it("holds for every folder the session was seen in", () => {
    const here: Place = { cwd: "/work/app", repo: repo() };
    expect(judge({ rules: exclude, place: here, seen: [payments], toggle: "on" })).toEqual({
      capture: false,
      level: "org",
      reason:
        "it also ran in /work/payments, where the org excludes acme/payments (capture.exclude)",
      excluded: { entry: "acme/payments", from: "config" },
    });
  });

  it("names an entry of the server's list as the server's", () => {
    const both: CaptureRules = {
      ...exclude,
      exclude: [{ ...repoEntry("github.com/acme/*"), from: "server" }, ...exclude.exclude],
    };
    expect(judge({ rules: both, place: payments, toggle: "on" })).toEqual({
      capture: false,
      level: "org",
      reason: "the org excludes github.com/acme/* (the server's [capture] exclude)",
      excluded: { entry: "github.com/acme/*", from: "server" },
    });
  });

  it("comes before the org's remotes rule, so status names the entry", () => {
    const both = { ...exclude, remotes: ["github.com/acme"] };
    expect(judge({ rules: both, place: { cwd: "/home/me/clients" } }).reason).toBe(
      "the org excludes /home/me/clients (capture.exclude)",
    );
  });
});

describe("the org's tool-call redaction list (capture.redact_tool_calls)", () => {
  const research: Place = {
    cwd: "/work/research",
    repo: repo({ root: "/work/research", remotes: ["gitlab.example.com/Acme/Research"] }),
  };
  const rules: CaptureRules = {
    ...DEFAULT_RULES,
    redactToolCalls: [
      { entry: "acme/research", repo: excludePattern("acme/research") },
      { entry: "/home/me/labs", path: "/home/me/labs" },
    ],
  };

  it("names the entry a repository or a folder is in, matched as capture.exclude matches", () => {
    expect(toolCallsRedactedBy(rules, research, "linux")?.entry).toBe("acme/research");
    expect(toolCallsRedactedBy(rules, { cwd: "/home/me/labs/x" }, "linux")?.entry).toBe(
      "/home/me/labs",
    );
    expect(toolCallsRedactedBy(rules, { cwd: "/work/app", repo: repo() }, "linux")).toBeUndefined();
    expect(toolCallsRedactedBy(DEFAULT_RULES, research, "linux")).toBeUndefined();
  });

  it("captures the session, saying its tool calls are redacted and why", () => {
    expect(judge({ rules, place: research })).toEqual({
      capture: true,
      level: "global",
      reason: "capture is on",
      redact_tool_calls: "the org redacts tool calls in acme/research (capture.redact_tool_calls)",
      redacted: { entry: "acme/research", from: "config" },
    });
    // Turned on by the person, it is still redacted: the list is the org's.
    expect(judge({ rules, place: { cwd: "/home/me/labs" }, toggle: "on" })).toMatchObject({
      capture: true,
      level: "session",
      redact_tool_calls: "the org redacts tool calls in /home/me/labs (capture.redact_tool_calls)",
    });
    expect(judge({ rules, place: { cwd: "/work/app", repo: repo() } })).not.toHaveProperty(
      "redact_tool_calls",
    );
  });

  it("holds for every folder the session was seen in", () => {
    expect(
      judge({ rules, place: { cwd: "/work/app", repo: repo() }, seen: [research] }),
    ).toMatchObject({
      capture: true,
      redact_tool_calls:
        "it also ran in /work/research, where the org redacts tool calls in acme/research (capture.redact_tool_calls)",
    });
  });

  it("loses to exclusion: a place on both lists is not captured at all", () => {
    const both: CaptureRules = { ...rules, exclude: [{ entry: "~/labs", path: "/home/me/labs" }] };
    expect(judge({ rules: both, place: { cwd: "/home/me/labs" } })).toEqual({
      capture: false,
      level: "org",
      reason: "the org excludes ~/labs (capture.exclude)",
      excluded: { entry: "~/labs", from: "config" },
    });
  });

  it("sends nothing of a subagent there: its session is its parent's tool call", () => {
    expect(judge({ rules, place: research, subagent: true })).toEqual({
      capture: false,
      level: "org",
      reason:
        "a subagent's session is its parent's tool call, and the org redacts tool calls in acme/research (capture.redact_tool_calls)",
    });
    expect(judge({ rules, place: { cwd: "/work/app", repo: repo() }, subagent: true })).toEqual(
      judge({ rules, place: { cwd: "/work/app", repo: repo() } }),
    );
  });

  it("applies to what a paused session still sends, and not to one turned off", () => {
    const paused = judge({ rules, place: research, paused: true, pausedAt: "x", uploaded: 10 });
    expect(paused).toMatchObject({ capture: false, level: "pause", frozen: 10 });
    expect(paused.redact_tool_calls).toContain("acme/research");
    expect(judge({ rules, place: research, toggle: "off" })).not.toHaveProperty(
      "redact_tool_calls",
    );
  });
});

describe("the order of the levels: each beats the one below it", () => {
  const orgOnly: CaptureRules = { ...DEFAULT_RULES, remotes: ["github.com/acme"] };
  const offRepo: Place = {
    cwd: "/work/secret",
    repo: repo({ root: "/work/secret", config: { capture: false } }),
  };
  const pauses = [{ at: "2026-11-01T10:00:00Z", until: "2026-11-01T12:00:00Z" }];

  it("an unreadable CLI config beats an unknown folder", () => {
    expect(judge({ rulesError: "bad", place: {} })).toMatchObject({ level: "config" });
  });

  it("an unknown folder beats the shared rules", () => {
    expect(judge({ rules: orgOnly, place: {} })).toMatchObject({ level: "unknown" });
  });

  it("the shared rules where it runs beat those of a folder it was seen in", () => {
    expect(judge({ rules: orgOnly, place: offRepo, seen: [{ cwd: "/tmp" }] })).toEqual({
      capture: false,
      level: "repo",
      reason: "the repo turns capture off (.seshi/config.toml)",
      denied: { folder: "/work/secret" },
    });
  });

  it("the shared rules of a folder it was seen in beat a session turned off", () => {
    expect(judge({ place: { cwd: "/work/app" }, seen: [offRepo], toggle: "off" })).toMatchObject({
      level: "repo",
    });
  });

  it("a session turned off beats a pause that stopped it", () => {
    expect(judge({ toggle: "off", frozen: 80 })).toEqual({
      capture: false,
      level: "session",
      reason: "turned off for this session",
    });
  });

  it("a pause that stopped it beats the pause in force: it stays at its first offset", () => {
    expect(judge({ frozen: 80, paused: true, uploaded: 120 })).toEqual({
      capture: false,
      level: "pause",
      reason: "stopped by a pause; seshi capture on --session turns it back on",
      frozen: 80,
    });
  });

  it("the pause in force beats a pause it started in", () => {
    expect(judge({ paused: true, pauses, started: "2026-11-01T11:00:00Z", uploaded: 40 })).toEqual({
      capture: false,
      level: "pause",
      reason: "capture is paused: the session stops where it is",
      frozen: 40,
    });
  });

  it("a pause it started in beats a session turned on before that pause", () => {
    expect(
      judge({
        pauses,
        started: "2026-11-01T11:00:00Z",
        toggle: "on",
        toggledAt: "2026-11-01T09:00:00Z",
      }),
    ).toMatchObject({ capture: false, level: "pause" });
  });

  it("a session turned on beats a folder rule, and a folder rule beats the global one", () => {
    const rules: CaptureRules = {
      enabled: false,
      remotes: [],
      exclude: [],
      paths: [{ path: "/work", capture: false }],
    };
    expect(judge({ rules, toggle: "on" })).toMatchObject({ capture: true, level: "session" });
    expect(judge({ rules: { ...rules, paths: [{ path: "/work", capture: true }] } })).toMatchObject(
      { capture: true, level: "folder" },
    );
  });
});
