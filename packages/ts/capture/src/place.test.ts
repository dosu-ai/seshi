import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GIT_CONFIG_MAX_BYTES, REPO_FILE_MAX_BYTES, readUntrustedRepoFile } from "./files";
import {
  deniedWhere,
  type FileStamp,
  findRepo,
  gitFolderId,
  gitRemotes,
  headBranch,
  headCommit,
  headCommitAt,
  inFolder,
  parseRepoConfig,
  pathInRepo,
  placeKeys,
  placeOf,
  placesFor,
  releaseHolds,
  repoName,
  repoRemote,
  skipsUserConfig,
  userGitConfigs,
} from "./place";
import { DEFAULT_RULES, decide, normalizeRemote, type RepoConfig } from "./rules";
import { type CaptureState, placeKey, type SessionState, STATE_SCHEMA } from "./state";

let dir: string;
const globalConfig = process.env.GIT_CONFIG_GLOBAL;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "seshi-place-")));
  // placeOf reads the user's git config for insteadOf: not the real one of whoever runs this.
  process.env.GIT_CONFIG_GLOBAL = join(dir, "no-gitconfig");
});
afterEach(() => {
  if (globalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = globalConfig;
  rmSync(dir, { recursive: true, force: true });
});

function write(path: string, text: string): void {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
}

const GIT_CONFIG = `[core]
\tbare = false
[remote "origin"]
\turl = git@github.com:acme/app.git
\tfetch = +refs/heads/*:refs/remotes/origin/*
[remote "fork"]
\turl = "https://github.com/me/app"
[branch "main"]
\tremote = origin
`;

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);

describe("the session's repository, commit and folder", () => {
  it("normalizes remotes without credentials or port", () => {
    for (const remote of [
      "https://github.com/acme/app.git",
      "https://x-access-token:ghp_secret0123456789@github.com/acme/app.git",
      "https://user@github.com/acme/app",
      "http://user:pass@GitHub.com:8443/acme/app/",
      "ssh://git@github.com/acme/app.git",
      "ssh://git@github.com:2222/acme/app.git",
      "git@github.com:acme/app.git",
      "token@github.com:acme/app",
      "git+ssh://git@github.com/acme/app.git",
    ]) {
      const normalized = normalizeRemote(remote);
      expect(normalized, remote).toBe("github.com/acme/app");
    }
    // One no URL parser reads keeps no user info either, and an `@` in its path stays.
    expect(normalizeRemote("https://user:pa/ss@github.com/acme/app")).toBe("github.com/acme/app");
    expect(normalizeRemote("https://user:p/w@host.example/acme/app@v2")).toBe(
      "host.example/acme/app@v2",
    );
    // A bare host/path, as Cursor names a repository; a numeric owner is not a port.
    expect(normalizeRemote("GitHub.com/acme/app/")).toBe("github.com/acme/app");
    expect(normalizeRemote("git@github.com:1234/app.git")).toBe("github.com/1234/app");
  });

  it("is origin's remote, else the first; none for a folder on this machine", () => {
    const config = (...remotes: [string, string][]) =>
      remotes.map(([name, url]) => `[remote "${name}"]\n\turl = ${url}\n`).join("");
    expect(repoRemote(GIT_CONFIG)).toBe("github.com/acme/app");
    expect(
      repoRemote(
        config(["fork", "https://github.com/me/app"], ["origin", "git@github.com:acme/app"]),
      ),
    ).toBe("github.com/acme/app");
    expect(repoRemote(config(["upstream", "https://t0k3n@gitlab.com/g/app.git"]))).toBe(
      "gitlab.com/g/app",
    );
    expect(repoRemote(config(["origin", "/srv/git/app.git"]))).toBeUndefined();
    expect(repoRemote(config(["origin", "../app"]))).toBeUndefined();
    expect(repoRemote(config(["origin", "file:///srv/git/app.git"]))).toBeUndefined();
    expect(repoRemote("[core]\n\tbare = false\n")).toBeUndefined();
  });

  it("reads HEAD's commit from a loose ref, packed-refs, a detached HEAD and a worktree", () => {
    const git = join(dir, "app/.git");
    write("app/.git/HEAD", "ref: refs/heads/main\n");
    write("app/.git/refs/heads/main", `${SHA_A}\n`);
    expect(headCommit(git, git, "ref: refs/heads/main\n")).toBe(SHA_A);
    write(
      "app/.git/packed-refs",
      `# pack-refs with: peeled fully-peeled sorted\n${SHA_B} refs/heads/packed\n^${SHA_C}\n`,
    );
    expect(headCommit(git, git, "ref: refs/heads/packed\n")).toBe(SHA_B);
    expect(headCommit(git, git, `${SHA_C}\n`)).toBe(SHA_C);
    expect(headCommit(git, git, "ref: refs/heads/missing\n")).toBeUndefined();
    expect(headCommit(git, git, "ref: refs/heads/../../../etc/passwd\n")).toBeUndefined();
    // A worktree: its HEAD in its own git folder, the branch's ref in the shared one.
    write("app/.git/worktrees/wt/commondir", "../..\n");
    write("app/.git/worktrees/wt/HEAD", "ref: refs/heads/packed\n");
    write("wt/.git", `gitdir: ${join(git, "worktrees/wt")}\n`);
    expect(headCommitAt(join(dir, "wt"))).toBe(SHA_B);
    write("app/.git/worktrees/wt/HEAD", `${SHA_C}\n`);
    expect(headCommitAt(join(dir, "wt"))).toBe(SHA_C);
    expect(headCommitAt(join(dir, "app"))).toBe(SHA_A);
    expect(headCommitAt(dir)).toBeUndefined();
    // A rule decision never reads refs: placeOf names no commit.
    expect(placeOf(join(dir, "app")).repo).not.toHaveProperty("commit");
  });

  it("follows refs that name refs, up to the last step", () => {
    const git = join(dir, "app/.git");
    write("app/.git/refs/heads/r1", "ref: refs/heads/r2\n");
    write("app/.git/refs/heads/r2", "ref: refs/heads/r3\n");
    write("app/.git/refs/heads/r3", "ref: refs/heads/r4\n");
    write("app/.git/refs/heads/r4", `${SHA_A}\n`);
    expect(headCommit(git, git, "ref: refs/heads/r1\n")).toBe(SHA_A);
    // HEAD → r0 → r1 → r2 → r3 → r4: the sha is the fifth ref read, the last allowed.
    write("app/.git/refs/heads/r0", "ref: refs/heads/r1\n");
    expect(headCommit(git, git, "ref: refs/heads/r0\n")).toBe(SHA_A);
    // One more hop is past the limit.
    write("app/.git/refs/heads/rx", "ref: refs/heads/r0\n");
    expect(headCommit(git, git, "ref: refs/heads/rx\n")).toBeUndefined();
  });

  it("is the folder relative to the repository's root: none at the root or outside it", () => {
    write("app/.git/HEAD", "ref: refs/heads/main\n");
    mkdirSync(join(dir, "app/packages/api"), { recursive: true });
    mkdirSync(join(dir, "elsewhere"), { recursive: true });
    expect(placeOf(join(dir, "app")).repo?.path).toBeUndefined();
    expect(placeOf(join(dir, "app/packages/api")).repo?.path).toBe("packages/api");
    expect(placeOf(join(dir, "elsewhere")).repo).toBeUndefined();
    expect(pathInRepo(join(dir, "app"), join(dir, "elsewhere"))).toBeUndefined();
    expect(pathInRepo(join(dir, "app"), join(dir, "app"))).toBeUndefined();
  });
});

describe("the readings a session records", () => {
  it("leaves out one that disagrees with a kept record, so a held child resumes with its parent", () => {
    write("wt/.git/HEAD", "ref: refs/heads/main\n");
    const wt = join(dir, "wt");
    const elsewhere = join(dir, "elsewhere");
    mkdirSync(elsewhere);
    const a = placeKey(placeOf(wt)) as string;
    // The parent recorded wt in its repo; the child, elsewhere, goes by that record.
    const kept = { [wt]: [a] };
    // wt is in another repo now: the child is held, and that reading is not recorded.
    renameSync(join(dir, "wt/.git"), join(dir, "aside"));
    write(".git/HEAD", "ref: refs/heads/main\n");
    const away = placesFor(kept, elsewhere, [wt]);
    expect(away.moved).toBe(wt);
    expect(placeKeys(away.read)?.[wt]).toBeUndefined();
    // Back in the first repo: not held, and recorded as kept.
    rmSync(join(dir, ".git"), { recursive: true, force: true });
    renameSync(join(dir, "aside"), join(dir, "wt/.git"));
    const back = placesFor(kept, elsewhere, [wt]);
    expect(back.moved).toBeUndefined();
    expect(placeKeys(back.read)?.[wt]).toBe(a);
  });
});

describe("releasing a held session", () => {
  it("records its folder as it reads now, on the session and the rest of its conversation", () => {
    write("wt/.git/HEAD", "ref: refs/heads/main\n");
    const wt = join(dir, "wt");
    const a = placeKey(placeOf(wt)) as string;
    // A repo is known by its git folder's inode and creation time, not its device.
    expect(placeOf(wt).repo?.id).toMatch(/^\d+:\d+$/);
    const state: CaptureState = {
      schema: STATE_SCHEMA,
      agents: {},
      sessions: {
        "fake:p": { agent: "fake", session_id: "p", first_seen: "x", places: { [wt]: a } },
        "fake:c": { agent: "fake", session_id: "c", first_seen: "x", parent_session_id: "p" },
        "fake:g": {
          agent: "fake",
          session_id: "g",
          first_seen: "x",
          parent_session_id: "c",
          places: { [wt]: a },
        },
        "fake:other": { agent: "fake", session_id: "other", first_seen: "x", places: { [wt]: a } },
      },
    };
    expect(releaseHolds(state, state.sessions["fake:c"] as SessionState).released).toEqual([]);
    // Another repo at the path: the child releases its parent's record and its subagent's.
    renameSync(join(dir, "wt/.git"), join(dir, "aside"));
    write("wt/.git/HEAD", "ref: refs/heads/main\n");
    const b = placeKey(placeOf(wt)) as string;
    const release = releaseHolds(state, state.sessions["fake:c"] as SessionState);
    expect(release).toMatchObject({ released: [{ folder: wt, was: [a], now: b }], kept: [] });
    // The rest of its conversation that was held, and is no longer.
    expect(release.others.map((s) => s.session_id)).toEqual(["p", "g"]);
    expect(state.sessions["fake:p"]?.places).toEqual({ [wt]: b });
    expect(state.sessions["fake:g"]?.places).toEqual({ [wt]: b });
    // Another conversation keeps its hold.
    expect(state.sessions["fake:other"]?.places).toEqual({ [wt]: a });
    // In no repo now: the record goes.
    rmSync(join(dir, "wt/.git"), { recursive: true, force: true });
    releaseHolds(state, state.sessions["fake:p"] as SessionState);
    expect(state.sessions["fake:p"]?.places).toBeUndefined();
  });

  it("releases a subagent held on a folder of its own when its parent is named", () => {
    write("app/.git/HEAD", "ref: refs/heads/main\n");
    write("tools/.git/HEAD", "ref: refs/heads/main\n");
    const [app, tools] = [join(dir, "app"), join(dir, "tools")];
    const [a, t] = [placeKey(placeOf(app)) as string, placeKey(placeOf(tools)) as string];
    const state: CaptureState = {
      schema: STATE_SCHEMA,
      agents: {},
      sessions: {
        "fake:main": { agent: "fake", session_id: "main", first_seen: "x", places: { [app]: a } },
        "fake:sub": {
          agent: "fake",
          session_id: "sub",
          first_seen: "x",
          parent_session_id: "main",
          places: { [tools]: t },
        },
      },
    };
    // Only the subagent's folder is another repo now.
    renameSync(join(dir, "tools/.git"), join(dir, "aside"));
    write("tools/.git/HEAD", "ref: refs/heads/main\n");
    const now = placeKey(placeOf(tools)) as string;
    expect(releaseHolds(state, state.sessions["fake:main"] as SessionState).released).toEqual([
      { folder: tools, was: [t], now },
    ]);
    expect(state.sessions["fake:sub"]?.places).toEqual({ [tools]: now });
    expect(state.sessions["fake:main"]?.places).toEqual({ [app]: a });
  });

  it("leaves an excluded session of the conversation held, through a copy of its parents' records", () => {
    write("app/.git/HEAD", "ref: refs/heads/main\n");
    write("tools/.git/HEAD", "ref: refs/heads/main\n");
    const [app, tools] = [join(dir, "app"), join(dir, "tools")];
    const [a, t] = [placeKey(placeOf(app)) as string, placeKey(placeOf(tools)) as string];
    const excluded = { at: "x", message: "the org excludes acme/tools", entry: "acme/tools" };
    const state: CaptureState = {
      schema: STATE_SCHEMA,
      agents: {},
      sessions: {
        // main recorded app; its excluded subagent sub recorded tools; sub's excluded subagent
        // deep recorded nothing, held only through its parents' records.
        "fake:main": { agent: "fake", session_id: "main", first_seen: "x", places: { [app]: a } },
        "fake:sub": {
          agent: "fake",
          session_id: "sub",
          first_seen: "x",
          parent_session_id: "main",
          places: { [tools]: t },
          excluded,
        },
        "fake:deep": {
          agent: "fake",
          session_id: "deep",
          first_seen: "x",
          parent_session_id: "sub",
          excluded,
        },
        "fake:side": {
          agent: "fake",
          session_id: "side",
          first_seen: "x",
          parent_session_id: "main",
          places: { [tools]: t },
        },
      },
    };
    // Both repos go.
    rmSync(join(dir, "app/.git"), { recursive: true, force: true });
    rmSync(join(dir, "tools/.git"), { recursive: true, force: true });
    const { released, kept, others } = releaseHolds(
      state,
      state.sessions["fake:side"] as SessionState,
    );
    expect(kept.map((s) => s.session_id)).toEqual(["sub", "deep"]);
    expect(others.map((s) => s.session_id)).toEqual(["main"]);
    expect(released).toEqual([
      { folder: tools, was: [t] },
      { folder: app, was: [a] },
    ]);
    // main and side are released; the excluded ones keep, as their own, every record that held
    // them, sub its parent's too though its own already did.
    expect(state.sessions["fake:main"]?.places).toBeUndefined();
    expect(state.sessions["fake:side"]?.places).toBeUndefined();
    expect(state.sessions["fake:sub"]?.places).toEqual({ [tools]: t, [app]: a });
    expect(state.sessions["fake:deep"]?.places).toEqual({ [tools]: t, [app]: a });
  });
});

describe("releasing a held session its repo or folder rules kept out", () => {
  it("leaves it held, and a subagent held through it", () => {
    write("app/.git/HEAD", "ref: refs/heads/main\n");
    write("tools/.git/HEAD", "ref: refs/heads/main\n");
    const [app, tools] = [join(dir, "app"), join(dir, "tools")];
    const [a, t] = [placeKey(placeOf(app)) as string, placeKey(placeOf(tools)) as string];
    const state: CaptureState = {
      schema: STATE_SCHEMA,
      agents: {},
      sessions: {
        "fake:main": {
          agent: "fake",
          session_id: "main",
          first_seen: "x",
          places: { [app]: a },
          denied: { [app]: { key: a } },
        },
        "fake:sub": {
          agent: "fake",
          session_id: "sub",
          first_seen: "x",
          parent_session_id: "main",
          places: { [tools]: t },
        },
      },
    };
    rmSync(join(dir, "app/.git"), { recursive: true, force: true });
    rmSync(join(dir, "tools/.git"), { recursive: true, force: true });
    const { released, kept, others } = releaseHolds(
      state,
      state.sessions["fake:sub"] as SessionState,
    );
    expect(kept.map((s) => s.session_id)).toEqual(["main"]);
    expect(others).toEqual([]);
    expect(released).toEqual([{ folder: tools, was: [t] }]);
    expect(state.sessions["fake:main"]?.places).toEqual({ [app]: a });
    expect(state.sessions["fake:sub"]?.places).toBeUndefined();
  });

  it("releases it once that rule no longer holds it there", () => {
    write("app/.git/HEAD", "ref: refs/heads/main\n");
    write("tools/.git/HEAD", "ref: refs/heads/main\n");
    const [app, tools] = [join(dir, "app"), join(dir, "tools")];
    const [a, t] = [placeKey(placeOf(app)) as string, placeKey(placeOf(tools)) as string];
    const main: SessionState = {
      agent: "fake",
      session_id: "main",
      first_seen: "x",
      places: { [app]: a, [tools]: t },
      // tools still reads as it did: its rule, lifted or not, is checked there.
      denied: { [tools]: { key: t }, [app]: { key: a, path: "/checkout" } },
    };
    const state: CaptureState = {
      schema: STATE_SCHEMA,
      agents: {},
      sessions: { "fake:main": main },
    };
    rmSync(join(dir, "app/.git"), { recursive: true, force: true });
    // While the [[capture.paths]] rule that kept it out in app stands, it stays held.
    const rule = [{ path: "/checkout", capture: false }];
    expect(deniedWhere(main, rule)).toBe(app);
    expect(releaseHolds(state, main, rule).kept).toEqual([main]);
    // Lifted: released, and that denial goes with the record.
    expect(deniedWhere(main, [])).toBeUndefined();
    expect(releaseHolds(state, main, []).released).toEqual([{ folder: app, was: [a] }]);
    expect(main.places).toEqual({ [tools]: t });
    expect(main.denied).toEqual({ [tools]: { key: t } });
  });
});

describe("git files", () => {
  it("reads remotes and the branch without git", () => {
    expect(gitRemotes(GIT_CONFIG)).toEqual(["github.com/acme/app", "github.com/me/app"]);
    expect(gitRemotes('[remote "origin"]\n\turl = git@github.com:acme/app.git # main\n')).toEqual([
      "github.com/acme/app",
    ]);
    // git's older section form, and the file's insteadOf rewrites, longest prefix first (as git
    // 2.52 resolves the same file).
    expect(
      gitRemotes(
        '[remote.Up]\n\turl = https://github.com/acme/up\n[url "git@github.com:"]\n\tinsteadOf = gh:\n' +
          '[url "https://gitlab.com/"]\n\tinsteadOf = gh:gl/\n[remote "origin"]\n\turl = gh:acme/app\n' +
          "\turl = gh:gl/g/app\n",
      ),
    ).toEqual(["github.com/acme/up", "github.com/acme/app", "gitlab.com/g/app"]);
    // Rewrites from the user's git config too, where they usually are; the longest prefix wins
    // wherever it is written.
    expect(
      gitRemotes('[remote "origin"]\n\turl = gh:acme/app\n\turl = gh:gl/g/app\n', [
        '[url "git@github.com:"]\n\tinsteadOf = gh:\n',
        '[url "https://gitlab.com/"]\n\tinsteadOf = gh:gl/\n',
      ]),
    ).toEqual(["github.com/acme/app", "gitlab.com/g/app"]);
    // As git 2.52 resolves them: an empty prefix matches any url a longer one doesn't, and a tie
    // goes to the base that listed a prefix first, then to the order within it.
    expect(
      gitRemotes(
        '[url "https://one.example/"]\n\tinsteadOf = other:\n[url "https://two.example/"]\n' +
          '\tinsteadOf = gh:\n[url "https://one.example/"]\n\tinsteadOf = gh:\n' +
          '[url "https://github.com/"]\n\tinsteadOf =\n[remote "o"]\n\turl = gh:acme/app\n' +
          "\turl = plain:acme/b\n",
      ),
    ).toEqual(["one.example/acme/app", "github.com/plain:acme/b"]);
    expect(headBranch("ref: refs/heads/feature/x\n")).toBe("feature/x");
  });

  it("finds the user's git config files as git does, and applies their rewrites in placeOf", () => {
    write("home/.config/git/config", '[url "https://gitlab.com/"]\n\tinsteadOf = gl:\n');
    write("home/.gitconfig", '[url "git@github.com:"]\n\tinsteadOf = gh:\n');
    write("own.gitconfig", '[url "https://example.com/"]\n\tinsteadOf = gh:\n');
    const home = join(dir, "home");
    expect(userGitConfigs({}, home).texts).toHaveLength(2);
    expect(userGitConfigs({ XDG_CONFIG_HOME: join(dir, "nowhere") }, home).texts).toHaveLength(1);
    // Set empty, as git 2.52 takes it: no global config at all.
    expect(userGitConfigs({ GIT_CONFIG_GLOBAL: "" }, home)).toEqual({ texts: [] });
    expect(userGitConfigs({ GIT_CONFIG_GLOBAL: join(dir, "own.gitconfig") }, home).texts).toEqual([
      '[url "https://example.com/"]\n\tinsteadOf = gh:\n',
    ]);
    write("app/.git/HEAD", "ref: refs/heads/main\n");
    write("app/.git/config", '[remote "origin"]\n\turl = gh:acme/app\n');
    expect(placeOf(join(dir, "app")).repo?.remotes).toEqual(["gh/acme/app"]);
    process.env.GIT_CONFIG_GLOBAL = join(dir, "home/.gitconfig");
    expect(placeOf(join(dir, "app")).repo).toMatchObject({
      remote: "github.com/acme/app",
      remotes: ["github.com/acme/app"],
    });
    expect(headBranch("0123abcd\n")).toBeUndefined();
  });

  it("finds a repo from a folder inside it, and a worktree's shared config", () => {
    write("app/.git/config", GIT_CONFIG);
    write("app/.git/HEAD", "ref: refs/heads/main\n");
    mkdirSync(join(dir, "app/src/deep"), { recursive: true });
    expect(findRepo(join(dir, "app/src/deep"))).toEqual({
      root: join(dir, "app"),
      gitDir: join(dir, "app/.git"),
      commonDir: join(dir, "app/.git"),
    });
    write("app/.git/worktrees/wt/commondir", "../..\n");
    write("app/.git/worktrees/wt/HEAD", "ref: refs/heads/wt-branch\n");
    write("wt/.git", `gitdir: ${join(dir, "app/.git/worktrees/wt")}\n`);
    const place = placeOf(join(dir, "wt"));
    expect(place.repo).toEqual({
      root: join(dir, "wt"),
      name: "app",
      config: {},
      remotes: ["github.com/acme/app", "github.com/me/app"],
      branch: "wt-branch",
      remote: "github.com/acme/app",
      id: expect.any(String),
    });
    // The worktree's git folder is its checkout's: the same repo.
    expect(place.repo?.id).toBe(placeOf(join(dir, "app")).repo?.id);
    expect(place.checkoutFolders).toEqual([
      { checkout: join(dir, "app"), worktree: join(dir, "wt"), cwd: join(dir, "app") },
    ]);
    expect(placeOf(join(dir, "app"))).not.toHaveProperty("checkoutFolders");
    expect(findRepo(dir)).toBeUndefined();
  });

  it("finds the checkout's folder only for a worktree outside it, links resolved", () => {
    write("app/.git/HEAD", "ref: refs/heads/main\n");
    const worktree = (name: string, at: string, via = "app") => {
      write(`app/.git/worktrees/${name}/commondir`, "../..\n");
      write(`app/.git/worktrees/${name}/HEAD`, `ref: refs/heads/${name}\n`);
      write(`${at}/.git`, `gitdir: ${join(dir, via, ".git/worktrees", name)}\n`);
      return placeOf(join(dir, at));
    };
    // Inside its checkout, the worktree's own folder has the checkout's rules, and a longer one
    // that turns capture on stands.
    const inside = worktree("in", "app/.worktrees/in");
    expect(inside).not.toHaveProperty("checkoutFolders");
    const paths = [
      { path: join(dir, "app"), capture: false },
      { path: join(dir, "app/.worktrees"), capture: true },
    ];
    expect(decide({ rules: { ...DEFAULT_RULES, paths }, place: inside }).capture).toBe(true);
    // A git folder kept elsewhere (no commondir) is not a worktree: no checkout.
    write("meta/.git/HEAD", "ref: refs/heads/main\n");
    write("own/.git", `gitdir: ${join(dir, "meta/.git")}\n`);
    expect(placeOf(join(dir, "own"))).not.toHaveProperty("checkoutFolders");
    // A checkout named through a link is the folder the link resolves to.
    if (process.platform !== "win32") {
      symlinkSync(join(dir, "app"), join(dir, "link"));
      expect(worktree("viaLink", "out", "link").checkoutFolders).toEqual([
        { checkout: join(dir, "app"), worktree: join(dir, "out"), cwd: join(dir, "app") },
      ]);
      // A worktree inside its checkout, reached through a link to the checkout: still inside, and
      // its opt-in stands.
      const aliased = placeOf(join(dir, "link/.worktrees/in"));
      expect(aliased).not.toHaveProperty("checkoutFolders");
      expect(decide({ rules: { ...DEFAULT_RULES, paths }, place: aliased }).capture).toBe(true);
    }
  });

  it("finds the checkout's folder from a worktree's subfolder and from a submodule in it", () => {
    write("app/.git/HEAD", "ref: refs/heads/main\n");
    write("app/.git/worktrees/wt/commondir", "../..\n");
    write("app/.git/worktrees/wt/HEAD", "ref: refs/heads/wt\n");
    write("wt/.git", `gitdir: ${join(dir, "app/.git/worktrees/wt")}\n`);
    mkdirSync(join(dir, "wt/api/src"), { recursive: true });
    expect(placeOf(join(dir, "wt/api/src")).checkoutFolders).toEqual([
      { checkout: join(dir, "app"), worktree: join(dir, "wt"), cwd: join(dir, "app/api/src") },
    ]);
    // An initialized submodule: its own git folder, no commondir; the worktree around it decides.
    write("app/.git/worktrees/wt/modules/lib/HEAD", "ref: refs/heads/main\n");
    write("wt/vendor/lib/.git", `gitdir: ${join(dir, "app/.git/worktrees/wt/modules/lib")}\n`);
    mkdirSync(join(dir, "wt/vendor/lib/src"), { recursive: true });
    const sub = placeOf(join(dir, "wt/vendor/lib/src"));
    expect(sub.repo?.root).toBe(join(dir, "wt/vendor/lib"));
    expect(sub.checkoutFolders).toEqual([
      {
        checkout: join(dir, "app"),
        worktree: join(dir, "wt"),
        cwd: join(dir, "app/vendor/lib/src"),
      },
    ]);
    const rules = { ...DEFAULT_RULES, paths: [{ path: join(dir, "app"), capture: false }] };
    expect(decide({ rules, place: sub })).toMatchObject({ capture: false, level: "folder" });
    // The same submodule in the checkout itself: its folder is already the checkout's.
    write("app/.git/modules/lib/HEAD", "ref: refs/heads/main\n");
    write("app/vendor/lib/.git", `gitdir: ${join(dir, "app/.git/modules/lib")}\n`);
    expect(placeOf(join(dir, "app/vendor/lib"))).not.toHaveProperty("checkoutFolders");
  });

  it("finds a submodule's checkout for a worktree of the submodule, and none for a bare repo's", () => {
    // app's submodule at vendor/lib: its git folder, in app's, names its checkout (core.worktree,
    // here with a comment as `git config --comment` writes one).
    write("app/.git/HEAD", "ref: refs/heads/main\n");
    write("app/.git/modules/lib/HEAD", "ref: refs/heads/main\n");
    write(
      "app/.git/modules/lib/config",
      "[core]\n\tbare = false\n\tworktree = ../../../vendor/lib # vendored\n",
    );
    write("app/vendor/lib/.git", `gitdir: ${join(dir, "app/.git/modules/lib")}\n`);
    // A worktree of that submodule, elsewhere.
    write("app/.git/modules/lib/worktrees/lw/commondir", "../..\n");
    write("app/.git/modules/lib/worktrees/lw/HEAD", "ref: refs/heads/lw\n");
    write("lw/.git", `gitdir: ${join(dir, "app/.git/modules/lib/worktrees/lw")}\n`);
    mkdirSync(join(dir, "lw/src"), { recursive: true });
    const place = placeOf(join(dir, "lw/src"));
    expect(place.checkoutFolders).toEqual([
      {
        checkout: join(dir, "app/vendor/lib"),
        worktree: join(dir, "lw"),
        cwd: join(dir, "app/vendor/lib/src"),
      },
    ]);
    const rules = {
      ...DEFAULT_RULES,
      paths: [{ path: join(dir, "app/vendor/lib"), capture: false }],
    };
    expect(decide({ rules, place })).toMatchObject({ capture: false, level: "folder" });
    // A bare repo whose folder is named .git: its folder is no checkout.
    write("archive/.git/HEAD", "ref: refs/heads/main\n");
    write("archive/.git/config", "[core]\n\tbare = true\n");
    write("archive/.git/worktrees/bw/commondir", "../..\n");
    write("archive/.git/worktrees/bw/HEAD", "ref: refs/heads/bw\n");
    write("bw/.git", `gitdir: ${join(dir, "archive/.git/worktrees/bw")}\n`);
    expect(placeOf(join(dir, "bw"))).not.toHaveProperty("checkoutFolders");
  });

  it("reads core.worktree and core.bare from config.worktree when worktreeConfig is on", () => {
    // As git's docs say to after `extensions.worktreeConfig`: the core settings move out of config.
    write("app/.git/HEAD", "ref: refs/heads/main\n");
    write("app/.git/modules/lib/HEAD", "ref: refs/heads/main\n");
    write("app/.git/modules/lib/config", "[extensions]\n\tworktreeConfig = 2\n");
    write("app/.git/modules/lib/config.worktree", "[core]\n\tworktree = ../../../vendor/lib\n");
    write("app/.git/modules/lib/worktrees/lw/commondir", "../..\n");
    write("app/.git/modules/lib/worktrees/lw/HEAD", "ref: refs/heads/lw\n");
    write("lw/.git", `gitdir: ${join(dir, "app/.git/modules/lib/worktrees/lw")}\n`);
    mkdirSync(join(dir, "app/vendor/lib"), { recursive: true });
    expect(placeOf(join(dir, "lw")).checkoutFolders?.map((f) => f.checkout)).toEqual([
      join(dir, "app/vendor/lib"),
    ]);
    // Without the extension git ignores config.worktree, and so does seshi.
    write("app/.git/modules/lib/config", "[core]\n\tbare = false\n");
    expect(placeOf(join(dir, "lw"))).not.toHaveProperty("checkoutFolders");
    // A bare repo named .git, bare by its config.worktree: no checkout.
    write("archive/.git/HEAD", "ref: refs/heads/main\n");
    write("archive/.git/config", "[extensions]\n\tworktreeConfig = true\n");
    write("archive/.git/config.worktree", "[core]\n\tbare = true\n");
    write("archive/.git/worktrees/bw/commondir", "../..\n");
    write("archive/.git/worktrees/bw/HEAD", "ref: refs/heads/bw\n");
    write("bw/.git", `gitdir: ${join(dir, "archive/.git/worktrees/bw")}\n`);
    expect(placeOf(join(dir, "bw"))).not.toHaveProperty("checkoutFolders");
    // Bare by a `bare` with no `=`, or a number, which git reads as true.
    for (const bare of ["", " = 2", " = 0x10", " = 1k"]) {
      write("archive/.git/config", `[core]\n\tbare${bare}\n`);
      expect(placeOf(join(dir, "bw"))).not.toHaveProperty("checkoutFolders");
    }
    // Numbers that are 0 are false: not bare, so the folder holding `.git` is the checkout.
    write("archive/.git/config", "[core]\n\tbare = 0x0\n");
    expect(placeOf(join(dir, "bw")).checkoutFolders?.[0]?.checkout).toBe(join(dir, "archive"));
  });

  it("refuses a repo with remotes when the user's git config can't be read safely", () => {
    write("app/.git/HEAD", "ref: refs/heads/main\n");
    write("bare/.git/HEAD", "ref: refs/heads/main\n");
    write("app/.git/config", '[remote "origin"]\n\turl = https://private.example/acme/app\n');
    // Its rewrites could change what the remote is: not knowing them, nothing is captured.
    mkdirSync(join(dir, "gitconfig-dir"));
    process.env.GIT_CONFIG_GLOBAL = join(dir, "gitconfig-dir");
    expect(placeOf(join(dir, "app")).repo?.config.invalid).toBe(
      `your git config ${join(dir, "gitconfig-dir")} is not a regular file`,
    );
    // A repo with no remote has nothing it could rewrite.
    expect(placeOf(join(dir, "bare")).repo?.config.invalid).toBeUndefined();
  });

  it("skips a user git config only when it is missing", () => {
    for (const code of ["ENOENT", "ENOTDIR"]) expect(skipsUserConfig(code)).toBe(true);
    // Refused, with the file named.
    for (const code of ["EACCES", "EPERM", "ELOOP", "EIO", undefined]) {
      expect(skipsUserConfig(code)).toBe(false);
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "refuses a repo whose remotes a user git config this user can't read could rewrite",
    () => {
      write("app/.git/HEAD", "ref: refs/heads/main\n");
      write("app/.git/config", '[remote "origin"]\n\turl = gh:acme/app\n');
      write("locked", '[url "git@github.com:"]\n\tinsteadOf = gh:\n');
      chmodSync(join(dir, "locked"), 0o000);
      process.env.GIT_CONFIG_GLOBAL = join(dir, "locked");
      // git skips it, but the hook may not read what the user's own git does.
      const place = placeOf(join(dir, "app"));
      chmodSync(join(dir, "locked"), 0o600);
      expect(decide({ rules: DEFAULT_RULES, place })).toEqual({
        capture: false,
        level: "repo",
        reason: `the repo's config cannot be read: your git config ${join(dir, "locked")} cannot be read (EACCES)`,
      });
      // A loop of links, which git fails on: refused, with the file named.
      symlinkSync(join(dir, "loop"), join(dir, "loop"));
      process.env.GIT_CONFIG_GLOBAL = join(dir, "loop");
      expect(placeOf(join(dir, "app")).repo?.config.invalid).toBe(
        `your git config ${join(dir, "loop")} is a loop of links`,
      );
    },
  );

  it("reads many rewrites under one base quickly", () => {
    const prefixes = Array.from({ length: 200_000 }, (_, i) => `\tinsteadOf = z${i}:\n`).join("");
    const text = `[remote "o"]\n\turl = gh:acme/app\n[url "https://github.com/"]\n${prefixes}\tinsteadOf = gh:\n`;
    const started = performance.now();
    expect(gitRemotes(text)).toEqual(["github.com/acme/app"]);
    // Copying the list for each one took about 50 s here.
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("refuses a repo whose rewrites lengthen its urls past the cap", () => {
    write("app/.git/HEAD", "ref: refs/heads/main\n");
    const base = `https://example.com/${"p".repeat(64 * 1024)}/`;
    const urls = Array.from({ length: 100 }, (_, i) => `\turl = gh:r${i}\n`).join("");
    write("app/.git/config", `[remote "o"]\n${urls}[url "${base}"]\n\tinsteadOf = gh:\n`);
    expect(placeOf(join(dir, "app")).repo?.config.invalid).toBe(
      "git's config rewrites its remote urls to more than 4194304 characters",
    );
  });

  it("refuses a repo with too many remotes and rewrites to check", () => {
    const many = (n: number, line: (i: number) => string) =>
      Array.from({ length: n }, (_, i) => line(i)).join("");
    write("app/.git/HEAD", "ref: refs/heads/main\n");
    write(
      "app/.git/config",
      `[remote "o"]\n${many(1001, (i) => `\turl = a${i}\n`)}[url "b"]\n${many(1000, (i) => `\tinsteadOf = z${i}\n`)}`,
    );
    expect(placeOf(join(dir, "app")).repo?.config.invalid).toBe(
      "git's config has too many remotes and url rewrites to check (1001 × 1000)",
    );
  });

  it("refuses a worktree whose config.worktree cannot be read, rather than lose its checkout", () => {
    write("app/.git/HEAD", "ref: refs/heads/main\n");
    write("app/.git/modules/lib/HEAD", "ref: refs/heads/main\n");
    write("app/.git/modules/lib/config", "[extensions]\n\tworktreeConfig = true\n");
    mkdirSync(join(dir, "app/.git/modules/lib/config.worktree"), { recursive: true });
    write("app/.git/modules/lib/worktrees/lw/commondir", "../..\n");
    write("app/.git/modules/lib/worktrees/lw/HEAD", "ref: refs/heads/lw\n");
    write("lw/.git", `gitdir: ${join(dir, "app/.git/modules/lib/worktrees/lw")}\n`);
    const place = placeOf(join(dir, "lw"));
    // The git folder is named: it may belong to a repo the folder is nested in.
    expect(place.repo?.config.invalid).toBe(
      `git's config.worktree is not a regular file (in ${join(dir, "app/.git/modules/lib")})`,
    );
    expect(decide({ rules: DEFAULT_RULES, place })).toMatchObject({
      capture: false,
      level: "repo",
    });
  });

  it.skipIf(process.platform === "win32")(
    "finds the checkout's folder by both names of a folder reached through a link in the worktree",
    () => {
      write("app/.git/HEAD", "ref: refs/heads/main\n");
      write("app/.git/worktrees/wt/commondir", "../..\n");
      write("app/.git/worktrees/wt/HEAD", "ref: refs/heads/wt\n");
      write("wt/.git", `gitdir: ${join(dir, "app/.git/worktrees/wt")}\n`);
      mkdirSync(join(dir, "wt/actual/sub"), { recursive: true });
      symlinkSync(join(dir, "wt/actual"), join(dir, "wt/link"));
      const place = placeOf(join(dir, "wt/link/sub"));
      expect(place.checkoutFolders).toEqual([
        { checkout: join(dir, "app"), worktree: join(dir, "wt"), cwd: join(dir, "app/link/sub") },
        { checkout: join(dir, "app"), worktree: join(dir, "wt"), cwd: join(dir, "app/actual/sub") },
      ]);
      // A rule on the name the agent reported holds.
      const rules = { ...DEFAULT_RULES, paths: [{ path: join(dir, "app/link"), capture: false }] };
      expect(decide({ rules, place })).toMatchObject({ capture: false, level: "folder" });
      // The longest rule there, by either name, decides, as in the checkout itself: one that
      // turns the folder's resolved name on stands against the checkout's off.
      const paths = [
        { path: join(dir, "app"), capture: false },
        { path: join(dir, "app/actual"), capture: true },
      ];
      expect(decide({ rules: { ...DEFAULT_RULES, paths }, place }).capture).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "finds the checkout's folder by the name in the worktree of a folder a link leaves it for",
    () => {
      write("app/.git/HEAD", "ref: refs/heads/main\n");
      write("app/.git/worktrees/wt/commondir", "../..\n");
      write("app/.git/worktrees/wt/HEAD", "ref: refs/heads/wt\n");
      write("wt/.git", `gitdir: ${join(dir, "app/.git/worktrees/wt")}\n`);
      mkdirSync(join(dir, "wt/sub"), { recursive: true });
      // To a folder in no repo, and into another repo.
      mkdirSync(join(dir, "plain"), { recursive: true });
      write("other/.git/HEAD", "ref: refs/heads/main\n");
      symlinkSync(join(dir, "plain"), join(dir, "wt/sub/plain"));
      symlinkSync(join(dir, "other"), join(dir, "wt/sub/other"));
      const rules = { ...DEFAULT_RULES, paths: [{ path: join(dir, "app"), capture: false }] };
      for (const name of ["plain", "other"]) {
        const place = placeOf(join(dir, "wt/sub", name));
        expect(place.checkoutFolders).toEqual([
          {
            checkout: join(dir, "app"),
            worktree: join(dir, "wt"),
            cwd: join(dir, "app/sub", name),
          },
        ]);
        expect(decide({ rules, place })).toMatchObject({ capture: false, level: "folder" });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "resolves the checkout's folder by the checkout's own links, which the worktree's branch lacks",
    () => {
      write("app/.git/HEAD", "ref: refs/heads/main\n");
      write("app/.git/worktrees/wt/commondir", "../..\n");
      write("app/.git/worktrees/wt/HEAD", "ref: refs/heads/wt\n");
      write("wt/.git", `gitdir: ${join(dir, "app/.git/worktrees/wt")}\n`);
      // On the checkout's branch docs is a link to a folder elsewhere; on the worktree's, a folder.
      mkdirSync(join(dir, "secret"));
      symlinkSync(join(dir, "secret"), join(dir, "app/docs"));
      mkdirSync(join(dir, "wt/docs/new"), { recursive: true });
      const place = placeOf(join(dir, "wt/docs"));
      expect(place.checkoutFolders).toEqual([
        {
          checkout: join(dir, "app"),
          worktree: join(dir, "wt"),
          cwd: join(dir, "app/docs"),
          real: join(dir, "secret"),
        },
      ]);
      const rules = { ...DEFAULT_RULES, paths: [{ path: join(dir, "secret"), capture: false }] };
      expect(decide({ rules, place })).toMatchObject({ capture: false, level: "folder" });
      // A folder under it only the worktree's branch has: still under where that link leads.
      const below = placeOf(join(dir, "wt/docs/new"));
      expect(below.checkoutFolders?.[0]?.real).toBe(join(dir, "secret/new"));
      expect(decide({ rules, place: below })).toMatchObject({ capture: false, level: "folder" });
    },
  );

  it("finds each checkout's folder for a worktree nested in another one's worktree", () => {
    // app's worktree at wt, and lib's worktree mounted inside it at wt/libs/lib.
    for (const [repo, name, at] of [
      ["app", "wt", "wt"],
      ["lib", "in-app", "wt/libs/lib"],
    ] as const) {
      write(`${repo}/.git/HEAD`, "ref: refs/heads/main\n");
      write(`${repo}/.git/worktrees/${name}/commondir`, "../..\n");
      write(`${repo}/.git/worktrees/${name}/HEAD`, `ref: refs/heads/${name}\n`);
      write(`${at}/.git`, `gitdir: ${join(dir, repo, ".git/worktrees", name)}\n`);
    }
    mkdirSync(join(dir, "wt/libs/lib/src"), { recursive: true });
    const place = placeOf(join(dir, "wt/libs/lib/src"));
    expect(place.checkoutFolders).toEqual([
      { checkout: join(dir, "lib"), worktree: join(dir, "wt/libs/lib"), cwd: join(dir, "lib/src") },
      { checkout: join(dir, "app"), worktree: join(dir, "wt"), cwd: join(dir, "app/libs/lib/src") },
    ]);
    // The outer checkout's rule holds too.
    const rules = { ...DEFAULT_RULES, paths: [{ path: join(dir, "app"), capture: false }] };
    expect(decide({ rules, place })).toMatchObject({ capture: false, level: "folder" });
  });

  it("holds a folder that no longer reads as the repo seshi first saw it in, until it does again", () => {
    // The worktree sits in a home folder that is itself a repo (dotfiles).
    write("app/.git/HEAD", "ref: refs/heads/main\n");
    write("app/.git/worktrees/wt/commondir", "../..\n");
    write("app/.git/worktrees/wt/HEAD", "ref: refs/heads/wt\n");
    write("home/.git/HEAD", "ref: refs/heads/main\n");
    const wt = join(dir, "home/.copilot/wt");
    const link = `gitdir: ${join(dir, "app/.git/worktrees/wt")}\n`;
    write("home/.copilot/wt/.git", link);
    const kept = { [wt]: Object.values(placeKeys([[wt, placeOf(wt)]]) ?? {}) };
    expect(kept[wt]).toHaveLength(1);
    // The same repo and checkout now: judged as it is.
    expect(placesFor(kept, wt)).not.toHaveProperty("moved");
    // Its `.git` link gone, the folder left: the repo around it is found instead.
    rmSync(join(wt, ".git"));
    expect(placeOf(wt).repo?.root).toBe(join(dir, "home"));
    const { read: _, ...where } = placesFor(kept, wt);
    expect(where.moved).toBe(wt);
    // As every caller of `decide` judges it: held.
    expect(decide({ rules: DEFAULT_RULES, ...where })).toMatchObject({
      capture: false,
      level: "unknown",
    });
    // Gone altogether: held too. Back as the same worktree: its rules can be checked again.
    rmSync(wt, { recursive: true, force: true });
    expect(placesFor(kept, wt).moved).toBe(wt);
    write("home/.copilot/wt/.git", link);
    expect(placesFor(kept, wt)).not.toHaveProperty("moved");
  });

  it.skipIf(process.platform === "win32")(
    "records a folder a worktree's link leads out to by its checkout, though in no repo",
    () => {
      write("app/.git/HEAD", "ref: refs/heads/main\n");
      write("app/.git/worktrees/wt/commondir", "../..\n");
      write("app/.git/worktrees/wt/HEAD", "ref: refs/heads/wt\n");
      write("wt/.git", `gitdir: ${join(dir, "app/.git/worktrees/wt")}\n`);
      mkdirSync(join(dir, "plain"));
      symlinkSync(join(dir, "plain"), join(dir, "wt/plain"));
      const folder = join(dir, "wt/plain");
      const keys = placeKeys([[folder, placeOf(folder)]]);
      expect(Object.keys(keys ?? {})).toEqual([folder]);
      rmSync(join(dir, "wt"), { recursive: true, force: true });
      expect(placesFor({ [folder]: Object.values(keys ?? {}) }, folder).moved).toBe(folder);
    },
  );

  it("holds a folder another repo took the path of, though the path is all the same", () => {
    write("app/.git/HEAD", "ref: refs/heads/main\n");
    const app = join(dir, "app");
    const kept = { [app]: Object.values(placeKeys([[app, placeOf(app)]]) ?? {}) };
    expect(placesFor(kept, app)).not.toHaveProperty("moved");
    // Removed (kept aside here, so its git folder is not reused) and cloned again in its place.
    renameSync(join(app, ".git"), join(dir, "old-git"));
    write("app/.git/HEAD", "ref: refs/heads/main\n");
    expect(placeOf(app).repo?.root).toBe(app);
    expect(placesFor(kept, app).moved).toBe(app);
  });

  it("knows a repo by its git folder's description through git's writes, where no birth time is kept", () => {
    // Without `statx`, the birth time read is the ctime, which every git command moves, or 0.
    const unborn = (ctime: bigint, ino = 7n, mtime = ctime): FileStamp => ({
      ino,
      birthtimeNs: ctime,
      ctimeNs: ctime,
      mtimeNs: mtime,
    });
    const repo = (folder: FileStamp, description: FileStamp) => (path: string) =>
      path.endsWith("description") ? description : folder;
    const made = unborn(100n, 9n);
    const first = gitFolderId("/r/.git", repo(unborn(200n), made));
    expect(gitFolderId("/r/.git", repo(unborn(300n), made))).toBe(first);
    expect(
      gitFolderId(
        "/r/.git",
        repo(
          { ino: 7n, birthtimeNs: 0n, ctimeNs: 400n, mtimeNs: 400n },
          { ...made, birthtimeNs: 0n },
        ),
      ),
    ).toBe(first);
    // A chmod, chown or overlay copy-up of the file moves its ctime, not its mtime.
    expect(gitFolderId("/r/.git", repo(unborn(300n), unborn(600n, 9n, 100n)))).toBe(first);
    // A real birth time, equal to the ctime until a chmod moves the ctime: the same either way.
    const born = { ino: 9n, birthtimeNs: 100n, ctimeNs: 100n, mtimeNs: 100n };
    const bornId = gitFolderId("/r/.git", repo(unborn(200n), born));
    expect(gitFolderId("/r/.git", repo(unborn(200n), { ...born, ctimeNs: 700n }))).toBe(bornId);
    // Another clone at the path, though its folder got the old inode back.
    expect(gitFolderId("/r/.git", repo(unborn(500n), unborn(450n, 9n)))).not.toBe(first);
    // On disk: git's later writes leave it as it was.
    write("app/.git/HEAD", "ref: refs/heads/main\n");
    write("app/.git/description", "Unnamed repository\n");
    const app = join(dir, "app");
    const id = placeOf(app).repo?.id;
    expect(id).toMatch(/^\d+:\d+:\d+$/);
    write("app/.git/index.lock", "");
    rmSync(join(app, ".git/index.lock"));
    write("app/.git/packed-refs", "");
    expect(placeOf(app).repo?.id).toBe(id);
  });

  it.skipIf(process.platform === "win32")(
    "holds a folder whose link now leads elsewhere in the same worktree",
    () => {
      write("app/.git/HEAD", "ref: refs/heads/main\n");
      write("app/.git/worktrees/wt/commondir", "../..\n");
      write("app/.git/worktrees/wt/HEAD", "ref: refs/heads/wt\n");
      write("wt/.git", `gitdir: ${join(dir, "app/.git/worktrees/wt")}\n`);
      mkdirSync(join(dir, "wt/secret"));
      mkdirSync(join(dir, "wt/public"));
      const link = join(dir, "wt/current");
      symlinkSync(join(dir, "wt/secret"), link);
      const kept = { [link]: Object.values(placeKeys([[link, placeOf(link)]]) ?? {}) };
      expect(placesFor(kept, link)).not.toHaveProperty("moved");
      rmSync(link);
      symlinkSync(join(dir, "wt/public"), link);
      expect(placesFor(kept, link).moved).toBe(link);
    },
  );

  it("holds a folder another checkout took the path of, its root the same", () => {
    // A worktree of app at wt, then wt reused for a worktree of web.
    for (const repo of ["app", "web"]) {
      write(`${repo}/.git/HEAD`, "ref: refs/heads/main\n");
      write(`${repo}/.git/worktrees/wt/commondir`, "../..\n");
      write(`${repo}/.git/worktrees/wt/HEAD`, "ref: refs/heads/wt\n");
    }
    const wt = join(dir, "wt");
    write("wt/.git", `gitdir: ${join(dir, "app/.git/worktrees/wt")}\n`);
    const kept = { [wt]: Object.values(placeKeys([[wt, placeOf(wt)]]) ?? {}) };
    write("wt/.git", `gitdir: ${join(dir, "web/.git/worktrees/wt")}\n`);
    expect(placeOf(wt).repo?.root).toBe(wt);
    expect(placesFor(kept, wt).moved).toBe(wt);
  });

  it("judges by a folder recorded before though nothing names it now, as it is or held", () => {
    // A parent's folder, recorded on its child; the parent's log, which named it, is gone.
    write("app/.git/HEAD", "ref: refs/heads/main\n");
    write("app/.seshi/config.toml", "capture = false\n");
    const app = join(dir, "app");
    const kept = { [app]: Object.values(placeKeys([[app, placeOf(app)]]) ?? {}) };
    mkdirSync(join(dir, "here"));
    const { read: _, ...where } = placesFor(kept, join(dir, "here"));
    expect(decide({ rules: DEFAULT_RULES, ...where })).toMatchObject({
      capture: false,
      level: "repo",
    });
    rmSync(join(app, ".git"), { recursive: true, force: true });
    expect(placesFor(kept, join(dir, "here")).moved).toBe(app);
  });

  it("joins a checkout and its subfolder as the platform does, at a drive or share root too", () => {
    expect(inFolder("D:\\", "payroll/api", "win32")).toBe("D:\\payroll\\api");
    expect(inFolder("\\\\server\\share\\", "payroll", "win32")).toBe("\\\\server\\share\\payroll");
    expect(inFolder("C:\\Users\\me\\payroll", "api", "win32")).toBe("C:\\Users\\me\\payroll\\api");
    expect(inFolder("/", "srv/app", "linux")).toBe("/srv/app");
    expect(inFolder("/home/me/app", undefined, "linux")).toBe("/home/me/app");
  });

  it("names a repo after its main checkout, from a worktree too", () => {
    expect(repoName("/src/dosu", "/src/dosu/.git")).toBe("dosu");
    expect(repoName("/src/dosu/.claude/worktrees/agent-a1", "/src/dosu/.git")).toBe("dosu");
    expect(repoName("/wt/feature", "/srv/git/dosu.git")).toBe("dosu");
    expect(repoName("/wt/feature", "/srv/git/plain")).toBe("feature");
  });
});

describe("the repo's .seshi/config.toml", () => {
  it("reads capture and visibility, and leaves other keys alone", () => {
    expect(parseRepoConfig(undefined)).toEqual({});
    expect(parseRepoConfig('capture = false\nvisibility = "owner"\nother = 1\n')).toEqual({
      capture: false,
      visibility: "owner",
    });
  });

  it("is unreadable with a wrong type or bad TOML (capture turns off there)", () => {
    expect(parseRepoConfig('capture = "no"').invalid).toContain("true or false");
    expect(parseRepoConfig('visibility = "all"').invalid).toContain("visibility");
    expect(parseRepoConfig("capture = = 1").invalid).toBeDefined();
  });

  it("is part of the place", () => {
    write("app/.git/HEAD", "ref: refs/heads/main\n");
    write("app/.seshi/config.toml", "capture = false\n");
    expect(placeOf(join(dir, "app")).repo?.config).toEqual({ capture: false });
  });
});

describe("files a repo plants where its config and git files are", () => {
  /** placeOf on `app`, which must come back quickly; its repo config. */
  function judged(): RepoConfig | undefined {
    const started = Date.now();
    const place = placeOf(join(dir, "app"));
    expect(Date.now() - started).toBeLessThan(2000);
    return place.repo?.config;
  }

  it.skipIf(process.platform === "win32")(
    "turn capture off there, without hanging, when one is a link to /dev/zero",
    () => {
      write("app/.git/HEAD", "ref: refs/heads/main\n");
      mkdirSync(join(dir, "app/.seshi"));
      symlinkSync("/dev/zero", join(dir, "app/.seshi/config.toml"));
      expect(judged()?.invalid).toMatch(/config\.toml is not a regular file/);
      // The same through a worktree's .git pointer, its HEAD and its config.
      rmSync(join(dir, "app/.seshi"), { recursive: true });
      symlinkSync("/dev/zero", join(dir, "app/.git/config"));
      expect(judged()?.invalid).toMatch(/git's config is not a regular file/);
      rmSync(join(dir, "app/.git"), { recursive: true });
      write("gitdir/commondir", "..\n");
      symlinkSync("/dev/zero", join(dir, "gitdir/HEAD"));
      write("app/.git", `gitdir: ${join(dir, "gitdir")}\n`);
      expect(judged()?.invalid).toMatch(/HEAD is not a regular file/);
      rmSync(join(dir, "app/.git"));
      symlinkSync("/dev/zero", join(dir, "app/.git"));
      // A .git that is not a file or a folder is not a repo: the search goes on upward.
      expect(placeOf(join(dir, "app")).repo).toBeUndefined();
    },
  );

  it("turn capture off there when one is a folder", () => {
    write("app/.git/HEAD", "ref: refs/heads/main\n");
    mkdirSync(join(dir, "app/.seshi/config.toml"), { recursive: true });
    expect(judged()?.invalid).toMatch(/config\.toml is not a regular file/);
    expect(decide({ rules: DEFAULT_RULES, place: placeOf(join(dir, "app")) }).reason).toMatch(
      /cannot be read/,
    );
  });

  it("turn capture off there when one is larger than any real one", () => {
    write("app/.git/HEAD", "ref: refs/heads/main\n");
    write("app/.seshi/config.toml", `# ${"x".repeat(REPO_FILE_MAX_BYTES)}\ncapture = true\n`);
    expect(judged()?.invalid).toMatch(/config\.toml is larger than/);
    write("app/.seshi/config.toml", "capture = true\n");
    // git's own config gets more room: real ones with many branches pass 64 KiB.
    write("app/.git/config", `[core]\n# ${"x".repeat(REPO_FILE_MAX_BYTES)}\n`);
    expect(judged()?.invalid).toBeUndefined();
    write("app/.git/config", `[core]\n# ${"x".repeat(GIT_CONFIG_MAX_BYTES)}\n`);
    expect(judged()?.invalid).toMatch(/git's config is larger than/);
  });

  it("read bounded: a regular file, an absent one, and anything else", () => {
    write("ok.txt", "hello");
    expect(readUntrustedRepoFile(join(dir, "ok.txt"))).toEqual({ text: "hello" });
    expect(readUntrustedRepoFile(join(dir, "missing"))).toEqual({ absent: true });
    expect(readUntrustedRepoFile(dir)).toEqual({ invalid: "is not a regular file" });
    expect(readUntrustedRepoFile(join(dir, "ok.txt"), 4)).toEqual({
      invalid: "is larger than 4 bytes",
    });
  });
});

describe("placeOf", () => {
  it("knows nothing without a folder", () => {
    expect(placeOf(undefined)).toEqual({});
    expect(placeOf("")).toEqual({});
  });

  it("resolves a symbolic link to the real folder", () => {
    mkdirSync(join(dir, "real"));
    // A junction on Windows: a directory symlink there needs a privilege CI runners lack.
    symlinkSync(
      join(dir, "real"),
      join(dir, "link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    expect(placeOf(join(dir, "link"))).toEqual({ cwd: join(dir, "link"), real: join(dir, "real") });
  });
});
