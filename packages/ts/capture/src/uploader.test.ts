import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { ServerError } from "@seshi/client";
import { type CaptureAgent, type CaptureHost, handedTranscriptPath } from "@seshi/kit";
import {
  Forbidden,
  type IngestOptions,
  OffsetMismatch,
  SessionConflict,
  SessionExcluded,
  SessionRejected,
  type StaleSession,
  StoreError,
  type StoreSessionResult,
  type Upload,
  VERSION,
} from "@seshi/model";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withFound } from "./history";
import { type CaptureRulesAnswer, readOrgRules } from "./org-rules";
import { type CapturePaths, capturePaths } from "./paths";
import { placeKeys, placeOf } from "./place";
import { DEFAULT_RULES, decide } from "./rules";
import { excludeRule, type RulesSnapshot, withServerLists } from "./rules-cache";
import { type RetractOutcome, RetractRefused, type SessionSink, SignInNeeded } from "./sink";
import { appendSpool } from "./spool";
import {
  endPause,
  freeze,
  placeKey,
  readState,
  type SessionState,
  updateState,
  uploadedOffset,
} from "./state";
import { sessionWord } from "./status";
import { type PreRedactor, retractHash, Uploader, type UploaderOptions } from "./uploader";
import { acquireUploaderLock, type HeldUploaderLock } from "./uploader-lock";

/** Called after each read of a file, with where and how much it asked for, until it says it is
 * done: to write over bytes the uploader has just read. */
let afterRead: ((position: unknown, length: unknown) => boolean) | undefined;

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    readSync: ((...args: unknown[]) => {
      const n = (fs.readSync as (...all: unknown[]) => number)(...args);
      if (afterRead?.(args[4], args[3])) afterRead = undefined;
      return n;
    }) as typeof fs.readSync,
  };
});

/** A server in memory that keeps the upload protocol (X6.3, X4.6): a session's whole log until
 * it holds one with `minLines` lines, then chunks at its offset; a whole log that does not
 * extend is a conflict unless it replaces, and a replace, like a retraction, needs the secret
 * (as the org key does, X5.12). */
class FakeServer implements SessionSink {
  readonly target = "https://seshi.test";
  readonly uploads: Upload[] = [];
  readonly sessions = new Map<string, { text: string; hash?: string; gone?: boolean }>();
  readonly retractions: { id: string; secret: string }[] = [];
  minLines = 2;
  /** Errors the next calls throw, in order. */
  failNext: unknown[] = [];
  allowRetract = true;
  signedIn = true;
  /** Review drops every replace. */
  dropReplace = false;
  /** Review drops a session's first envelope: the server keeps a stub of where its log ends
   * (F3.4). */
  dropFirst = false;
  /** What `GET /v1/sessions/stale` lists (X4.9), how often it was asked, and how many asks
   * fail first. */
  staleList: StaleSession[] = [];
  staleCalls = 0;
  staleFails = 0;
  /** The retraction secrets rebuilds were sent with. */
  readonly rebuildSecrets: (string | undefined)[] = [];

  async stale(): Promise<StaleSession[]> {
    this.staleCalls++;
    if (this.staleFails > 0) {
      this.staleFails--;
      throw new StoreError("down");
    }
    return this.staleList;
  }

  async ready() {
    if (!this.signedIn) throw new SignInNeeded("not signed in");
  }

  private answer(status: StoreSessionResult["status"], text: string): StoreSessionResult {
    const lines = text.split("\n").filter(Boolean).length;
    const shipped = {
      records_total: lines,
      prefix_sha256: createHash("sha256").update(text).digest("hex"),
      bytes_total: Buffer.byteLength(text),
    };
    if (status === "filtered" || status === "dropped" || status === "unchanged") {
      return { status, ...shipped };
    }
    return {
      status,
      archive_id: "a",
      content_hash: "h",
      session_id: "s",
      records: lines,
      events: lines,
      ...shipped,
    };
  }

  async ingest(upload: Upload, options: IngestOptions = {}): Promise<StoreSessionResult> {
    this.uploads.push(upload);
    if (!this.signedIn) throw new SignInNeeded("not signed in");
    const next = this.failNext.shift();
    if (next) throw next;
    const session = this.sessions.get(upload.session_id);
    if (session?.gone) throw new SessionRejected("redacted", "session was redacted");
    const offset = upload.offset ?? 0;
    if (offset > 0) {
      if (!session) throw new OffsetMismatch(offset, 0);
      const end = Buffer.byteLength(session.text);
      if (offset !== end) throw new OffsetMismatch(offset, end);
      session.text += upload.transcript;
      return this.answer("stored", session.text);
    }
    if (session && upload.rebuild) {
      // A rebuild replaces whatever is stored, with the permission a replace needs.
      if (
        options.retractSecret === undefined ||
        session.hash !== retractHash(options.retractSecret)
      ) {
        throw new Forbidden("only the machine that uploaded a session may rebuild it");
      }
      this.rebuildSecrets.push(options.retractSecret);
      if (this.dropReplace) return this.answer("dropped", session.text);
      session.text = upload.transcript;
      return this.answer("stored", session.text);
    }
    if (session) {
      if (upload.transcript.startsWith(session.text)) {
        const grew = upload.transcript.length > session.text.length;
        session.text = upload.transcript;
        return this.answer(grew ? "stored" : "unchanged", session.text);
      }
      if (!upload.replace) throw new SessionConflict("does not extend");
      if (
        options.retractSecret === undefined ||
        session.hash !== retractHash(options.retractSecret)
      ) {
        throw new Forbidden("only the machine that uploaded a session may replace it");
      }
      // Model review dropped the replace: the session stays as stored.
      if (this.dropReplace) return this.answer("dropped", session.text);
      session.text = upload.transcript;
      return this.answer("stored", session.text);
    }
    if (upload.transcript.split("\n").filter(Boolean).length < this.minLines) {
      return { status: "filtered", records_total: 0, prefix_sha256: "e", bytes_total: 0 };
    }
    this.sessions.set(upload.session_id, {
      text: upload.transcript,
      ...(upload.retract_hash ? { hash: upload.retract_hash } : {}),
    });
    return this.answer(this.dropFirst ? "dropped" : "stored", upload.transcript);
  }

  async retract(_agent: string, id: string, secret: string): Promise<RetractOutcome> {
    this.retractions.push({ id, secret });
    const next = this.failNext.shift();
    if (next) throw next;
    if (!this.allowRetract) throw new RetractRefused("retract_disabled", "off");
    const session = this.sessions.get(id);
    if (!session) return "absent";
    if (session.gone) return "gone";
    if (session.hash !== retractHash(secret)) throw new RetractRefused("bad_retract_secret", "no");
    session.gone = true;
    return "retracted";
  }
}

let dir: string;
let host: CaptureHost;
let paths: CapturePaths;
let server: FakeServer;
let clock: Date;

const agent: CaptureAgent = {
  name: "fake",
  format: "claude-code",
  encoding: "jsonl",
  chunkable: true,
  hooks: [],
  sweep: [
    {
      root: "~/sessions",
      depths: [1],
      match: (rel) => rel.endsWith(".jsonl"),
    },
  ],
  identify: (_path, head) => {
    const first = head.split("\n")[0];
    if (!first) return null;
    const row = JSON.parse(first) as {
      id: string;
      cwd?: string;
      at?: string;
      parent?: string;
      folders?: string[];
    };
    return {
      session_id: row.id,
      ...(row.cwd ? { cwd: row.cwd } : {}),
      ...(row.folders ? { folders: row.folders } : {}),
      ...(row.at ? { started_at: row.at } : {}),
      ...(row.parent ? { parent_session_id: row.parent } : {}),
    };
  },
  accountIds: () => ({ anthropic: "acct-1" }),
};

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "seshi-uploader-")));
  host = { env: {}, home: dir, platform: process.platform };
  paths = capturePaths(host);
  server = new FakeServer();
  clock = new Date("2026-11-01T00:00:00Z");
  mkdirSync(join(dir, "sessions"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const line = (text: string, id = "s1") => `${JSON.stringify({ id, cwd: dir, text })}\n`;
const transcript = (name = "s1") => join(dir, "sessions", `${name}.jsonl`);

function uploader(options: Partial<UploaderOptions> = {}): Uploader {
  const rules: RulesSnapshot = { rules: DEFAULT_RULES };
  return new Uploader({
    paths,
    host,
    agents: [agent],
    sink: async () => server,
    rules: async () => rules,
    now: () => clock,
    log: () => {},
    git: async () => ({ email: "me@acme.com" }),
    retryBaseMs: 1000,
    // A stale rebuild goes at once unless a test spreads it.
    random: () => 0,
    ...options,
  });
}

/** What a hook would have spooled for session `id`. */
/** A hook's spool entry, seen at `clock`. `spooledAt` names the spool file (the real time by
 * default, as the hook does), which orders entries that share a moment. */
function hooked(id = "s1", path = transcript(id), spooledAt?: Date): void {
  appendSpool(
    paths,
    {
      v: 1,
      kind: "capture",
      at: clock.toISOString(),
      agent: "fake",
      event: "Stop",
      session_id: id,
      transcript_path: path,
      cwd: dir,
    },
    spooledAt,
  );
}

const session = (id = "s1"): SessionState =>
  readState(paths).sessions[`fake:${id}`] as SessionState;

describe("the upload protocol", () => {
  it("names the project after the repository, also from a worktree of it", async () => {
    const main = join(dir, "dosu");
    const worktree = join(main, ".claude", "worktrees", "agent-a1");
    mkdirSync(join(main, ".git", "worktrees", "agent-a1"), { recursive: true });
    writeFileSync(join(main, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(main, ".git", "worktrees", "agent-a1", "commondir"), "../..\n");
    writeFileSync(join(main, ".git", "worktrees", "agent-a1", "HEAD"), "ref: refs/heads/wt\n");
    mkdirSync(worktree, { recursive: true });
    writeFileSync(
      join(worktree, ".git"),
      `gitdir: ${join(main, ".git", "worktrees", "agent-a1")}\n`,
    );
    writeFileSync(transcript(), line("one") + line("two"));
    appendSpool(paths, {
      v: 1,
      kind: "capture",
      at: clock.toISOString(),
      agent: "fake",
      event: "Stop",
      session_id: "s1",
      transcript_path: transcript(),
      cwd: worktree,
    });
    await uploader().pass();
    expect(server.uploads[0]).toMatchObject({ project: "dosu", branch: "wt" });
  });

  it("says where the session ran: its remote without credentials, commit, folder and client", async () => {
    const repo = join(dir, "app");
    const folder = join(repo, "packages", "api");
    const sha = "0123456789abcdef0123456789abcdef01234567";
    mkdirSync(join(repo, ".git", "refs", "heads"), { recursive: true });
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(repo, ".git", "refs", "heads", "main"), `${sha}\n`);
    writeFileSync(
      join(repo, ".git", "config"),
      '[remote "origin"]\n\turl = https://x-access-token:ghs_secret@github.com/acme/app.git\n',
    );
    writeFileSync(transcript(), line("one") + line("two"));
    appendSpool(paths, {
      v: 1,
      kind: "capture",
      at: clock.toISOString(),
      agent: "fake",
      event: "Stop",
      session_id: "s1",
      transcript_path: transcript(),
      cwd: folder,
      harness_version: "2026.11.13-eacade1",
      model: "auto-smart",
    });
    await uploader().pass();
    expect(server.uploads[0]).toMatchObject({
      project: "app",
      branch: "main",
      repo: "github.com/acme/app",
      commit: sha,
      path_in_repo: "packages/api",
      client: `seshi/${VERSION} ${host.platform}-${process.arch}`,
      harness_version: "2026.11.13-eacade1",
      model: "auto-smart",
    });
    expect(JSON.stringify(server.uploads[0])).not.toContain("ghs_secret");
    expect(JSON.stringify({ ...server.uploads[0], transcript: "" })).not.toContain(dir);

    // At the repository's root: no folder. Outside any repository: no repo, commit or folder.
    writeFileSync(transcript("s2"), line("one", "s2") + line("two", "s2"));
    appendSpool(paths, {
      v: 1,
      kind: "capture",
      at: clock.toISOString(),
      agent: "fake",
      event: "Stop",
      session_id: "s2",
      transcript_path: transcript("s2"),
      cwd: repo,
    });
    writeFileSync(transcript("s3"), line("one", "s3") + line("two", "s3"));
    hooked("s3");
    await uploader().pass();
    const s2 = server.uploads.find((u) => u.session_id === "s2");
    const s3 = server.uploads.find((u) => u.session_id === "s3");
    expect(s2).toMatchObject({ repo: "github.com/acme/app", commit: sha });
    expect(s2).not.toHaveProperty("path_in_repo");
    expect(s2).not.toHaveProperty("harness_version");
    for (const key of ["repo", "commit", "path_in_repo"]) expect(s3).not.toHaveProperty(key);
    expect(s3?.client).toMatch(/^seshi\//);
  });

  it("names the commit the hook saw, not the one HEAD moved to before the upload", async () => {
    const repo = join(dir, "app");
    const later = "f".repeat(40);
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(repo, ".git", "HEAD"), `${later}\n`);
    writeFileSync(transcript(), line("one") + line("two"));
    appendSpool(paths, {
      v: 1,
      kind: "capture",
      at: clock.toISOString(),
      agent: "fake",
      event: "Stop",
      session_id: "s1",
      transcript_path: transcript(),
      cwd: repo,
      commit: "a".repeat(40),
    });
    await uploader().pass();
    expect(server.uploads[0]?.commit).toBe("a".repeat(40));
    expect(session().commit).toBe("a".repeat(40));
  });

  it("sends the whole log first, then only new complete lines at the server's offset", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    const first = await uploader().pass();
    expect(first).toMatchObject({ taken: 1, uploaded: 1, queued: 0 });
    expect(server.uploads[0]).toMatchObject({
      format: "claude-code",
      session_id: "s1",
      offset: 0,
      encoding: "jsonl",
      project: basename(dir),
      claims: { git_email: "me@acme.com", account_ids: { anthropic: "acct-1" } },
    });
    const secret = session().secret as string;
    expect(server.uploads[0]?.retract_hash).toBe(retractHash(secret));

    // A partial line is not sent until it is complete.
    appendFileSync(transcript(), `${line("three")}{"id":"s1","te`);
    hooked();
    await uploader().pass();
    expect(server.uploads[1]).toMatchObject({
      offset: Buffer.byteLength(line("one") + line("two")),
      transcript: line("three"),
    });
    expect(server.sessions.get("s1")?.text).toBe(line("one") + line("two") + line("three"));
    // Nothing new: nothing sent.
    await uploader().pass();
    expect(server.uploads).toHaveLength(2);
  });

  it("sends a repo's visibility only when it narrows to owner, never org (X5.10)", async () => {
    // The session's folder is a repo whose committed .seshi/config.toml names a visibility.
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(dir, ".seshi"));
    writeFileSync(join(dir, ".seshi", "config.toml"), 'visibility = "org"\n');
    writeFileSync(transcript("s1"), line("one") + line("two"));
    hooked("s1");
    await uploader().pass();
    expect(server.uploads[0]).toMatchObject({ session_id: "s1", branch: "main" });
    expect(server.uploads[0]).not.toHaveProperty("visibility");

    writeFileSync(join(dir, ".seshi", "config.toml"), 'visibility = "owner"\n');
    writeFileSync(transcript("s2"), line("one", "s2") + line("two", "s2"));
    hooked("s2");
    await uploader().pass();
    expect(server.uploads[1]).toMatchObject({ session_id: "s2", visibility: "owner" });
  });

  it("keeps the secret and marks the session sent before its hash is ever sent", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    const atSend: { secret?: string; sent?: boolean; hash?: string }[] = [];
    const ingest = server.ingest.bind(server);
    server.ingest = async (upload, options) => {
      const stored = session();
      atSend.push({ secret: stored.secret, sent: stored.sent, hash: upload.retract_hash });
      return ingest(upload, options);
    };
    await uploader().pass();
    expect(atSend).toHaveLength(1);
    const [first] = atSend;
    expect(first?.sent).toBe(true);
    expect(first?.hash).toBe(retractHash(first?.secret as string));
  });

  it("sends only a file the agent says is that session's transcript", async () => {
    writeFileSync(join(dir, "id_rsa"), "-----BEGIN KEY-----\n");
    hooked("s1", join(dir, "id_rsa"));
    await uploader().pass();
    expect(server.uploads).toHaveLength(0);
    expect(session().error).toMatchObject({ code: "not_a_transcript", permanent: true });
    writeFileSync(transcript("s5"), line("one") + line("two"));
    hooked("s6", transcript("s5"));
    await uploader().pass();
    expect(server.uploads).toHaveLength(0);
    expect(session("s6").error?.message).toContain("session s1's transcript");
  });

  it("never chunks from another file a later hook names for a stored session", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await uploader().pass();
    expect(session().stored).toBe(true);
    // A payload naming a longer file that is not the transcript: nothing of it past the
    // stored offset may go as a chunk.
    const secret = join(dir, "id_rsa");
    writeFileSync(secret, `-----BEGIN KEY-----\n${"k".repeat(200)}\n-----END KEY-----\n`);
    hooked("s1", secret);
    await uploader().pass();
    expect(server.uploads).toHaveLength(1);
    expect(session().error).toMatchObject({ code: "not_a_transcript", permanent: true });

    // The same session's transcript at a new place goes whole; the server says it extends.
    const moved = join(dir, "sessions", "moved", "s1.jsonl");
    mkdirSync(join(moved, ".."));
    writeFileSync(moved, line("one") + line("two") + line("three"));
    hooked("s1", moved);
    await uploader().pass();
    expect(server.uploads.map((u) => u.offset)).toEqual([0, 0]);
    expect(session()).toMatchObject({ stored: true, sent_path: moved });
    expect(server.sessions.get("s1")?.text).toBe(line("one") + line("two") + line("three"));
  });

  it("keeps a filtered session's whole log until it grows (X4.10)", async () => {
    server.minLines = 3;
    writeFileSync(transcript(), line("one"));
    hooked();
    await uploader().pass();
    expect(session()).toMatchObject({
      stored: false,
      last_status: "filtered",
      held_at_size: Buffer.byteLength(line("one")),
    });
    expect((await uploader().pass()).queued).toBe(0);
    expect(server.uploads).toHaveLength(1);
    appendFileSync(transcript(), line("two") + line("three"));
    await uploader().pass();
    expect(server.uploads.map((u) => u.offset)).toEqual([0, 0]);
    expect(session().stored).toBe(true);
  });

  it("moves past a first envelope review dropped, and sends only what follows it (F3.4)", async () => {
    server.dropFirst = true;
    const first = line("one") + line("two");
    writeFileSync(transcript(), first);
    hooked();
    await uploader().pass();
    expect(session()).toMatchObject({
      stored: true,
      last_status: "dropped",
      file_offset: Buffer.byteLength(first),
      server_offset: Buffer.byteLength(first),
    });
    // Nothing new: nothing sent again.
    await uploader().pass();
    expect(server.uploads).toHaveLength(1);
    appendFileSync(transcript(), line("three"));
    await uploader().pass();
    expect(server.uploads.map((u) => u.offset)).toEqual([0, Buffer.byteLength(first)]);
    expect(server.uploads[1]?.transcript).toBe(line("three"));
  });

  it("sends no further than an agent's log may be cut, whole or not", async () => {
    // An agent whose pieces may end only after a line that says so.
    const mark = '"text":"end"}\n';
    const cutting: CaptureAgent = {
      ...agent,
      chunkOf: (text) => {
        const at = text.lastIndexOf(mark);
        return at === -1 ? "" : text.slice(0, at + mark.length);
      },
    };
    writeFileSync(transcript(), line("one") + line("end") + line("two"));
    hooked();
    await uploader({ agents: [cutting] }).pass();
    expect(server.sessions.get("s1")?.text).toBe(line("one") + line("end"));
    appendFileSync(transcript(), line("end"));
    hooked();
    await uploader({ agents: [cutting] }).pass();
    expect(server.uploads.at(-1)?.transcript).toBe(line("two") + line("end"));
    expect(server.sessions.get("s1")?.text).toBe(
      line("one") + line("end") + line("two") + line("end"),
    );
  });

  it("goes past the cap when an agent's log may not be cut within it", async () => {
    const mark = '"text":"end"}\n';
    const cutting: CaptureAgent = {
      ...agent,
      chunkOf: (text, first) => {
        const at = first ? text.indexOf(mark) : text.lastIndexOf(mark);
        return at === -1 ? "" : text.slice(0, at + mark.length);
      },
    };
    const long = line("x".repeat(250));
    const options = { agents: [cutting], maxChunkBytes: Buffer.byteLength(long) - 10 };
    writeFileSync(transcript(), line("one") + line("end"));
    hooked();
    await uploader(options).pass();
    expect(session().stored).toBe(true);
    // A piece the cap would end before its first line ends, where it may not be cut: it goes as
    // far as the first place it may, not a later one close by.
    const short = (text: string) => `${JSON.stringify({ text })}\n`;
    appendFileSync(transcript(), long + short("end") + short("x") + short("end") + long);
    hooked();
    await uploader(options).pass();
    expect(server.uploads[1]?.transcript).toBe(long + short("end"));
  });

  it.each([
    ["any agent", agent],
    [
      "an agent that cuts its own pieces",
      { ...agent, chunkOf: (text: string) => text.slice(0, text.lastIndexOf("\n") + 1) },
    ],
  ])("ends a piece at its bytes when a line isn't UTF-8, for %s", async (_, which) => {
    // 0xff decodes to U+FFFD, three bytes for one: the next piece must still start after it.
    const bad = Buffer.concat([
      Buffer.from('{"text":"a'),
      Buffer.from([0xff]),
      Buffer.from('b"}\n'),
    ]);
    writeFileSync(transcript(), Buffer.concat([Buffer.from(line("one")), bad]));
    hooked();
    await uploader({ agents: [which] }).pass();
    const size = Buffer.byteLength(line("one")) + bad.length;
    expect(session().file_offset).toBe(size);
    appendFileSync(transcript(), line("two"));
    hooked();
    await uploader({ agents: [which] }).pass();
    expect(server.uploads.at(-1)?.transcript).toBe(line("two"));
    expect(session().file_offset).toBe(size + Buffer.byteLength(line("two")));
  });

  it("sends a transcript whole again when another file takes its place at the same path", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await uploader().pass();
    // Another file, longer, written in its place: not a continuation of what was sent.
    const next = `${transcript()}.next`;
    writeFileSync(next, line("uno") + line("dos") + line("tres"));
    renameSync(next, transcript());
    hooked();
    await uploader().pass();
    expect(server.sessions.get("s1")?.text).toBe(line("uno") + line("dos") + line("tres"));
    expect(server.uploads.at(-1)).toMatchObject({ offset: 0, replace: true });
    // Growing after that is a continuation again.
    appendFileSync(transcript(), line("cuatro"));
    await uploader().pass();
    expect(server.uploads.at(-1)?.offset).toBeGreaterThan(0);
  });

  it("sends a transcript whole again when a file of the same size takes its place", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await uploader().pass();
    // As long as what was sent, so nothing looks new by its size.
    const next = `${transcript()}.next`;
    writeFileSync(next, line("uno") + line("dos"));
    expect(readFileSync(next).length).toBe(readFileSync(transcript()).length);
    renameSync(next, transcript());
    await uploader().pass();
    expect(server.sessions.get("s1")?.text).toBe(line("uno") + line("dos"));
    // Untouched since, it is not read again.
    const before = server.uploads.length;
    await uploader().pass();
    expect(server.uploads).toHaveLength(before);
  });

  it("sends a transcript whole again when a copy that keeps the sent file's modified time takes its place", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    // A whole second, so the copy can be given the very same modified time.
    const at = new Date("2026-10-31T00:00:00Z");
    utimesSync(transcript(), at, at);
    hooked();
    await uploader().pass();
    // Past the file system's clock tick, so the copy's changed time is its own.
    await new Promise((resolve) => setTimeout(resolve, 20));
    // As `cp -p` or a restore from a backup leaves it: the same size and modified time.
    const next = `${transcript()}.next`;
    writeFileSync(next, line("uno") + line("dos"));
    utimesSync(next, at, at);
    renameSync(next, transcript());
    expect(statSync(transcript()).mtimeMs).toBe(at.getTime());
    await uploader().pass();
    expect(server.sessions.get("s1")?.text).toBe(line("uno") + line("dos"));
  });

  it("sends nothing of bytes written over in place between reading them and checking them", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await uploader().pass();
    const sent = Buffer.byteLength(line("one") + line("two"));
    appendFileSync(transcript(), line("three"));
    hooked();
    // Just after the new line is read, the same number of bytes is written over it.
    const other = line("THREE");
    afterRead = (position, length) => {
      if (position !== sent || length !== Buffer.byteLength(line("three"))) return false;
      const fd = openSync(transcript(), "r+");
      try {
        writeSync(fd, other, sent);
      } finally {
        closeSync(fd);
      }
      return true;
    };
    await uploader().pass();
    expect(afterRead).toBeUndefined();
    expect(server.sessions.get("s1")?.text).toBe(line("one") + line("two"));
    // The next pass sends what the file holds now.
    await uploader().pass();
    expect(server.sessions.get("s1")?.text).toBe(line("one") + line("two") + other);
  });

  it("appends nothing from a file that took the transcript's place after it was found pending", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await uploader().pass();
    appendFileSync(transcript(), line("three"));
    hooked();
    // Found pending as the same file; another takes its place just before its bytes are read:
    // at the second look at its head, as the upload is prepared (the first is for its history,
    // before it is found pending).
    const replacement = line("uno") + line("dos") + line("tres") + line("cuatro");
    let swap = true;
    let looks = 0;
    const swapping: CaptureAgent = {
      ...agent,
      identify: (path, head) => {
        if (swap && ++looks === 2) {
          swap = false;
          const next = `${transcript()}.next`;
          writeFileSync(next, replacement);
          renameSync(next, transcript());
        }
        return agent.identify(path, head);
      },
    };
    await uploader({ agents: [swapping] }).pass();
    expect(swap).toBe(false);
    expect(server.sessions.get("s1")?.text).toBe(line("one") + line("two"));
    await uploader({ agents: [swapping] }).pass();
    expect(server.sessions.get("s1")?.text).toBe(replacement);
    expect(server.uploads.at(-1)).toMatchObject({ offset: 0, replace: true });
  });

  it("forgets the last answer when offset_mismatch moves it to the end of the transcript", async () => {
    // Found by the scenario explorer (33): a chunk landed but its answer was lost; the retry was
    // told the server's offset, which is the transcript's end, so nothing more went and no
    // answer replaced the one before: the doctor compared the server with that stale answer.
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await uploader().pass();
    expect(session().shipped?.records).toBe(2);
    const stored = server.sessions.get("s1");
    if (stored) stored.text += line("three");
    appendFileSync(transcript(), line("three"));
    await uploader().pass();
    const size = Buffer.byteLength(line("one") + line("two") + line("three"));
    expect(session()).toMatchObject({ file_offset: size, server_offset: size });
    expect(session().shipped).toBeUndefined();
    // The next answer sets it again.
    appendFileSync(transcript(), line("four"));
    await uploader().pass();
    expect(session().shipped?.records).toBe(4);
  });

  it("resends from where the server says on offset_mismatch, and the whole log when it says 0", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await uploader().pass();
    // The server lost track (a reinstall wiped the state, say): it holds nothing now.
    server.sessions.delete("s1");
    appendFileSync(transcript(), line("three"));
    await uploader().pass();
    expect(server.uploads.map((u) => u.offset)).toEqual([
      0,
      Buffer.byteLength(line("one") + line("two")),
      0,
    ]);
    expect(server.sessions.get("s1")?.text).toBe(line("one") + line("two") + line("three"));
    // The server is ahead of this machine (another uploader sent a line): resend from there.
    const stored = server.sessions.get("s1");
    if (stored) stored.text += line("four");
    appendFileSync(transcript(), line("four") + line("five"));
    await uploader().pass();
    expect(server.sessions.get("s1")?.text.endsWith(line("four") + line("five"))).toBe(true);
    expect(session().file_offset).toBe(session().server_offset);
  });

  it("replaces on conflict only a session this machine stored", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await uploader().pass();
    // The transcript was rewritten from the start (shorter than what was sent).
    writeFileSync(transcript(), line("uno"));
    await uploader().pass();
    expect(server.uploads.at(-1)).toMatchObject({ offset: 0, replace: true });
    expect(server.sessions.get("s1")?.text).toBe(line("uno"));

    // A session someone else stored: a conflict is a refusal, kept until the transcript changes.
    server.sessions.set("s2", { text: "other\n" });
    writeFileSync(transcript("s2"), line("one", "s2") + line("two", "s2"));
    hooked("s2");
    const pass = await uploader().pass();
    expect(pass.failed).toBe(1);
    expect(session("s2").error).toMatchObject({ code: "conflict", permanent: true });
    const before = server.uploads.length;
    await uploader().pass();
    expect(server.uploads).toHaveLength(before);
  });

  it("replaces on conflict a session whose first answer was lost", async () => {
    // Found by the scenario explorer (33): the first upload landed but its answer was lost, so
    // `stored` was never set; the transcript was then compacted shorter, the retry (whole) was
    // a conflict, and the session was refused for good although this machine had stored it.
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    let lose = true;
    const losing: SessionSink = {
      target: server.target,
      ready: () => server.ready(),
      stale: () => server.stale(),
      retract: (agent, id, secret) => server.retract(agent, id, secret),
      async ingest(upload, options) {
        const result = await server.ingest(upload, options);
        if (lose) {
          lose = false;
          throw new TypeError("fetch failed: the connection closed before the response");
        }
        return result;
      },
    };
    await uploader({ sink: async () => losing }).pass();
    expect(server.sessions.get("s1")?.text).toBe(line("one") + line("two"));
    expect(session()).toMatchObject({ sent: true });
    expect(session().stored).toBeUndefined();
    writeFileSync(transcript(), line("uno"));
    clock = new Date(clock.getTime() + 60_000);
    const pass = await uploader().pass();
    expect(pass.failed).toBe(0);
    expect(server.uploads.at(-1)).toMatchObject({ offset: 0, replace: true });
    expect(server.sessions.get("s1")?.text).toBe(line("uno"));
    expect(session()).toMatchObject({ stored: true });

    // Sent before, but another machine's session (another secret): still a refusal for good.
    server.sessions.set("s2", { text: "other\n", hash: "not-ours" });
    writeFileSync(transcript("s2"), line("one", "s2") + line("two", "s2"));
    hooked("s2");
    await uploader().pass();
    appendFileSync(transcript("s2"), line("three", "s2"));
    await uploader().pass();
    expect(server.uploads.at(-1)).toMatchObject({ session_id: "s2", replace: true });
    expect(session("s2").error).toMatchObject({ permanent: true });
    expect(server.sessions.get("s2")?.text).toBe("other\n");
  });

  it("replaces again after review dropped a replace, never chunking onto the kept session", async () => {
    // Review finding: a dropped replace left the server holding the old session, and the next
    // chunk of this log went at the server's offset, splicing it onto that session.
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await uploader().pass();
    writeFileSync(transcript(), line("uno"));
    server.dropReplace = true;
    await uploader().pass();
    expect(server.uploads.at(-1)).toMatchObject({ offset: 0, replace: true });
    expect(server.sessions.get("s1")?.text).toBe(line("one") + line("two"));
    expect(session().replace_next).toBe(true);
    // Nothing more until the transcript grows.
    const sent = server.uploads.length;
    await uploader().pass();
    expect(server.uploads).toHaveLength(sent);
    server.dropReplace = false;
    appendFileSync(transcript(), line("dos"));
    await uploader().pass();
    expect(server.uploads.at(-1)).toMatchObject({ offset: 0, replace: true });
    expect(server.sessions.get("s1")?.text).toBe(line("uno") + line("dos"));
    expect(session().replace_next).toBeUndefined();
    // Then chunks as usual.
    appendFileSync(transcript(), line("tres"));
    await uploader().pass();
    expect(server.uploads.at(-1)?.offset).toBe(Buffer.byteLength(line("uno") + line("dos")));
    expect(server.sessions.get("s1")?.text).toBe(line("uno") + line("dos") + line("tres"));
  });

  it("treats forbidden and 422 as permanent, the network and 5xx as worth retrying", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    server.failNext = [new Forbidden("verified session")];
    await uploader().pass();
    expect(session().error).toMatchObject({ code: "forbidden", permanent: true });

    writeFileSync(transcript("s3"), line("one", "s3") + line("two", "s3"));
    hooked("s3");
    server.failNext = [new SessionRejected("too_large", "big")];
    await uploader().pass();
    expect(session("s3").error).toMatchObject({ code: "too_large", permanent: true });

    writeFileSync(transcript("s4"), line("one", "s4") + line("two", "s4"));
    hooked("s4");
    server.failNext = [new ServerError(503, "unavailable", "down")];
    await uploader().pass();
    expect(session("s4")).toMatchObject({ failures: 1, error: { permanent: false } });
    expect(session("s4").next_attempt_at).toBe(new Date(clock.getTime() + 1000).toISOString());
    // Not before its time; then it goes.
    await uploader().pass();
    expect(server.sessions.has("s4")).toBe(false);
    clock = new Date(clock.getTime() + 2000);
    await uploader().pass();
    expect(server.sessions.has("s4")).toBe(true);
    expect(session("s4").error).toBeUndefined();
  });

  it("waits the server's Retry-After when it is busy, and sends no more that pass", async () => {
    for (const id of ["b1", "b2", "b3"]) {
      writeFileSync(transcript(id), line("one", id) + line("two", id));
      hooked(id);
    }
    server.failNext = [new ServerError(429, "ingest_busy", "busy", undefined, 30_000)];
    expect((await uploader().pass()).busyMs).toBe(30_000);
    // One upload was sent and refused; the other two wait for the next pass.
    expect(server.uploads).toHaveLength(1);
    const refused = server.uploads[0]?.session_id as string;
    expect(session(refused)).toMatchObject({ error: { code: "busy", permanent: false } });
    // Busy is not a failure: the backoff does not grow.
    expect(session(refused).failures).toBeUndefined();
    // 30 s, not the 1 s backoff.
    expect(session(refused).next_attempt_at).toBe(new Date(clock.getTime() + 30_000).toISOString());
    await uploader().pass();
    expect(server.uploads).toHaveLength(3);
    expect(server.sessions.has(refused)).toBe(false);
    clock = new Date(clock.getTime() + 30_000);
    await uploader().pass();
    expect(server.sessions.has(refused)).toBe(true);
  });

  it("dates a nonempty queue once, through backoff and new work, until it drains", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    server.failNext = [new StoreError("down"), new StoreError("down"), new StoreError("down")];
    const since = clock.toISOString();
    await uploader().pass();
    expect(readState(paths).uploader).toMatchObject({ queued: 1, queued_since: since });

    // An idle poll in backoff need not rewrite the state.
    clock = new Date(clock.getTime() + 500);
    await uploader().pass();
    expect(readState(paths).uploader).toMatchObject({ last_run: since, queued_since: since });

    clock = new Date(clock.getTime() + 1000);
    writeFileSync(transcript("s2"), line("one", "s2") + line("two", "s2"));
    hooked("s2");
    await uploader().pass();
    expect(readState(paths).uploader).toMatchObject({
      last_run: clock.toISOString(),
      queued: 2,
      queued_since: since,
    });

    clock = new Date(clock.getTime() + 2000);
    expect((await uploader().pass()).queued).toBe(0);
    expect(readState(paths).uploader).not.toHaveProperty("queued_since");
  });

  it("dates the queue from when a hook spooled its entry, not when the pass took it", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    const spooled = new Date(clock.getTime() - 4 * 60_000);
    hooked("s1", transcript(), spooled);
    server.failNext = [new StoreError("down")];
    await uploader().pass();
    expect(readState(paths).uploader).toMatchObject({
      queued: 1,
      queued_since: spooled.toISOString(),
    });
  });

  it("starts the clock for older state on the next pass, even when nothing changed", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    server.failNext = [new StoreError("down")];
    await uploader().pass();
    await updateState(paths, (state) => {
      delete state.uploader?.queued_since;
    });
    clock = new Date(clock.getTime() + 500);
    await uploader().pass();
    expect(readState(paths).uploader).toMatchObject({
      queued: 1,
      queued_since: clock.toISOString(),
    });
  });

  it("says upload failing after three failing passes in a row, and clears it on success", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    for (let i = 0; i < 3; i++) {
      server.failNext = [new StoreError("cannot reach")];
      await uploader().pass();
      clock = new Date(clock.getTime() + 10 * 60_000);
    }
    expect(readState(paths).problems?.upload?.message).toBe("cannot reach");
    await uploader().pass();
    expect(readState(paths).problems).toBeUndefined();
  });

  it("stops at a sign-in, says so, and drops it once there is a credential", async () => {
    server.signedIn = false;
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    const pass = await uploader().pass();
    expect(pass.signIn).toBe("not signed in");
    expect(readState(paths).problems?.sign_in?.message).toBe("not signed in");
    expect(pass.queued).toBe(1);
    server.signedIn = true;
    // Nothing waiting now (say the transcript is gone for this pass): ready() still clears it.
    await updateState(paths, (s) => {
      delete (s.sessions["fake:s1"] as SessionState).path;
    });
    rmSync(transcript());
    await uploader().pass();
    expect(readState(paths).problems).toBeUndefined();
  });

  it("retracts before it uploads anything in a pass", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await uploader().pass();
    await updateState(paths, (s) => {
      const off = s.sessions["fake:s1"] as SessionState;
      off.toggle = "off";
      off.retract = "pending";
    });
    writeFileSync(transcript("s2"), line("one", "s2") + line("two", "s2"));
    hooked("s2");
    const calls: string[] = [];
    const ingest = server.ingest.bind(server);
    const retract = server.retract.bind(server);
    server.ingest = async (upload, options) => {
      calls.push(`ingest ${upload.session_id}`);
      return ingest(upload, options);
    };
    server.retract = async (format, id, secret) => {
      calls.push(`retract ${id}`);
      return retract(format, id, secret);
    };
    await uploader().pass();
    expect(calls).toEqual(["retract s1", "ingest s2"]);
  });

  it("lets an upload clear a sign-in problem without asking for the credential first", async () => {
    server.signedIn = false;
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await uploader().pass();
    expect(readState(paths).problems?.sign_in?.message).toBe("not signed in");
    server.signedIn = true;
    let asked = 0;
    const ready = server.ready.bind(server);
    server.ready = async () => {
      asked++;
      return ready();
    };
    const pass = await uploader().pass();
    expect(pass.uploaded).toBe(1);
    expect(asked).toBe(0);
    expect(readState(paths).problems).toBeUndefined();
  });

  it("asks nothing about stale sessions while a sign-in is needed", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await uploader().pass();
    expect(server.staleCalls).toBe(1);
    await updateState(paths, (s) => {
      s.problems = { sign_in: { message: "not signed in", at: clock.toISOString() } };
    });
    server.signedIn = false;
    clock = new Date(clock.getTime() + 2 * 3600 * 1000);
    const pass = await uploader().pass();
    expect(pass.signIn).toBe("not signed in");
    expect(server.staleCalls).toBe(1);
  });

  it("sends a long tail in chunks of at most maxChunkBytes", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await uploader().pass();
    appendFileSync(transcript(), line("three") + line("four") + line("five"));
    await uploader({ maxChunkBytes: 60 }).pass();
    expect(server.uploads.slice(1).map((u) => u.transcript)).toEqual([
      line("three"),
      line("four"),
      line("five"),
    ]);
  });

  it("sends a long log's first upload in pieces too, in one pass: offset 0, then chunks", async () => {
    const lines = ["one", "two", "three", "four"].map((t) => line(t));
    writeFileSync(transcript(), lines.join(""));
    hooked();
    server.minLines = 1;
    await uploader({ maxChunkBytes: 60 }).pass();
    let offset = 0;
    expect(server.uploads.map((u) => [u.offset, u.transcript])).toEqual(
      lines.map((text) => {
        const at = offset;
        offset += Buffer.byteLength(text);
        return [at, text];
      }),
    );
    expect(server.sessions.get("s1")?.text).toBe(lines.join(""));
    expect(session()).toMatchObject({ stored: true, file_offset: offset, server_offset: offset });
  });

  it("sends a log whole, as it grew, once the server filtered its first piece", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    // The server takes no session of fewer than two lines: the one-line first piece is filtered.
    await uploader({ maxChunkBytes: 60 }).pass();
    expect(server.uploads.map((u) => u.transcript)).toEqual([line("one")]);
    expect(session()).toMatchObject({ stored: false });
    appendFileSync(transcript(), line("three"));
    hooked();
    await uploader({ maxChunkBytes: 60 }).pass();
    const all = line("one") + line("two") + line("three");
    expect(server.uploads.slice(1).map((u) => [u.offset, u.transcript])).toEqual([[0, all]]);
    expect(server.sessions.get("s1")?.text).toBe(all);
  });

  it("sends the whole log once a filtered first piece's log is judged whole, without growing", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await uploader({ maxChunkBytes: 60 }).pass();
    expect(session()).toMatchObject({ stored: false });
    // The next pass sends the whole log for the filter, though the file did not grow.
    await uploader({ maxChunkBytes: 60 }).pass();
    const all = line("one") + line("two");
    expect(server.uploads.map((u) => [u.offset, u.transcript])).toEqual([
      [0, line("one")],
      [0, all],
    ]);
    expect(server.sessions.get("s1")?.text).toBe(all);
  });

  it("sends a log whole when the server holds more of it than a first piece", async () => {
    const all = line("one") + line("two") + line("three");
    // Stored before this machine's state was lost.
    server.sessions.set("s1", { text: all });
    writeFileSync(transcript(), all);
    hooked();
    server.minLines = 1;
    await uploader({ maxChunkBytes: 60 }).pass();
    expect(server.uploads.map((u) => [u.offset, u.transcript])).toEqual([
      [0, line("one")],
      [0, all],
    ]);
    expect(server.sessions.get("s1")?.text).toBe(all);
    const end = Buffer.byteLength(all);
    expect(session()).toMatchObject({ stored: true, file_offset: end, server_offset: end });
  });

  it("sends a replace whole, and stops when review drops it", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await uploader().pass();
    // The log rewritten: it no longer extends what the server holds.
    writeFileSync(transcript(), line("uno") + line("two") + line("three"));
    hooked();
    server.dropReplace = true;
    await uploader({ maxChunkBytes: 60 }).pass();
    const replaces = server.uploads.filter((u) => u.replace);
    expect(replaces.map((u) => u.transcript)).toEqual([line("uno") + line("two") + line("three")]);
    expect(server.sessions.get("s1")?.text).toBe(line("one") + line("two"));
  });

  it("sends a log whole when its agent's log cannot be sent in chunks", async () => {
    const whole: CaptureAgent = { ...agent, chunkable: false };
    const all = line("one") + line("two") + line("three");
    writeFileSync(transcript(), all);
    hooked();
    await uploader({ agents: [whole], maxChunkBytes: 60 }).pass();
    expect(server.uploads.map((u) => [u.offset, u.transcript])).toEqual([[0, all]]);
  });

  it("passes every piece through the pre-redaction seam (F2.4)", async () => {
    const preRedact: PreRedactor = {
      redact: ({ text, carried }) => ({
        text: text.replace(/secret/g, "[REDACTED]"),
        carried: { n: ((carried?.n as number) ?? 0) + 1 },
      }),
    };
    writeFileSync(transcript(), line("my secret") + line("two"));
    hooked();
    await uploader({ preRedact }).pass();
    expect(server.uploads[0]?.transcript).toContain("[REDACTED]");
    expect(session()).toMatchObject({ aligned: false, carried: { n: 1 } });
    appendFileSync(transcript(), line("three secret"));
    await uploader({ preRedact }).pass();
    // A redacted length no longer maps back to the file: the chunk still goes at the server's
    // offset, and carries the last piece's state.
    expect(server.uploads[1]).toMatchObject({
      offset: (session().server_offset ?? 0) - Buffer.byteLength(line("three [REDACTED]")),
    });
    expect(server.sessions.get("s1")?.text).not.toContain("secret");
    expect(session().carried).toEqual({ n: 2 });
  });
  it("never reads a server offset as a file offset after a length-changing piece's answer is lost (33, seed 62372)", async () => {
    // Redaction that lengthens a line: the first piece keeps its length, the second does not.
    const preRedact: PreRedactor = {
      redact: ({ text }) => ({ text: text.replace(/secret/g, "[REDACTED]") }),
    };
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await uploader({ preRedact }).pass();
    expect(session().aligned).toBe(true);
    // The server stores the next piece, and its answer is lost on the way back.
    const ingest = server.ingest.bind(server);
    let lose = true;
    server.ingest = async (upload, options) => {
      const answer = await ingest(upload, options);
      if (lose) {
        lose = false;
        throw new Error("connection reset after the server answered");
      }
      return answer;
    };
    appendFileSync(transcript(), line("three secret"));
    hooked();
    await uploader({ preRedact }).pass();
    expect(session().aligned).toBe(false);
    // The log grows before the retry; the server answers offset_mismatch at its own length.
    appendFileSync(transcript(), line("four"));
    hooked();
    clock = new Date(clock.getTime() + 60 * 60_000);
    await uploader({ preRedact }).pass();
    const whole = (line("one") + line("two") + line("three secret") + line("four")).replace(
      /secret/g,
      "[REDACTED]",
    );
    // Every line arrived whole: nothing was cut at a mapped-back offset.
    expect(server.sessions.get("s1")?.text).toBe(whole);
  });
});

describe("the rules apply to the uploader too (F9.3)", () => {
  it("sends nothing of a session turned off or while paused", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await updateState(paths, (s) => {
      s.paused = { at: clock.toISOString() };
    });
    await uploader().pass();
    expect(server.uploads).toHaveLength(0);
    await updateState(paths, (s) => {
      delete s.paused;
      (s.sessions["fake:s1"] as SessionState).toggle = "off";
    });
    await uploader().pass();
    expect(server.uploads).toHaveLength(0);
  });

  it("sends nothing more of a session once it was seen in a repo that turns capture off", async () => {
    const repoAt = (name: string, config?: string) => {
      mkdirSync(join(dir, name, ".git"), { recursive: true });
      if (config) {
        mkdirSync(join(dir, name, ".seshi"));
        writeFileSync(join(dir, name, ".seshi", "config.toml"), config);
      }
      return join(dir, name);
    };
    const a = repoAt("a");
    const b = repoAt("b", "capture = false\n");
    // Each entry spooled a millisecond after the last, so the spool reads them in the order
    // written (two in one millisecond are ordered by a random suffix).
    let spooled = Date.parse("2026-11-01T00:00:00Z");
    const entry = (kind: "capture" | "seen", id: string, cwd: string) =>
      appendSpool(
        paths,
        {
          v: 1,
          kind,
          at: clock.toISOString(),
          agent: "fake",
          session_id: id,
          transcript_path: transcript(id),
          cwd,
          ...(kind === "capture" ? { event: "Stop" } : {}),
        } as Parameters<typeof appendSpool>[1],
        new Date(spooled++),
      );

    // Lines as the agent writes them, saying the folder each was written in.
    const lineIn = (cwd: string, text: string, id = "s1") =>
      `${JSON.stringify({ id, cwd, text })}\n`;
    // Started in A and uploaded, then it works in B: the uploader stops sending its new bytes.
    writeFileSync(transcript("s1"), lineIn(a, "one") + lineIn(a, "two"));
    entry("capture", "s1", a);
    await uploader().pass();
    expect(server.uploads).toHaveLength(1);
    appendFileSync(transcript("s1"), lineIn(b, "secret B work"));
    entry("seen", "s1", b);
    const pass = await uploader().pass();
    expect(server.uploads).toHaveLength(1);
    expect(pass.queued).toBe(0);
    expect(session("s1")).toMatchObject({ cwd: b, folders: [a, b] });

    // Started in B (skipped), then a hook in A: the whole log, B's work in it, is not sent.
    writeFileSync(transcript("s2"), lineIn(b, "secret B work", "s2") + lineIn(a, "two", "s2"));
    entry("seen", "s2", b);
    entry("capture", "s2", a);
    await uploader().pass();
    expect(server.uploads).toHaveLength(1);
    expect(session("s2")).toMatchObject({ cwd: a, folders: [b, a] });
  });

  it("sends nothing of a subagent whose parent is turned off, by hook or sweep", async () => {
    await updateState(paths, (s) => {
      s.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
      s.sessions["fake:main1"] = {
        agent: "fake",
        session_id: "main1",
        first_seen: "x",
        toggle: "off",
      };
    });
    const sub = (id: string) =>
      `${JSON.stringify({ id, cwd: dir, parent: "main1" })}\n${JSON.stringify({ id })}\n`;
    // Spooled before the parent was turned off (or by an older hook): the uploader holds it.
    writeFileSync(transcript("agent-a"), sub("agent-a"));
    appendSpool(paths, {
      v: 1,
      kind: "capture",
      at: clock.toISOString(),
      agent: "fake",
      event: "SubagentStop",
      session_id: "agent-a",
      transcript_path: transcript("agent-a"),
      cwd: dir,
      parent_session_id: "main1",
    });
    // Found only by the sweep.
    writeFileSync(transcript("agent-b"), sub("agent-b"));
    const pass = await uploader().pass({ sweep: true });
    expect(server.uploads).toHaveLength(0);
    expect(pass.queued).toBe(0);
    expect(Object.keys(readState(paths).sessions).sort()).toEqual(["fake:agent-a", "fake:main1"]);

    // Its own toggle wins over the parent's.
    await updateState(paths, (s) => {
      (s.sessions["fake:agent-a"] as SessionState).toggle = "on";
    });
    await uploader().pass();
    expect(server.uploads.map((u) => u.session_id)).toEqual(["agent-a"]);
  });

  it("sends nothing of a subagent whose parent worked in an excluded repo, by hook or sweep", async () => {
    // The parent visited excluded repo A, then cd'd to B and started subagents there.
    mkdirSync(join(dir, "a", ".git"), { recursive: true });
    mkdirSync(join(dir, "a", ".seshi"));
    writeFileSync(join(dir, "a", ".seshi", "config.toml"), "capture = false\n");
    const b = join(dir, "b");
    mkdirSync(join(b, ".git"), { recursive: true });
    await updateState(paths, (s) => {
      s.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
      s.sessions["fake:main1"] = {
        agent: "fake",
        session_id: "main1",
        first_seen: "x",
        cwd: b,
        folders: [join(dir, "a"), b],
      };
    });
    const sub = (id: string) =>
      `${JSON.stringify({ id, cwd: b, parent: "main1" })}\n${JSON.stringify({ id })}\n`;
    // Spooled by a hook that did not know (or an older one): the uploader holds it.
    writeFileSync(transcript("agent-a"), sub("agent-a"));
    appendSpool(paths, {
      v: 1,
      kind: "capture",
      at: clock.toISOString(),
      agent: "fake",
      event: "SubagentStop",
      session_id: "agent-a",
      transcript_path: transcript("agent-a"),
      cwd: b,
      parent_session_id: "main1",
    });
    // Found only by the sweep.
    writeFileSync(transcript("agent-b"), sub("agent-b"));
    const pass = await uploader().pass({ sweep: true });
    expect(server.uploads).toHaveLength(0);
    expect(pass.queued).toBe(0);
    // Recorded as left out (its folder is a repo), never sent.
    expect(session("agent-b")).toMatchObject({ left_out: clock.toISOString() });
    expect(session("agent-b").sent).toBeUndefined();
  });
});

/** A server that serves the org's capture rules (`GET /v1/capture/rules`). */
class ListingServer extends FakeServer {
  /** The list it serves; `null`: a server older than the route (404). */
  list: string[] | null = [];
  /** The tool-call redaction list it serves; undefined: a server older than that list. */
  redact: string[] | undefined;
  /** How many fetches fail first (the server unreachable). */
  rulesFail = 0;
  readonly rulesAsked: (string | undefined)[] = [];

  async captureRules(etag?: string): Promise<CaptureRulesAnswer> {
    this.rulesAsked.push(etag);
    if (this.rulesFail > 0) {
      this.rulesFail--;
      throw new ServerError(503, "unavailable", "the server is down");
    }
    if (this.list === null) return "none";
    const current = `"${createHash("sha256")
      .update(JSON.stringify([this.list, this.redact]))
      .digest("hex")}"`;
    if (etag === current) return "unchanged";
    return {
      exclude: [...this.list],
      ...(this.redact ? { redact_tool_calls: [...this.redact] } : {}),
      etag: current,
    };
  }
}

describe("the server's exclude list (GET /v1/capture/rules)", () => {
  let listing: ListingServer;
  /** This machine's own capture.exclude. */
  let local: string[];
  beforeEach(() => {
    listing = new ListingServer();
    server = listing;
    local = [];
  });

  /** An uploader whose rules are this machine's list and the server's copy, as `captureRules`
   * gives them. */
  const listed = (options: Partial<UploaderOptions> = {}) =>
    uploader({
      rules: async () =>
        withServerLists(
          {
            rules: {
              ...DEFAULT_RULES,
              exclude: local.map((e) => excludeRule(e, dir)).filter((r) => r !== undefined),
            },
          },
          paths,
          dir,
        ),
      ...options,
    });

  /** A session `id` in folder `name` (made under the test's home), seen by a hook. */
  function sessionIn(id: string, name: string, lines = ["one", "two"]): string {
    const cwd = join(dir, name);
    mkdirSync(cwd, { recursive: true });
    writeFileSync(
      transcript(id),
      lines.map((text) => `${JSON.stringify({ id, cwd, text })}\n`).join(""),
    );
    appendSpool(paths, {
      v: 1,
      kind: "capture",
      at: clock.toISOString(),
      agent: "fake",
      event: "Stop",
      session_id: id,
      transcript_path: transcript(id),
      cwd,
    });
    return cwd;
  }

  const uploaded = () => [...new Set(server.uploads.map((u) => u.session_id))].sort();

  it("holds uploads to a server that serves a list until this machine has a copy of it", async () => {
    sessionIn("s1", "app");
    listing.rulesFail = 2;
    const up = listed();
    const first = await up.pass();
    expect(server.uploads).toEqual([]);
    expect(first.retrying).toBe(1);
    expect(readOrgRules(paths)).toBeUndefined();
    // Said at once: nothing goes until it clears.
    expect(readState(paths).problems?.upload?.message).toContain("wait for its capture rules");
    // Asked again only after a backoff, not on every pass.
    await up.pass();
    expect(listing.rulesAsked).toHaveLength(1);
    clock = new Date(clock.getTime() + 1500);
    await up.pass();
    expect(server.uploads).toEqual([]);
    clock = new Date(clock.getTime() + 5000);
    const sent = await up.pass();
    expect(sent.uploaded).toBe(1);
    expect(readState(paths).problems?.upload).toBeUndefined();
    expect(readOrgRules(paths)).toMatchObject({ server: "https://seshi.test", exclude: [] });
  });

  it("applies the server's list with this machine's own: either one keeps a session here", async () => {
    // The server excludes a folder and a repository (named by its remote, in another form).
    listing.list = [join(dir, "clients"), "github.com/Acme/Payroll"];
    local = [join(dir, "mine")];
    sessionIn("s-client", "clients/x");
    sessionIn("s-mine", "mine");
    sessionIn("s-app", "app");
    const payroll = sessionIn("s-payroll", "payroll");
    mkdirSync(join(payroll, ".git"));
    writeFileSync(join(payroll, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(
      join(payroll, ".git", "config"),
      '[remote "origin"]\n\turl = git@github.com:acme/payroll.git\n',
    );
    await listed().pass();
    expect(uploaded()).toEqual(["s-app"]);
    const copy = readOrgRules(paths);
    expect(copy?.exclude).toEqual([join(dir, "clients"), "github.com/Acme/Payroll"]);
    expect(copy?.etag).toMatch(/^"/);
  });

  it("keeps using its copy when a later fetch fails", async () => {
    listing.list = [join(dir, "clients")];
    sessionIn("s-app", "app");
    const up = listed({ orgRulesRefreshMs: 60_000 });
    await up.pass();
    expect(uploaded()).toEqual(["s-app"]);

    listing.rulesFail = 5;
    clock = new Date(clock.getTime() + 120_000);
    sessionIn("s-client", "clients/x");
    sessionIn("s-other", "other");
    await up.pass();
    expect(listing.rulesAsked.length).toBeGreaterThan(1);
    expect(uploaded()).toEqual(["s-app", "s-other"]);
    // A new uploader (the next run) uses the copy on disk too.
    clock = new Date(clock.getTime() + 120_000);
    sessionIn("s-client2", "clients/y");
    await listed().pass();
    expect(uploaded()).toEqual(["s-app", "s-other"]);
  });

  it("asks with its copy's ETag, and takes a changed list at once", async () => {
    sessionIn("s1", "clients/x", ["one", "two"]);
    const up = listed({ orgRulesRefreshMs: 60_000 });
    await up.pass();
    expect(uploaded()).toEqual(["s1"]);
    const etag = readOrgRules(paths)?.etag;

    // Unchanged: asked with the ETag, nothing new written.
    clock = new Date(clock.getTime() + 120_000);
    appendFileSync(transcript("s1"), `${JSON.stringify({ id: "s1", text: "three" })}\n`);
    hooked("s1", transcript("s1"));
    await up.pass();
    expect(listing.rulesAsked.at(-1)).toBe(etag);
    expect(server.uploads).toHaveLength(2);

    // The admin adds the folder: the next pass sends nothing more of the session.
    listing.list = [join(dir, "clients")];
    clock = new Date(clock.getTime() + 120_000);
    appendFileSync(transcript("s1"), `${JSON.stringify({ id: "s1", text: "four" })}\n`);
    hooked("s1", transcript("s1"));
    await up.pass();
    expect(server.uploads).toHaveLength(2);
  });

  it("fetches again at once when its copy is gone, rather than wait with no reason", async () => {
    sessionIn("s1", "app");
    const up = listed({ orgRulesRefreshMs: 60_000 });
    await up.pass();
    expect(uploaded()).toEqual(["s1"]);
    rmSync(paths.orgRules);
    sessionIn("s2", "app2");
    await up.pass();
    expect(listing.rulesAsked).toHaveLength(2);
    expect(uploaded()).toEqual(["s1", "s2"]);
  });

  it("holds uploads, saying why, while its copy cannot be written", async () => {
    sessionIn("s1", "app");
    // A folder where the copy goes: the write fails.
    mkdirSync(paths.orgRules, { recursive: true });
    const lines: string[] = [];
    const up = listed({ log: (l) => lines.push(l) });
    const held = await up.pass();
    expect(server.uploads).toEqual([]);
    expect(held.retrying).toBe(1);
    expect(lines.join("\n")).toContain(`cannot write ${paths.orgRules}`);
    expect(readState(paths).uploader?.failures).toBe(1);
    // Still held on the next pass, without asking again before the backoff.
    await up.pass();
    expect(listing.rulesAsked).toHaveLength(1);
    expect(server.uploads).toEqual([]);

    rmSync(paths.orgRules, { recursive: true });
    clock = new Date(clock.getTime() + 60_000);
    expect((await up.pass()).uploaded).toBe(1);
  });

  it("holds uploads while a changed list cannot replace the copy it has", async () => {
    sessionIn("s1", "app");
    const up = listed({ orgRulesRefreshMs: 60_000 });
    await up.pass();
    expect(uploaded()).toEqual(["s1"]);
    // The admin lists a folder; this machine cannot write its copy over.
    listing.list = [join(dir, "clients")];
    const copy = readFileSync(paths.orgRules, "utf8");
    rmSync(paths.orgRules);
    mkdirSync(paths.orgRules);
    clock = new Date(clock.getTime() + 120_000);
    sessionIn("s-client", "clients/x");
    await up.pass();
    expect(uploaded()).toEqual(["s1"]);
    // The old copy back on disk is not the server's list: still held.
    rmSync(paths.orgRules, { recursive: true });
    writeFileSync(paths.orgRules, copy);
    await up.pass();
    expect(uploaded()).toEqual(["s1"]);
    // Once it can write, the new list applies.
    clock = new Date(clock.getTime() + 120_000);
    await up.pass();
    expect(uploaded()).toEqual(["s1"]);
    expect(readOrgRules(paths)?.exclude).toEqual([join(dir, "clients")]);
    sessionIn("s-app", "app3");
    await up.pass();
    expect(uploaded()).toEqual(["s-app", "s1"]);
  });

  it("takes a 304 to a request with no copy as no answer, never as no list", async () => {
    listing.list = [join(dir, "clients")];
    listing.captureRules = async (etag?: string) => {
      listing.rulesAsked.push(etag);
      return "unchanged";
    };
    sessionIn("s-client", "clients/x");
    const held = await listed().pass();
    expect(held.retrying).toBe(1);
    expect(server.uploads).toEqual([]);
    expect(readOrgRules(paths)).toBeUndefined();
  });

  it("keeps the list read for this machine with its copy", async () => {
    listing.list = ["~/clients", "acme/app"];
    sessionIn("s1", "app");
    await listed().pass();
    expect(readOrgRules(paths)?.compiled).toEqual({
      home: dir,
      rules: [
        { entry: "~/clients", path: join(dir, "clients") },
        { entry: "acme/app", repo: "acme/app" },
      ],
      redact: [],
    });
  });

  it("uploads as before to an older server without the route", async () => {
    listing.list = null;
    sessionIn("s1", "app");
    await listed().pass();
    expect(uploaded()).toEqual(["s1"]);
    expect(readOrgRules(paths)).toMatchObject({ exclude: null });
    // It has its answer for this server: a later failure holds nothing.
    listing.rulesFail = 5;
    clock = new Date(clock.getTime() + 10 * 60_000);
    sessionIn("s2", "app2");
    await listed().pass();
    expect(uploaded()).toEqual(["s1", "s2"]);
  });

  it("does not take another server's copy as this server's", async () => {
    listing.list = [];
    sessionIn("s1", "app");
    await listed().pass();
    expect(uploaded()).toEqual(["s1"]);
    // The machine signs in to another server, which cannot be reached yet.
    const other = new ListingServer();
    Object.defineProperty(other, "target", { value: "https://other.test" });
    other.rulesFail = 1;
    server = other;
    sessionIn("s2", "app2");
    await listed().pass();
    expect(other.uploads).toEqual([]);
  });

  it("keeps a session an entry excluded off for good, when its folder or the list changes", async () => {
    listing.list = ["acme/payroll"];
    const app = sessionIn("s-pay", "app");
    mkdirSync(join(app, ".git"));
    writeFileSync(join(app, ".git", "HEAD"), "ref: refs/heads/main\n");
    const remote = (url: string) =>
      writeFileSync(join(app, ".git", "config"), `[remote "origin"]\n\turl = ${url}\n`);
    remote("git@github.com:Acme/Payroll.git");
    const up = listed({ orgRulesRefreshMs: 60_000 });
    await up.pass();
    expect(server.uploads).toEqual([]);
    expect(session("s-pay").excluded).toMatchObject({
      entry: "acme/payroll",
      from: "server",
      message: expect.stringContaining("the org excludes acme/payroll"),
    });
    expect(sessionWord(session("s-pay"))).toBe("excluded");

    // The folder now points at another repository: the session stays off, a new one goes.
    remote("https://github.com/acme/billing.git");
    appendFileSync(transcript("s-pay"), `${JSON.stringify({ id: "s-pay", text: "more" })}\n`);
    hooked("s-pay", transcript("s-pay"));
    sessionIn("s-bill", "app");
    await up.pass();
    expect(uploaded()).toEqual(["s-bill"]);

    // The entry goes from the list: still off.
    listing.list = [];
    clock = new Date(clock.getTime() + 120_000);
    await up.pass();
    expect(uploaded()).toEqual(["s-bill"]);
  });

  it("records the entry a hook found, from its spool entry", async () => {
    writeFileSync(transcript("s1"), line("one") + line("two"));
    appendSpool(paths, {
      v: 1,
      kind: "seen",
      at: clock.toISOString(),
      agent: "fake",
      session_id: "s1",
      cwd: dir,
      transcript_path: transcript("s1"),
      excluded: { entry: "~/x", from: "config", reason: "the org excludes ~/x (capture.exclude)" },
    });
    await listed().pass();
    expect(session("s1").excluded).toEqual({
      at: clock.toISOString(),
      entry: "~/x",
      from: "config",
      message: "the org excludes ~/x (capture.exclude)",
    });
    expect(server.uploads).toEqual([]);
  });

  it("records a session only the sweep found in an excluded folder, and never sends it later", async () => {
    await updateState(paths, (st) => {
      st.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
    });
    local = [join(dir, "clients")];
    mkdirSync(join(dir, "clients"));
    writeFileSync(
      transcript("swept"),
      `${JSON.stringify({ id: "swept", cwd: join(dir, "clients") })}\n${line("two", "swept")}`,
    );
    await listed().pass({ sweep: true });
    expect(session("swept").excluded).toMatchObject({
      entry: join(dir, "clients"),
      from: "config",
    });
    local = [];
    await listed().pass({ sweep: true });
    expect(server.uploads).toEqual([]);
  });

  it("records the exclusion of a known chat only its agent's store holds, and never sends it later", async () => {
    const clients = join(dir, "clients");
    mkdirSync(clients);
    await updateState(paths, (st) => {
      st.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
      // Known from the agent's store only, left out before the entry was listed.
      st.sessions["fake:db1"] = {
        agent: "fake",
        session_id: "db1",
        first_seen: clock.toISOString(),
        cwd: clients,
        left_out: clock.toISOString(),
      };
    });
    const text = `${JSON.stringify({ id: "db1", cwd: clients })}\n${line("two", "db1")}`;
    const store: CaptureAgent = {
      ...agent,
      stored: async () => [
        {
          info: { session_id: "db1", cwd: clients },
          updatedMs: clock.getTime(),
          transcript: () => text,
        },
      ],
    };
    local = [clients];
    await listed({ agents: [store] }).pass({ sweep: true });
    expect(session("db1").excluded).toMatchObject({ entry: clients, from: "config" });
    // The entry goes: still kept out.
    local = [];
    await listed({ agents: [store] }).pass({ sweep: true });
    expect(server.uploads).toEqual([]);
  });

  it("judges a known session by the folder a sweep finds it in, a single one too", async () => {
    await updateState(paths, (st) => {
      st.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
      st.sessions["fake:s1"] = {
        agent: "fake",
        session_id: "s1",
        first_seen: "x",
        path: transcript("s1"),
        cwd: dir,
      };
    });
    local = [join(dir, "clients")];
    mkdirSync(join(dir, "clients"));
    // Its find says it worked in clients alone (as one workspace in agy's summaries).
    writeFileSync(
      transcript("s1"),
      `${JSON.stringify({ id: "s1", cwd: join(dir, "clients") })}\n${line("two")}`,
    );
    await listed().pass({ sweep: true });
    expect(session("s1").excluded).toMatchObject({ entry: join(dir, "clients") });
    expect(server.uploads).toEqual([]);
  });

  it("records a session held by a moved folder as excluded once the list names it", async () => {
    const clients = join(dir, "clients");
    mkdirSync(join(clients, ".git"), { recursive: true });
    writeFileSync(
      transcript("s1"),
      `${JSON.stringify({ id: "s1", cwd: clients })}\n${line("two")}`,
    );
    await updateState(paths, (st) => {
      st.sessions["fake:s1"] = {
        agent: "fake",
        session_id: "s1",
        first_seen: "x",
        path: transcript("s1"),
        cwd: clients,
        // Held: recorded in another repo at that path.
        places: { [clients]: "another repo" },
      };
    });
    local = [clients];
    hooked("s1");
    await listed().pass();
    expect(session("s1").excluded).toMatchObject({ entry: clients });
    expect(server.uploads).toEqual([]);
  });

  it("judges a session by the folder its log says it started in, beside the one it has", async () => {
    local = [join(dir, "clients")];
    mkdirSync(join(dir, "clients"));
    // It started in clients; seshi first saw it somewhere else, after it moved.
    writeFileSync(
      transcript("s1"),
      `${JSON.stringify({ id: "s1", cwd: join(dir, "clients") })}\n${line("two")}`,
    );
    await updateState(paths, (st) => {
      st.sessions["fake:s1"] = {
        agent: "fake",
        session_id: "s1",
        first_seen: "x",
        path: transcript("s1"),
        cwd: dir,
        parent_session_id: "none",
      };
    });
    hooked("s1");
    await listed().pass();
    expect(session("s1").excluded).toMatchObject({ entry: join(dir, "clients") });
    expect(server.uploads).toEqual([]);
  });

  it("judges a swept session by every folder its find names, and keeps them", async () => {
    await updateState(paths, (st) => {
      st.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
    });
    local = [join(dir, "clients")];
    for (const name of ["app", "clients", "other"]) mkdirSync(join(dir, name));
    const write = (id: string, also: string) =>
      writeFileSync(
        transcript(id),
        `${JSON.stringify({ id, cwd: join(dir, "app"), folders: [join(dir, "app"), join(dir, also)] })}\n${line("two", id)}`,
      );
    write("mounts-clients", "clients");
    write("mounts-other", "other");
    await listed().pass({ sweep: true });
    expect(session("mounts-clients").excluded).toMatchObject({ entry: join(dir, "clients") });
    expect(uploaded()).toEqual(["mounts-other"]);
    expect(session("mounts-other")).toMatchObject({
      cwd: join(dir, "app"),
      folders: [join(dir, "other"), join(dir, "app")],
    });
  });

  it("takes the parent and folders a known session's find names over what a hook said", async () => {
    await updateState(paths, (st) => {
      st.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
      // A hook named the root as its parent; the find names its own parent, and a second folder.
      st.sessions["fake:kid"] = {
        agent: "fake",
        session_id: "kid",
        first_seen: "x",
        cwd: dir,
        parent_session_id: "root",
      };
    });
    writeFileSync(
      transcript("kid"),
      `${JSON.stringify({ id: "kid", cwd: dir, parent: "mid", folders: [dir, join(dir, "b")] })}\n`,
    );
    await listed().pass({ sweep: true });
    expect(session("kid")).toMatchObject({
      parent_session_id: "mid",
      cwd: dir,
      folders: [dir, join(dir, "b")],
    });
  });

  describe("the folders a transcript says its session moved to", () => {
    // An agent whose lines say where the session moved (`{ moved }`), as Copilot CLI's do.
    let onRead: (() => void) | undefined;
    let onIdentify: ((path: string) => void) | undefined;
    const moving: CaptureAgent = {
      ...agent,
      identify: (path, head) => {
        onIdentify?.(path);
        return agent.identify(path, head);
      },
      locate: (id) => (existsSync(transcript(id)) ? transcript(id) : undefined),
      folders: (text) => {
        onRead?.();
        return text
          .split("\n")
          .filter((l) => l.includes('"moved"'))
          .map((l) => (JSON.parse(l) as { moved: string }).moved);
      },
    };
    const write = (path: string, rows: object[]) =>
      writeFileSync(path, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
    const sent = () => server.uploads.map((u) => u.transcript).join("");
    /** `path` with its line `n` written over in place, at the same length, by `row` (padded). */
    const rewrite = (path: string, n: number, row: object) => {
      const lines = readFileSync(path, "utf8").split("\n");
      const was = lines[n] as string;
      const bare = JSON.stringify({ ...row, pad: "" }).length;
      lines[n] = JSON.stringify({ ...row, pad: "p".repeat(was.length - bare) });
      expect(lines[n]?.length).toBe(was.length);
      const ino = statSync(path).ino;
      writeFileSync(path, lines.join("\n"));
      expect(statSync(path).ino).toBe(ino);
    };
    /** A log longer than its first and last 4 KiB, with a line in the middle to write over. */
    const long = (id: string, first: object) => [
      first,
      { id, text: "a".repeat(6000) },
      { id, note: "n".repeat(300) },
      { id, text: "b".repeat(6000) },
    ];
    const append = (path: string, row: object) => appendFileSync(path, `${JSON.stringify(row)}\n`);

    beforeEach(async () => {
      onRead = undefined;
      onIdentify = undefined;
      await updateState(paths, (st) => {
        st.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
      });
      local = [join(dir, "clients")];
      for (const name of ["app", "clients", "other"]) mkdirSync(join(dir, name));
    });

    it("judges a session by each, before sending more of it", async () => {
      for (const [id, to] of [
        ["into-clients", "clients"],
        ["into-other", "other"],
      ] as const) {
        write(transcript(id), [
          { id, cwd: join(dir, "app") },
          { id, text: "one" },
          { id, moved: join(dir, to) },
        ]);
      }
      await listed({ agents: [moving] }).pass({ sweep: true });
      expect(session("into-clients").excluded).toMatchObject({ entry: join(dir, "clients") });
      expect(uploaded()).toEqual(["into-other"]);
      expect(session("into-other")).toMatchObject({
        cwd: join(dir, "other"),
        folders: [join(dir, "app"), join(dir, "other")],
      });
    });

    it("sends no line written after the transcript was read", async () => {
      const path = transcript("live");
      write(path, [
        { id: "live", cwd: join(dir, "app") },
        { id: "live", text: "one" },
      ]);
      // A hook found it (no sweep is due); the session moves while the uploader reads it.
      await updateState(paths, (st) => {
        st.uploader = { ...st.uploader, last_sweep: clock.toISOString() };
      });
      hooked("live");
      onRead = () => {
        onRead = undefined;
        appendFileSync(path, `${JSON.stringify({ id: "live", moved: join(dir, "clients") })}\n`);
      };
      const up = listed({ agents: [moving] });
      await up.pass();
      expect(sent()).toContain('"one"');
      expect(sent()).not.toContain("clients");
      await up.pass();
      expect(session("live").excluded).toMatchObject({ entry: join(dir, "clients") });
      expect(sent()).not.toContain("clients");
    });

    it("a provisional root cannot admit a scoped child, including after its real parent is found", async () => {
      const cwd = join(dir, "app");
      const path = transcript("kid");
      write(path, [
        { id: "kid", cwd },
        { id: "kid", text: "one" },
      ]);
      await updateState(paths, (st) => {
        for (const [id, folder] of [
          ["root", cwd],
          ["other", join(dir, "elsewhere")],
        ] as const)
          st.sessions[`fake:${id}`] = {
            agent: "fake",
            session_id: id,
            cwd: folder,
            first_seen: clock.toISOString(),
          };
        st.sessions["fake:kid"] = {
          agent: "fake",
          session_id: "kid",
          cwd,
          path,
          upload_folders: [cwd],
          parent_session_id: "root",
          parent_stand_in: true,
          first_seen: clock.toISOString(),
        };
      });
      const up = listed({ agents: [moving] });
      await up.pass();
      expect(server.uploads).toEqual([]);
      expect(session("kid").upload_blocked).toBe(true);
      write(path, [
        { id: "kid", cwd, parent: "other" },
        { id: "kid", text: "two" },
      ]);
      await up.pass();
      expect(server.uploads).toEqual([]);
      expect(session("kid").parent_session_id).toBe("other");
      expect(session("kid").parent_stand_in).toBeUndefined();
    });

    it("holds a scoped session by its recorded folders and its parent's, reading no log", async () => {
      const app = join(dir, "app");
      const other = join(dir, "other");
      for (const id of ["moved", "kid"]) {
        write(transcript(id), [
          { id, cwd: app },
          { id, text: "one" },
        ]);
      }
      await updateState(paths, (st) => {
        st.uploader = { ...st.uploader, last_sweep: clock.toISOString() };
        const at = clock.toISOString();
        const scoped = { upload_folders: [app], first_seen: at };
        st.sessions["fake:moved"] = {
          agent: "fake",
          session_id: "moved",
          path: transcript("moved"),
          cwd: app,
          folders: [app, other],
          ...scoped,
        };
        // Its parent has no log here: only the state says where it was.
        st.sessions["fake:root"] = {
          agent: "fake",
          session_id: "root",
          cwd: other,
          first_seen: at,
        };
        st.sessions["fake:kid"] = {
          agent: "fake",
          session_id: "kid",
          path: transcript("kid"),
          cwd: app,
          parent_session_id: "root",
          ...scoped,
        };
      });
      let reads = 0;
      onRead = () => {
        reads++;
      };
      const up = listed({ agents: [moving] });
      await up.pass();
      await up.pass();
      expect(reads).toBe(0);
      expect(server.uploads).toEqual([]);
      expect(session("moved").upload_blocked).toBe(true);
      expect(session("kid").upload_blocked).toBe(true);
    });

    it("stops a scoped session a pause finds held, as it stops any other", async () => {
      const app = join(dir, "app");
      const other = join(dir, "other");
      write(transcript("held"), [
        { id: "held", cwd: app },
        { id: "held", text: "one" },
      ]);
      await updateState(paths, (st) => {
        st.uploader = { ...st.uploader, last_sweep: clock.toISOString() };
        st.paused = { at: clock.toISOString() };
        st.sessions["fake:held"] = {
          agent: "fake",
          session_id: "held",
          path: transcript("held"),
          cwd: app,
          folders: [app, other],
          upload_folders: [app],
          first_seen: clock.toISOString(),
        };
      });
      await listed({ agents: [moving] }).pass();
      expect(server.uploads).toEqual([]);
      expect(session("held").frozen).toMatchObject({ offset: 0 });
    });

    it("releases the folder limit after a successful backfill, before later live turns", async () => {
      const path = transcript("active");
      const cwd = join(dir, "app");
      write(path, [
        { id: "active", cwd },
        { id: "active", text: "one" },
      ]);
      await updateState(paths, (st) => {
        st.sessions["fake:active"] = {
          agent: "fake",
          session_id: "active",
          path,
          cwd,
          first_seen: clock.toISOString(),
          upload_folders: [cwd],
        };
      });
      const up = listed({ agents: [moving] });
      await up.pass();
      expect(sent()).toContain('"one"');
      expect(session("active").upload_folders).toBeUndefined();
      append(path, { id: "active", moved: join(dir, "other") });
      append(path, { id: "active", text: "two" });
      await up.pass();
      expect(sent()).toContain('"two"');
    });

    it("does not lift a backfill restriction for a hook already in the spool", async () => {
      const path = transcript("prior");
      const cwd = join(dir, "app");
      write(path, [
        { id: "prior", cwd },
        { id: "prior", moved: join(dir, "other") },
      ]);
      hooked("prior", path);
      clock = new Date(clock.getTime() + 1000);
      await updateState(paths, (st) => {
        st.sessions["fake:prior"] = {
          agent: "fake",
          session_id: "prior",
          path,
          cwd,
          first_seen: clock.toISOString(),
          upload_folders: [cwd],
          upload_scoped_at: clock.toISOString(),
        };
      });
      const up = listed({ agents: [moving] });
      await up.pass();
      expect(session("prior").upload_blocked).toBe(true);
      expect(server.uploads).toEqual([]);
      clock = new Date(clock.getTime() + 1000);
      hooked("prior", path);
      await up.pass();
      expect(session("prior").upload_folders).toBeUndefined();
      expect(server.uploads).toHaveLength(1);
    });

    it("enforces a queued backfill's folder on a different uploader and later retries", async () => {
      const path = transcript("queued");
      const cwd = join(dir, "app");
      write(path, [
        { id: "queued", cwd },
        { id: "queued", text: "one" },
      ]);
      await updateState(paths, (st) => {
        st.sessions["fake:queued"] = {
          agent: "fake",
          session_id: "queued",
          path,
          cwd,
          upload_folders: [cwd],
          first_seen: clock.toISOString(),
          last_seen: clock.toISOString(),
        };
      });
      append(path, { id: "queued", moved: join(dir, "other") });
      append(path, { id: "queued", text: "two" });
      await listed({ agents: [moving] }).pass();
      await listed({ agents: [moving] }).pass({ sweep: true });
      expect(server.uploads).toEqual([]);
    });

    it("sends no more of a session once it moved out of what the pass admits", async () => {
      const path = transcript("scoped");
      write(path, [
        { id: "scoped", cwd: join(dir, "app") },
        { id: "scoped", text: "one" },
      ]);
      const app = join(dir, "app");
      const inApp = (s: SessionState) =>
        [s.cwd, ...(s.folders ?? [])].every((f) => f === undefined || f.startsWith(app));
      const up = listed({ agents: [moving] });
      await up.pass({ sweep: true, admits: inApp });
      expect(sent()).toContain('"one"');
      // Still running, it moves out.
      append(path, { id: "scoped", moved: join(dir, "other") });
      append(path, { id: "scoped", text: "two" });
      await up.pass({ admits: inApp });
      expect(sent()).not.toContain('"two"');
      // A pass that admits everything sends it.
      await up.pass();
      expect(sent()).toContain('"two"');
    });

    it("keeps a subagent out when its parent moved into an excluded folder in the same pass", async () => {
      write(transcript("parent"), [
        { id: "parent", cwd: join(dir, "app") },
        { id: "parent", text: "one" },
        { id: "parent", moved: join(dir, "clients") },
      ]);
      write(transcript("child"), [
        { id: "child", cwd: join(dir, "app"), parent: "parent" },
        { id: "child", text: "what the parent told it" },
      ]);
      await listed({ agents: [moving] }).pass({ sweep: true });
      expect(uploaded()).toEqual([]);
    });

    it("judges a subagent by a parent seshi has no record of, from the parent's log", async () => {
      write(transcript("old-parent"), [
        { id: "old-parent", cwd: join(dir, "app") },
        { id: "old-parent", moved: join(dir, "clients") },
      ]);
      // Older than the sweep looks back: never recorded.
      const before = new Date("2026-09-01T00:00:00Z");
      utimesSync(transcript("old-parent"), before, before);
      write(transcript("child"), [
        { id: "child", cwd: join(dir, "app"), parent: "old-parent" },
        { id: "child", text: "what the parent told it" },
      ]);
      await listed({ agents: [moving] }).pass({ sweep: true });
      expect(readState(paths).sessions["fake:old-parent"]).toBeUndefined();
      expect(session("child").excluded).toMatchObject({ entry: join(dir, "clients") });
      expect(uploaded()).toEqual([]);
    });

    it("sends nothing from a file that replaced the one it read", async () => {
      const path = transcript("swapped");
      write(path, [
        { id: "swapped", cwd: join(dir, "app") },
        { id: "swapped", text: "one ".repeat(40) },
      ]);
      await updateState(paths, (st) => {
        st.uploader = { ...st.uploader, last_sweep: clock.toISOString() };
      });
      hooked("swapped");
      // Once the uploader has read it, another file takes its place before the upload reads it.
      onRead = () => {
        onRead = undefined;
        onIdentify = () => {
          onIdentify = undefined;
          const next = `${path}.next`;
          write(next, [
            { id: "swapped", cwd: join(dir, "app") },
            { id: "swapped", moved: join(dir, "clients") },
            { id: "swapped", text: "secret" },
          ]);
          renameSync(next, path);
        };
      };
      const up = listed({ agents: [moving] });
      await up.pass();
      expect(sent()).not.toContain("clients");
      await up.pass();
      expect(session("swapped").excluded).toMatchObject({ entry: join(dir, "clients") });
      expect(sent()).not.toContain("secret");
    });

    it("sends nothing of a transcript rewritten in place, at the same length, once it was read", async () => {
      const path = transcript("rewritten");
      const clients = join(dir, "clients");
      const was = { id: "rewritten", text: "x".repeat(200) };
      const now = { id: "rewritten", moved: clients, text: "" };
      now.text = "y".repeat(JSON.stringify(was).length - JSON.stringify(now).length);
      write(path, [{ id: "rewritten", cwd: join(dir, "app") }, was]);
      const { ino, size } = statSync(path);
      await updateState(paths, (st) => {
        st.uploader = { ...st.uploader, last_sweep: clock.toISOString() };
      });
      hooked("rewritten");
      // Once the uploader has read it, the same file is written again before the upload reads
      // it: as long as it was, with a line saying the session moved.
      onRead = () => {
        onRead = undefined;
        onIdentify = () => {
          onIdentify = undefined;
          write(path, [{ id: "rewritten", cwd: join(dir, "app") }, now]);
        };
      };
      const up = listed({ agents: [moving] });
      await up.pass();
      expect(statSync(path)).toMatchObject({ ino, size });
      expect(sent()).not.toContain("clients");
      await up.pass();
      expect(session("rewritten").excluded).toMatchObject({ entry: clients });
      expect(sent()).not.toContain("clients");
    });

    it("keeps a session out when a grandparent turned capture off, through a parent known only on disk", async () => {
      await updateState(paths, (st) => {
        st.sessions["fake:gp"] = {
          agent: "fake",
          session_id: "gp",
          first_seen: "x",
          toggle: "off",
        };
      });
      write(transcript("mid"), [{ id: "mid", cwd: join(dir, "app"), parent: "gp" }]);
      const before = new Date("2026-09-01T00:00:00Z");
      utimesSync(transcript("mid"), before, before);
      write(transcript("kid"), [
        { id: "kid", cwd: join(dir, "app"), parent: "mid" },
        { id: "kid", text: "what came down from gp" },
      ]);
      await listed({ agents: [moving] }).pass({ sweep: true });
      expect(readState(paths).sessions["fake:mid"]).toBeUndefined();
      expect(uploaded()).toEqual([]);
    });

    it("finds a session that moved into a folder captured only by its own rule", async () => {
      const rules: RulesSnapshot = {
        rules: {
          ...DEFAULT_RULES,
          enabled: false,
          paths: [{ path: join(dir, "other"), capture: true }],
        },
      };
      write(transcript("opted"), [
        { id: "opted", cwd: join(dir, "app") },
        { id: "opted", moved: join(dir, "other") },
        { id: "opted", text: "one" },
      ]);
      await uploader({ agents: [moving], rules: async () => rules }).pass({ sweep: true });
      expect(uploaded()).toEqual(["opted"]);
      expect(session("opted")).toMatchObject({ cwd: join(dir, "other") });
    });

    it("follows a known parent's own parent from its log, when nothing recorded it", async () => {
      write(transcript("mid"), [{ id: "mid", cwd: join(dir, "app"), parent: "gp" }]);
      const size = readFileSync(transcript("mid")).length;
      await updateState(paths, (st) => {
        st.sessions["fake:gp"] = {
          agent: "fake",
          session_id: "gp",
          first_seen: "x",
          toggle: "off",
        };
        // A hook saw the parent, all of it was sent, but not whose subagent it is: nothing of
        // its own brings the uploader to read its log.
        st.sessions["fake:mid"] = {
          agent: "fake",
          session_id: "mid",
          first_seen: "x",
          path: transcript("mid"),
          sent_path: transcript("mid"),
          stored: true,
          file_offset: size,
          server_offset: size,
        };
      });
      write(transcript("kid"), [
        { id: "kid", cwd: join(dir, "app"), parent: "mid" },
        { id: "kid", text: "what came down from gp" },
      ]);
      await listed({ agents: [moving] }).pass({ sweep: true });
      expect(uploaded()).toEqual([]);
      expect(session("mid").parent_session_id).toBe("gp");
    });

    it("reads a line longer than a read at a time whole, not past it", async () => {
      write(transcript("long"), [
        { id: "long", cwd: join(dir, "app") },
        { id: "long", moved: join(dir, "clients"), pad: "x".repeat(1_500_000) },
        { id: "long", text: "one" },
      ]);
      await listed({ agents: [moving] }).pass({ sweep: true });
      expect(session("long").excluded).toMatchObject({ entry: join(dir, "clients") });
      expect(uploaded()).toEqual([]);
    });

    it("reads a transcript rewritten in place from its start", async () => {
      const path = transcript("rewritten");
      write(path, [
        { id: "rewritten", cwd: join(dir, "app") },
        { id: "rewritten", text: "one" },
      ]);
      const up = listed({ agents: [moving] });
      await up.pass({ sweep: true });
      expect(uploaded()).toEqual(["rewritten"]);
      // The same file, truncated and written again, longer, saying early on that it moved.
      write(path, [
        { id: "rewritten", cwd: join(dir, "app") },
        { id: "rewritten", moved: join(dir, "clients") },
        { id: "rewritten", text: "one, and more" },
      ]);
      await up.pass({ sweep: true });
      expect(session("rewritten").excluded).toMatchObject({ entry: join(dir, "clients") });
    });

    it("sees a folder written into the middle of its log, before a piece that names none", async () => {
      const path = transcript("own");
      write(path, long("own", { id: "own", cwd: join(dir, "app") }));
      const up = listed({ agents: [moving] });
      await up.pass({ sweep: true });
      expect(uploaded()).toEqual(["own"]);
      // In place, between its first and last 4 KiB: it was in clients.
      rewrite(path, 2, { id: "own", moved: join(dir, "clients") });
      append(path, { id: "own", text: "two" });
      await up.pass({ sweep: true });
      expect(session("own").excluded).toMatchObject({ entry: join(dir, "clients") });
      expect(sent()).not.toContain('"two"');
    });

    it("sees a folder written into the middle of a parent's log", async () => {
      write(transcript("mid"), long("mid", { id: "mid", cwd: join(dir, "app") }));
      write(transcript("kid"), [
        { id: "kid", cwd: join(dir, "app"), parent: "mid" },
        { id: "kid", text: "one" },
      ]);
      const up = listed({ agents: [moving] });
      await up.pass({ sweep: true });
      expect(uploaded()).toContain("kid");
      rewrite(transcript("mid"), 2, { id: "mid", moved: join(dir, "clients") });
      append(transcript("kid"), { id: "kid", text: "two" });
      await up.pass({ sweep: true });
      expect(session("kid").excluded).toMatchObject({ entry: join(dir, "clients") });
      expect(sent()).not.toContain('"two"');
    });

    it("sends nothing when its log, or a parent's, is written over after it was read", async () => {
      for (const over of ["own", "mid"] as const) {
        const kid = `kid-${over}`;
        const mid = `mid-${over}`;
        write(transcript(mid), long(mid, { id: mid, cwd: join(dir, "app") }));
        write(transcript(kid), long(kid, { id: kid, cwd: join(dir, "app"), parent: mid }));
        await updateState(paths, (st) => {
          st.uploader = { ...st.uploader, last_sweep: clock.toISOString() };
        });
        hooked(kid);
        const up = listed({ agents: [moving] });
        await up.pass();
        expect(uploaded()).toContain(kid);
        append(transcript(kid), { id: kid, text: "two" });
        hooked(kid);
        // Once its history is read, just before its bytes are: a folder written in place into
        // its own log or its parent's.
        onRead = () => {
          onRead = undefined;
          onIdentify = (path) => {
            if (path !== transcript(kid)) return;
            onIdentify = undefined;
            const log = over === "own" ? kid : mid;
            rewrite(transcript(log), 2, { id: log, moved: join(dir, "clients") });
          };
        };
        await up.pass();
        expect(onIdentify, over).toBeUndefined();
        expect(sent(), over).not.toContain('"two"');
        hooked(kid);
        await up.pass();
        expect(session(kid).excluded, over).toMatchObject({ entry: join(dir, "clients") });
        expect(sent(), over).not.toContain('"two"');
      }
    });

    it("keeps to what its decision read, piece after piece, whatever is saved meanwhile", async () => {
      const path = transcript("pieces");
      write(path, [
        { id: "pieces", cwd: join(dir, "app") },
        { id: "pieces", text: "one" },
      ]);
      await updateState(paths, (st) => {
        st.uploader = { ...st.uploader, last_sweep: clock.toISOString() };
      });
      hooked("pieces");
      await listed({ agents: [moving] }).pass();
      for (let i = 0; i < 6; i++) append(path, { id: "pieces", text: `more ${i}` });
      hooked("pieces");
      // Pieces of a line or two. After the first, another process (a `seshi upload` waiting for
      // the uploader's lock) saves an older read of the log.
      const sink: SessionSink = Object.create(server);
      let calls = 0;
      sink.ingest = async (upload, options) => {
        if (calls++ === 0) {
          await updateState(paths, (st) => {
            const s = st.sessions["fake:pieces"];
            if (s?.folders_read) s.folders_read = { ...s.folders_read, offset: 5, hash: "older" };
          });
        }
        return server.ingest(upload, options);
      };
      await listed({ agents: [moving], maxChunkBytes: 120, sink: async () => sink }).pass();
      expect(calls).toBeGreaterThan(1);
      expect(sent()).toBe(readFileSync(path, "utf8"));
    });

    it("keeps to what its decision read before its first piece, too", async () => {
      const path = transcript("first");
      write(path, [
        { id: "first", cwd: join(dir, "app") },
        { id: "first", text: "one" },
      ]);
      await updateState(paths, (st) => {
        st.uploader = { ...st.uploader, last_sweep: clock.toISOString() };
      });
      hooked("first");
      const up = listed({ agents: [moving] });
      // As its labels are saved, after it was judged: a line is written, and another process
      // (a `seshi upload` waiting for the lock) saves its read of the log with that line in it.
      type Save = (
        key: string,
        step: (s: SessionState) => void,
      ) => Promise<SessionState | undefined>;
      const holder = up as unknown as { save: Save };
      const save = holder.save.bind(up);
      let saved = false;
      vi.spyOn(holder, "save").mockImplementation(async (key, step) => {
        const probe = { agent: "fake", session_id: "first", first_seen: "x" } as SessionState;
        step(probe);
        if (!saved && probe.labels !== undefined) {
          saved = true;
          append(path, { id: "first", text: "late" });
          const now = readFileSync(path);
          await updateState(paths, (st) => {
            const s = st.sessions[key];
            if (!s?.folders_read) return;
            const hash = createHash("sha256").update(now).digest("hex");
            s.folders_read = { ...s.folders_read, offset: now.length, hash };
          });
        }
        return save(key, step);
      });
      await up.pass();
      expect(saved).toBe(true);
      expect(sent()).toContain('"one"');
      expect(sent()).not.toContain('"late"');
    });

    it("writes nothing to the state for a held session whose transcript says nothing new", async () => {
      const rules: RulesSnapshot = { rules: { ...DEFAULT_RULES, enabled: false } };
      write(transcript("held"), [
        { id: "held", cwd: join(dir, "app") },
        { id: "held", text: "one" },
      ]);
      // A hook reported it; the rules hold it, pass after pass.
      await updateState(paths, (st) => {
        st.uploader = { ...st.uploader, last_sweep: clock.toISOString() };
      });
      hooked("held");
      const up = uploader({ agents: [moving], rules: async () => rules });
      await up.pass();
      expect(session("held").folders_read).toBeDefined();
      const saves = vi.spyOn(up as unknown as { save: () => unknown }, "save");
      await up.pass();
      expect(saves).not.toHaveBeenCalled();
    });

    it("reads a transcript that moved to another file from its start", async () => {
      write(transcript("s1"), [
        { id: "s1", cwd: join(dir, "app") },
        { id: "s1", text: "one" },
      ]);
      const up = listed({ agents: [moving] });
      await up.pass({ sweep: true });
      expect(uploaded()).toEqual(["s1"]);
      // The same session, now in another file that says early on that it moved.
      rmSync(transcript("s1"));
      write(transcript("s1-moved"), [
        { id: "s1", cwd: join(dir, "app") },
        { id: "s1", moved: join(dir, "clients") },
        { id: "s1", text: "one" },
        { id: "s1", text: "two" },
      ]);
      await up.pass({ sweep: true });
      expect(session("s1").excluded).toMatchObject({ entry: join(dir, "clients") });
      expect(server.uploads).toHaveLength(1);
    });
  });

  it("reads the parent a hook missed from the transcript before sending, with no sweep", async () => {
    await updateState(paths, (st) => {
      st.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
      st.uploader = { ...st.uploader, last_sweep: clock.toISOString() };
      st.sessions["fake:mom"] = {
        agent: "fake",
        session_id: "mom",
        first_seen: "x",
        toggle: "off",
      };
    });
    writeFileSync(transcript("kid"), `${JSON.stringify({ id: "kid", cwd: dir, parent: "mom" })}\n`);
    // A hook that could not read it said no parent.
    hooked("kid");
    await listed().pass();
    expect(session("kid").parent_session_id).toBe("mom");
    expect(server.uploads).toEqual([]);
  });

  it("fills what a state entry lacks from a find with no log to read", () => {
    const known: SessionState = { agent: "fake", session_id: "s1", first_seen: "x" };
    expect(withFound(known, { cwd: "/w/app", parent_session_id: "p" })).toMatchObject({
      cwd: "/w/app",
      parent_session_id: "p",
    });
    expect(withFound({ ...known, cwd: "/w/other" }, { cwd: "/w/app" }).cwd).toBe("/w/other");
  });

  it("adds the parent a known session's transcript names", async () => {
    await updateState(paths, (st) => {
      st.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
    });
    writeFileSync(transcript("kid"), `${JSON.stringify({ id: "kid", cwd: dir, parent: "mom" })}\n`);
    // A hook that could not read it said no parent.
    hooked("kid");
    await listed().pass({ sweep: true });
    expect(session("kid").parent_session_id).toBe("mom");
  });

  it("settles a session the server refuses as excluded, and sends it no more", async () => {
    sessionIn("s1", "app");
    listing.failNext = [new SessionExcluded()];
    const result = await listed().pass();
    expect(result.uploaded).toBe(0);
    expect(session("s1")).toMatchObject({
      excluded: { message: expect.stringContaining("exclude list") },
    });
    expect(session("s1").error).toBeUndefined();
    expect(session("s1").next_attempt_at).toBeUndefined();
    expect(sessionWord(session("s1"))).toBe("excluded by the server");

    appendFileSync(transcript("s1"), `${JSON.stringify({ id: "s1", text: "three" })}\n`);
    hooked("s1", transcript("s1"));
    const later = await listed().pass();
    expect(server.uploads).toHaveLength(1);
    expect(later).toMatchObject({ queued: 0, retrying: 0 });
  });

  it("removes what the hooks kept beside a session the server excluded", async () => {
    const kept = join(paths.dir, "kept", "fake", "s1");
    const composing: CaptureAgent = {
      ...agent,
      compose: {
        current: () => false,
        path: () => join(kept, "transcript.jsonl"),
        update: (_id, path) => path,
      },
    };
    sessionIn("s1", "app");
    listing.failNext = [new SessionExcluded()];
    const up = listed({ agents: [composing] });
    await up.pass();
    expect(session("s1").excluded).toBeDefined();
    mkdirSync(join(kept, "results"), { recursive: true });
    writeFileSync(join(kept, "results", "r1.json"), "{}");
    await up.pass({ sweep: true });
    expect(existsSync(kept)).toBe(false);
  });

  describe("and its tool-call redaction list", () => {
    /** A stand-in for an agent's pass: every `text` field replaced. */
    const pass = (text: string) => text.replace(/"text":"[^"]*"/g, '"text":"[redacted:tool-call]"');
    const redacting: CaptureAgent = { ...agent, redactToolCalls: pass };
    const transcriptOf = (id: string) =>
      server.uploads
        .filter((u) => u.session_id === id)
        .map((u) => u.transcript)
        .join("");

    it("redacts a session in a place the server lists, joined with this machine's list", async () => {
      listing.redact = ["~/labs"];
      sessionIn("s1", "labs");
      sessionIn("s2", "app");
      const up = listed({ agents: [redacting] });
      await up.pass();
      expect(transcriptOf("s1")).toContain("[redacted:tool-call]");
      expect(transcriptOf("s1")).not.toContain('"one"');
      expect(transcriptOf("s2")).toContain('"one"');
      expect(readOrgRules(paths)).toMatchObject({ redact_tool_calls: ["~/labs"] });
      expect(readOrgRules(paths)?.compiled?.redact).toEqual([
        { entry: "~/labs", path: join(dir, "labs") },
      ]);
    });

    it("names the entry and the server it came from", async () => {
      listing.redact = ["~/labs"];
      sessionIn("s1", "labs");
      await listed({ agents: [redacting] }).pass();
      const snapshot = withServerLists({ rules: DEFAULT_RULES }, paths, dir);
      const decision = decide(
        { rules: snapshot.rules, place: { cwd: join(dir, "labs") } },
        "linux",
      );
      expect(decision.redacted).toEqual({
        entry: "~/labs",
        from: "server",
        server: "https://seshi.test",
      });
      expect(decision.redact_tool_calls).toBe(
        "the org redacts tool calls in ~/labs (https://seshi.test's [capture] redact_tool_calls)",
      );
    });

    it("excludes rather than redacts a place on both of the server's lists", async () => {
      listing.list = ["~/labs"];
      listing.redact = ["~/labs"];
      sessionIn("s1", "labs");
      await listed({ agents: [redacting] }).pass();
      expect(server.uploads).toEqual([]);
    });

    it("uploads as before from a server older than the list", async () => {
      sessionIn("s1", "labs");
      await listed({ agents: [redacting] }).pass();
      expect(transcriptOf("s1")).toContain('"one"');
      expect(readOrgRules(paths)?.redact_tool_calls).toBeUndefined();
    });

    it("takes a changed list at the next fetch", async () => {
      sessionIn("s1", "labs");
      const up = listed({ agents: [redacting], orgRulesRefreshMs: 60_000 });
      await up.pass();
      expect(transcriptOf("s1")).toContain('"one"');
      listing.redact = ["~/labs"];
      clock = new Date(clock.getTime() + 120_000);
      sessionIn("s2", "labs");
      await up.pass();
      expect(readOrgRules(paths)?.redact_tool_calls).toEqual(["~/labs"]);
      expect(transcriptOf("s2")).not.toContain('"one"');
    });
  });
});

describe("a subagent whose root stands in for its parent", () => {
  /** A hook's capture of subagent `id`, its root standing in for its parent unless `parent`. */
  const hookedUnder = (id: string, parent?: string) =>
    appendSpool(paths, {
      v: 1,
      kind: "capture",
      at: clock.toISOString(),
      agent: "fake",
      event: "Stop",
      session_id: id,
      transcript_path: transcript(id),
      cwd: dir,
      parent_session_id: parent ?? "root",
      ...(parent ? {} : { parent_stand_in: true as const }),
    });
  beforeEach(async () => {
    await updateState(paths, (st) => {
      st.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
      st.uploader = { ...st.uploader, last_sweep: clock.toISOString() };
      st.sessions["fake:root"] = { agent: "fake", session_id: "root", first_seen: "x" };
    });
    writeFileSync(transcript("kid"), line("one", "kid") + line("two", "kid"));
  });

  it("waits for its own parent while another session under that root has capture off", async () => {
    await updateState(paths, (st) => {
      st.sessions["fake:mid"] = {
        agent: "fake",
        session_id: "mid",
        first_seen: "x",
        parent_session_id: "root",
        toggle: "off",
      };
    });
    hookedUnder("kid");
    await uploader().pass();
    expect(server.uploads).toEqual([]);
    expect(session("kid")).toMatchObject({ parent_session_id: "root", parent_stand_in: true });
    // Its own parent, once known, is the one capture is off for.
    hookedUnder("kid", "mid");
    await uploader().pass();
    expect(server.uploads).toEqual([]);
    expect(session("kid").parent_session_id).toBe("mid");
    expect(session("kid")).not.toHaveProperty("parent_stand_in");
  });

  it.each([
    ["paused", { frozen: { at: "x", offset: 0 } }],
    ["kept out", { excluded: { at: "x", message: "excluded", entry: "/secret" } }],
    ["in a folder the root was not", { cwd: "/elsewhere" }],
  ] as const)(
    "waits for its own parent while another session under that root was %s",
    async (_, more) => {
      await updateState(paths, (st) => {
        st.sessions["fake:mid"] = {
          agent: "fake",
          session_id: "mid",
          first_seen: "x",
          parent_session_id: "root",
          ...more,
        };
      });
      hookedUnder("kid");
      await uploader().pass();
      expect(server.uploads).toEqual([]);
      expect(session("kid")).toMatchObject({ parent_stand_in: true });
    },
  );

  it("waits while a parent further up stands in, and another under that root has capture off", async () => {
    await updateState(paths, (st) => {
      // Its own parent is known; that one's is the root standing in.
      st.sessions["fake:mid"] = {
        agent: "fake",
        session_id: "mid",
        first_seen: "x",
        parent_session_id: "root",
        parent_stand_in: true,
      };
      st.sessions["fake:other"] = {
        agent: "fake",
        session_id: "other",
        first_seen: "x",
        parent_session_id: "root",
        toggle: "off",
      };
    });
    hookedUnder("kid", "mid");
    await uploader().pass();
    expect(server.uploads).toEqual([]);
  });

  it("does not wait on a session under the parent it knows", async () => {
    await updateState(paths, (st) => {
      // Its parent is known; that one's is the root standing in. Under that parent too, a
      // session with capture off, which cannot be the parent's parent.
      st.sessions["fake:mid"] = {
        agent: "fake",
        session_id: "mid",
        first_seen: "x",
        parent_session_id: "root",
        parent_stand_in: true,
      };
      st.sessions["fake:sibling"] = {
        agent: "fake",
        session_id: "sibling",
        first_seen: "x",
        parent_session_id: "mid",
        toggle: "off",
      };
    });
    hookedUnder("kid", "mid");
    await uploader().pass();
    expect(server.uploads.map((u) => u.session_id)).toEqual(["kid"]);
  });

  it("is sent at once when nothing under that root has capture off", async () => {
    hookedUnder("kid");
    await uploader().pass();
    expect(server.uploads.map((u) => u.session_id)).toEqual(["kid"]);
  });

  it("keeps a parent it knows when a later hook has only the root", async () => {
    hookedUnder("kid", "mid");
    hookedUnder("kid");
    await uploader().pass();
    expect(session("kid").parent_session_id).toBe("mid");
    expect(session("kid")).not.toHaveProperty("parent_stand_in");
  });
});

describe("a pause stops sessions where they are (F9.5, revised 15 Nov 2026)", () => {
  const pause = () =>
    updateState(paths, (s) => {
      s.paused = { at: clock.toISOString() };
    });
  /** `seshi capture pause` as it lands: in force, and every session stopped at what it uploaded. */
  const pauseNow = () =>
    updateState(paths, (s) => {
      s.paused = { at: clock.toISOString() };
      for (const one of Object.values(s.sessions)) {
        freeze(one, clock.toISOString(), uploadedOffset(one));
      }
    });
  const resume = () =>
    updateState(paths, (s) => {
      endPause(s, clock);
    });
  /** `seshi capture on --session`. */
  const turnOn = (id = "s1") =>
    updateState(paths, (s) => {
      const one = s.sessions[`fake:${id}`] as SessionState;
      delete one.frozen;
      one.toggle = "on";
      one.toggled_at = clock.toISOString();
    });
  const later = (minutes: number) => {
    clock = new Date(clock.getTime() + minutes * 60_000);
  };
  // Lines written with this test's folder (set in beforeEach), so every line is the same length.
  let head: string;
  beforeEach(() => {
    head = line("one") + line("two");
  });

  it("stops a running session at what it uploaded; later bytes are never sent", async () => {
    writeFileSync(transcript(), head);
    hooked();
    await uploader().pass();
    // Seen by the uploader while paused, with bytes it had not sent yet.
    appendFileSync(transcript(), line("three"));
    hooked();
    await pause();
    expect(await uploader().pass()).toMatchObject({ uploaded: 0, queued: 0 });
    expect(session().frozen).toEqual({
      at: clock.toISOString(),
      offset: Buffer.byteLength(head),
    });
    later(60);
    await resume();
    appendFileSync(transcript(), line("four"));
    hooked();
    await uploader().pass({ sweep: true });
    expect(server.uploads).toHaveLength(1);
    expect(server.sessions.get("s1")?.text).toBe(head);
    // Nothing was retracted.
    expect(server.retractions).toEqual([]);
    expect(session()).toMatchObject({ stored: true, frozen: { offset: Buffer.byteLength(head) } });
  });

  it("stops a session between pieces when the pause lands mid-upload, and a 409's whole resend stops there too", async () => {
    writeFileSync(transcript(), head);
    hooked();
    await uploader().pass();
    appendFileSync(transcript(), line("three") + line("four") + line("five"));
    hooked();
    const sink: SessionSink = Object.create(server);
    let calls = 0;
    sink.ingest = async (upload, options) => {
      if (calls++ === 0) {
        // `seshi capture pause` runs while this chunk is on its way, and the server has lost
        // the session (expected 0), so the uploader goes back to the whole log.
        await pauseNow();
        server.sessions.delete("s1");
      }
      return server.ingest(upload, options);
    };
    // A one-line first piece is a session here, as any 8 MiB one is.
    server.minLines = 1;
    await uploader({ sink: async () => sink, maxChunkBytes: 60 }).pass();
    // The whole log again, in pieces as long, up to where the pause stopped it.
    expect(server.uploads.slice(1).map((u) => [u.offset, u.transcript])).toEqual([
      [Buffer.byteLength(head), line("three")],
      [0, line("one")],
      [Buffer.byteLength(line("one")), line("two")],
    ]);
    expect(server.sessions.get("s1")?.text).toBe(head);
    expect(session()).toMatchObject({
      stored: true,
      file_offset: Buffer.byteLength(head),
      frozen: { offset: Buffer.byteLength(head) },
    });
    await resume();
    await uploader().pass();
    expect(server.uploads).toHaveLength(4);
  });

  it("sends a moved transcript and its replace only up to where the session stopped", async () => {
    writeFileSync(transcript(), head);
    hooked();
    await uploader().pass();
    // The transcript is rewritten elsewhere (the session moved); the pause lands as it goes up
    // whole, the server says it does not extend what is stored, and the replace is cut short.
    const moved = join(dir, "sessions", "s1-moved.jsonl");
    writeFileSync(moved, line("uno") + line("dos") + line("tres"));
    hooked("s1", moved);
    const sink: SessionSink = Object.create(server);
    let calls = 0;
    sink.ingest = async (upload, options) => {
      if (calls++ === 0) await pauseNow();
      return server.ingest(upload, options);
    };
    await uploader({ sink: async () => sink }).pass();
    const cut = Buffer.byteLength(head);
    expect(server.uploads.slice(1).map((u) => [u.offset, u.replace ?? false])).toEqual([
      [0, false],
      [0, true],
    ]);
    expect(server.uploads.at(-1)?.transcript).toBe(
      readFileSync(moved).subarray(0, cut).toString("utf8"),
    );
    expect(Buffer.byteLength(server.sessions.get("s1")?.text ?? "")).toBeLessThanOrEqual(cut);
  });

  it("keeps what the server has when another file takes a paused session's place", async () => {
    writeFileSync(transcript(), head);
    hooked();
    await uploader().pass();
    await pauseNow();
    // Another file in its place, longer: its first lines are not the ones the server has.
    const next = `${transcript()}.next`;
    writeFileSync(next, line("uno") + line("dos") + line("tres"));
    renameSync(next, transcript());
    hooked();
    await uploader().pass({ sweep: true });
    expect(server.uploads).toHaveLength(1);
    expect(server.sessions.get("s1")?.text).toBe(head);
  });

  it("counts no work for a paused session whose file was replaced, a rebuild due or not", async () => {
    writeFileSync(transcript(), head);
    hooked();
    await uploader().pass();
    await pauseNow();
    const next = `${transcript()}.next`;
    writeFileSync(next, line("uno") + line("dos") + line("tres"));
    renameSync(next, transcript());
    await updateState(paths, (s) => {
      (s.sessions["fake:s1"] as SessionState).rebuild = { at: clock.toISOString(), key: "k1" };
    });
    expect(await uploader().pass()).toMatchObject({ uploaded: 0, queued: 0 });
    expect(server.uploads).toHaveLength(1);
  });

  it("rebuilds a paused session only from the file it was sent from", async () => {
    writeFileSync(transcript(), head);
    hooked();
    await uploader().pass();
    await pauseNow();
    await updateState(paths, (s) => {
      (s.sessions["fake:s1"] as SessionState).rebuild = { at: clock.toISOString(), key: "k1" };
    });
    // Found due as the same file; another takes its place just before the rebuild reads it.
    let swap = true;
    const swapping: CaptureAgent = {
      ...agent,
      identify: (path, text) => {
        if (swap) {
          swap = false;
          const next = `${transcript()}.next`;
          writeFileSync(next, line("uno") + line("dos") + line("tres"));
          renameSync(next, transcript());
        }
        return agent.identify(path, text);
      },
    };
    await uploader({ agents: [swapping] }).pass();
    expect(swap).toBe(false);
    expect(server.uploads).toHaveLength(1);
    expect(server.sessions.get("s1")?.text).toBe(head);
  });

  it("keeps a session started during a pause off, by hook, by sweep or first seen after it", async () => {
    await updateState(paths, (s) => {
      s.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
    });
    const write = (id: string, at: string) =>
      writeFileSync(
        transcript(id),
        `${JSON.stringify({ id, cwd: dir, at })}\n${JSON.stringify({ id })}\n`,
      );
    await pause();
    const during = clock.toISOString();
    // A hook during the pause hands the session over to be stopped (`seshi hook` does this).
    write("hooked", during);
    appendSpool(paths, {
      v: 1,
      kind: "paused",
      at: during,
      agent: "fake",
      session_id: "hooked",
      cwd: dir,
      transcript_path: transcript("hooked"),
    });
    // The sweep finds another while the pause lasts.
    write("swept", during);
    await uploader().pass({ sweep: true });
    later(30);
    await resume();
    // One whose first hook comes only after the pause, though it started during it.
    write("late", during);
    hooked("late");
    later(1);
    write("after", clock.toISOString());
    hooked("after");
    await uploader().pass({ sweep: true });
    expect(server.uploads.map((u) => u.session_id)).toEqual(["after"]);
    for (const id of ["hooked", "swept", "late"]) {
      expect(session(id)).toMatchObject({ frozen: { offset: 0 } });
    }
    expect(server.retractions).toEqual([]);
    expect(readState(paths).uploader?.queued).toBe(0);
  });

  it("keeps a session turned off whose transcript moved, finding it where it went", async () => {
    // Found by the scenario explorer (33): a hook names no path for a session turned off, so
    // once its transcript moved the sweep found the old path gone and forgot the session, toggle
    // and all; the next hook captured it again and uploads met the tombstone (422 redacted).
    writeFileSync(transcript(), head);
    hooked();
    await uploader().pass();
    await updateState(paths, (s) => {
      const one = s.sessions["fake:s1"] as SessionState;
      one.toggle = "off";
      one.toggled_at = clock.toISOString();
      one.retract = "pending";
    });
    await uploader().pass();
    expect(session()).toMatchObject({ toggle: "off", retract: "done" });
    const moved = join(dir, "elsewhere", "s1.jsonl");
    mkdirSync(join(dir, "elsewhere"));
    renameSync(transcript(), moved);
    const locating: CaptureAgent = { ...agent, locate: (id) => (id === "s1" ? moved : undefined) };
    await uploader({ agents: [locating] }).pass({ sweep: true });
    expect(session()).toMatchObject({ toggle: "off", path: moved });
  });

  it("keeps any known session whose transcript moved with no hook naming it", async () => {
    // Found by the scenario explorer (33): a session seen in a repo that turns capture off
    // gets no path from its hooks; once its transcript moved it was forgotten, folders and
    // secret with it, and captured again as new, the excluded repo's part included.
    writeFileSync(transcript(), head);
    hooked();
    await uploader().pass();
    const secret = session().secret;
    const moved = join(dir, "elsewhere", "s1.jsonl");
    mkdirSync(join(dir, "elsewhere"));
    renameSync(transcript(), moved);
    const locating: CaptureAgent = {
      ...agent,
      locate: (id) => (id === "s1" && existsSync(moved) ? moved : undefined),
    };
    await uploader({ agents: [locating] }).pass({ sweep: true });
    expect(session()).toMatchObject({ path: moved, secret, stored: true });
    // A transcript gone for good (deleted, nowhere to find): the session is forgotten.
    rmSync(moved);
    await uploader({ agents: [locating] }).pass({ sweep: true });
    expect(session()).toBeUndefined();
  });

  it("follows a stopped session's transcript that moved, keeping its stop and its secret", async () => {
    // Found by the scenario explorer (33): during a pause the hook named the moved transcript
    // to nobody, and the sweep forgot the session (its old path gone), with its stop and the
    // secret that retracts what it uploaded.
    writeFileSync(transcript(), head);
    hooked();
    await uploader().pass();
    const secret = session().secret;
    await pauseNow();
    const moved = join(dir, "elsewhere", "s1.jsonl");
    mkdirSync(join(dir, "elsewhere"));
    renameSync(transcript(), moved);
    appendFileSync(moved, line("three"));
    // What `seshi hook` spools for a stopped session whose transcript moved.
    appendSpool(paths, {
      v: 1,
      kind: "paused",
      at: clock.toISOString(),
      agent: "fake",
      session_id: "s1",
      cwd: dir,
      transcript_path: moved,
    });
    await uploader().pass({ sweep: true });
    expect(session()).toMatchObject({
      path: moved,
      secret,
      frozen: { offset: Buffer.byteLength(head) },
    });
    expect(server.uploads).toHaveLength(1);
  });

  it("captures a session turned on after the pause began, while it lasts", async () => {
    writeFileSync(transcript(), head);
    hooked();
    await pauseNow();
    await uploader().pass();
    expect(server.uploads).toHaveLength(0);
    later(1);
    await turnOn();
    await uploader().pass();
    expect(server.sessions.get("s1")?.text).toBe(head);
  });
});

describe("retraction (F9.7)", () => {
  async function turnOff(id = "s1") {
    await updateState(paths, (s) => {
      const session = s.sessions[`fake:${id}`] as SessionState;
      session.toggle = "off";
      if (session.sent) session.retract = "pending";
    });
  }

  it("retracts with the session's secret, then uploads it again as a new session when turned on", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await uploader().pass();
    const secret = session().secret;
    expect(session().stored_at).toBeDefined();
    await turnOff();
    const pass = await uploader().pass();
    expect(pass.retracted).toBe(1);
    expect(server.retractions).toEqual([{ id: "s1", secret }]);
    expect(server.sessions.get("s1")?.gone).toBe(true);
    expect(session()).toMatchObject({ retract: "done", generation: 1, last_status: "retracted" });
    expect(session().secret).toBeUndefined();
    expect(session().stored_at).toBeUndefined();

    await updateState(paths, (s) => {
      (s.sessions["fake:s1"] as SessionState).toggle = "on";
    });
    await uploader().pass();
    expect(server.uploads.at(-1)).toMatchObject({ session_id: "s1~1", offset: 0 });
    expect(session().secret).not.toBe(secret);
  });

  it("retracts the sessions an upload embedded with it, under its secret", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    const embedding: CaptureAgent = { ...agent, embedded: async (_text, id) => [`${id}/sub`] };
    await uploader({ agents: [embedding] }).pass();
    const secret = session().secret as string;
    expect(session().embedded).toEqual(["s1/sub"]);
    // The store files an embedded session under its document's secret.
    server.sessions.set("s1/sub", { text: "", hash: retractHash(secret) });
    await turnOff();
    await uploader({ agents: [embedding] }).pass();
    expect(server.retractions).toEqual([
      { id: "s1/sub", secret },
      { id: "s1", secret },
    ]);
    expect(server.sessions.get("s1/sub")?.gone).toBe(true);
    expect(session().embedded).toBeUndefined();
  });

  it("sends nothing whose embedded sessions it cannot list, and says why", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    const failing: CaptureAgent = {
      ...agent,
      embedded: async () => {
        throw new Error("not a document");
      },
    };
    await uploader({ agents: [failing] }).pass();
    // Sent, it could not be retracted whole: it waits, to be tried again.
    expect(server.uploads).toHaveLength(0);
    expect(session().error?.message).toContain(
      "could not list the sessions it embeds: not a document",
    );
  });

  it("keeps embedded sessions before sending, so a lost answer still retracts them", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    const embedding: CaptureAgent = { ...agent, embedded: async (_text, id) => [`${id}/sub`] };
    const losing: SessionSink = {
      target: server.target,
      ready: () => server.ready(),
      stale: () => server.stale(),
      retract: (agent, id, secret) => server.retract(agent, id, secret),
      async ingest(upload, options) {
        await server.ingest(upload, options);
        throw new TypeError("fetch failed: the connection closed before the response");
      },
    };
    await uploader({ agents: [embedding], sink: async () => losing }).pass();
    expect(session().embedded).toEqual(["s1/sub"]);
    const secret = session().secret as string;
    server.sessions.set("s1/sub", { text: "", hash: retractHash(secret) });
    await turnOff();
    clock = new Date(clock.getTime() + 60_000);
    await uploader({ agents: [embedding] }).pass();
    expect(server.retractions.map((r) => r.id)).toEqual(["s1/sub", "s1"]);
  });

  it("retracts many embedded sessions a few at a time, every one before the session", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    const ids = Array.from({ length: 20 }, (_, i) => `s1/sub${i}`);
    const embedding: CaptureAgent = { ...agent, embedded: async () => ids };
    await uploader({ agents: [embedding] }).pass();
    const secret = session().secret as string;
    for (const id of ids) server.sessions.set(id, { text: "", hash: retractHash(secret) });
    await turnOff();
    await uploader({ agents: [embedding] }).pass();
    expect(server.retractions.map((r) => r.id).sort()).toEqual([...ids, "s1"].sort());
    expect(server.retractions.at(-1)?.id).toBe("s1");
    expect(ids.every((id) => server.sessions.get(id)?.gone)).toBe(true);
  });

  it("keeps a session turned off whose agent keeps its own store, so its sweep sends nothing", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    const text = readFileSync(transcript(), "utf8");
    const storing: CaptureAgent = {
      ...agent,
      stored: async () => [
        {
          info: { session_id: "s1", cwd: dir },
          updatedMs: clock.getTime(),
          transcript: () => text,
        },
      ],
    };
    await updateState(paths, (s) => {
      s.agents.fake = { installed_at: new Date(clock.getTime() - 3600_000).toISOString() };
    });
    hooked();
    await uploader({ agents: [storing] }).pass();
    expect(server.uploads).toHaveLength(1);
    await turnOff();
    // Turning it off took seshi's copy; the agent's store still has the session.
    rmSync(session().path as string);
    // The pass that retracts it, one that would forget it, one whose sweep would find it again.
    for (let i = 0; i < 3; i++) await uploader({ agents: [storing] }).pass({ sweep: true });
    expect(session()).toMatchObject({ toggle: "off", retract: "done" });
    expect(server.uploads).toHaveLength(1);
  });

  it("sends nothing of a session turned off just before its first upload", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    // `capture off` lands after the uploader read the session and before it marked it sent:
    // it sees nothing sent, so it asks for no retraction (as toggleSession does).
    let toggled = false;
    const racing: CaptureAgent = {
      ...agent,
      identify: (path, head) => {
        if (!toggled) {
          toggled = true;
          const state = readState(paths);
          const s = state.sessions["fake:s1"] as SessionState;
          s.toggle = "off";
          if (s.sent) s.retract = "pending";
          writeFileSync(paths.state, JSON.stringify(state));
        }
        return agent.identify(path, head);
      },
    };
    await uploader({ agents: [racing] }).pass();
    expect(toggled).toBe(true);
    expect(server.uploads).toHaveLength(0);
    expect(session()).toMatchObject({ toggle: "off" });
    expect(session().sent).toBeUndefined();
    expect(session().retract).toBeUndefined();
  });

  it("sends nothing of an Oh My Pi subagent whose parent, filed only as pi's, is turned off just before its first upload", async () => {
    writeFileSync(transcript("root"), line("one", "root") + line("two", "root"));
    const kid = `${JSON.stringify({ id: "kid", cwd: dir, parent: "root" })}\n`;
    writeFileSync(transcript("kid"), kid + line("two", "kid"));
    const pi: CaptureAgent = { ...agent, name: "pi", sweep: [], locate: (id) => transcript(id) };
    // `capture off --session root --agent pi` lands after every check but the last, the one in
    // the state's lock: nothing in the state names its parent as omp's, and its log names it by
    // id only, so only pi's record of the parent's log tells it is off.
    let toggled = false;
    const omp: CaptureAgent = {
      ...pi,
      name: "omp",
      identify: (path, head) => {
        if (!toggled && new Error().stack?.includes("whyNotSessionTranscript")) {
          toggled = true;
          const state = readState(paths);
          (state.sessions["pi:root"] as SessionState).toggle = "off";
          writeFileSync(paths.state, JSON.stringify(state));
        }
        return agent.identify(path, head);
      },
    };
    await updateState(paths, (s) => {
      s.sessions["pi:root"] = {
        agent: "pi",
        session_id: "root",
        first_seen: "x",
        path: transcript("root"),
      };
      s.sessions["omp:kid"] = {
        agent: "omp",
        session_id: "kid",
        first_seen: "x",
        cwd: dir,
        path: transcript("kid"),
        parent_session_id: "root",
      };
    });
    await uploader({ agents: [omp, pi] }).pass();
    expect(toggled).toBe(true);
    expect(server.uploads).toHaveLength(0);
    expect(readState(paths).sessions["omp:kid"]?.sent).toBeUndefined();
  });

  it("finds in the state's lock every parent the check before it found", async () => {
    // Its parent is in no record and named by id: found only by looking, which the lock's check
    // does not. `capture off` of the session above it lands just before that check.
    const header = (id: string, parent?: string) =>
      `${JSON.stringify({ id, cwd: dir, ...(parent ? { parent } : {}) })}\n`;
    writeFileSync(transcript("root"), header("root") + line("two", "root"));
    writeFileSync(transcript("mid"), header("mid", "root") + line("two", "mid"));
    writeFileSync(transcript("kid"), header("kid", "mid") + line("two", "kid"));
    let toggled = false;
    const omp: CaptureAgent = {
      ...agent,
      name: "omp",
      sweep: [],
      locate: (id) => transcript(id),
      identify: (path, head) => {
        if (!toggled && new Error().stack?.includes("whyNotSessionTranscript")) {
          toggled = true;
          const state = readState(paths);
          (state.sessions["omp:root"] as SessionState).toggle = "off";
          writeFileSync(paths.state, JSON.stringify(state));
        }
        return agent.identify(path, head);
      },
    };
    await updateState(paths, (s) => {
      s.sessions["omp:root"] = {
        agent: "omp",
        session_id: "root",
        first_seen: "x",
        path: transcript("root"),
        stored: true,
        file_offset: statSync(transcript("root")).size,
      };
      s.sessions["omp:kid"] = {
        agent: "omp",
        session_id: "kid",
        first_seen: "x",
        cwd: dir,
        path: transcript("kid"),
        parent_session_id: "mid",
      };
    });
    await uploader({ agents: [omp] }).pass();
    expect(toggled).toBe(true);
    expect(server.uploads).toHaveLength(0);
  });

  it("counts no Oh My Pi subagent as queued while its parent's log cannot be read", async () => {
    // Its parent's log, nothing written in it yet: the subagent waits, and is not queued.
    writeFileSync(transcript("root"), "");
    const kid = `${JSON.stringify({ id: "kid", cwd: dir, parent: "root" })}\n`;
    writeFileSync(transcript("kid"), kid + line("two", "kid"));
    const omp: CaptureAgent = { ...agent, name: "omp", sweep: [], locate: (id) => transcript(id) };
    await updateState(paths, (s) => {
      s.sessions["omp:kid"] = {
        agent: "omp",
        session_id: "kid",
        first_seen: "x",
        cwd: dir,
        path: transcript("kid"),
        parent_session_id: "root",
      };
    });
    const summary = await uploader({ agents: [omp] }).pass();
    expect(server.uploads).toHaveLength(0);
    expect(summary.queued).toBe(0);
  });

  it("keeps no subagent reading that disagrees with its parent's earlier one", async () => {
    mkdirSync(join(dir, ".git"));
    const recorded = placeKey(placeOf(dir)) as string;
    const spool = (id: string, places: Record<string, string>, ms: number, parent?: string) =>
      appendSpool(
        paths,
        {
          v: 1,
          kind: "capture",
          at: clock.toISOString(),
          agent: "fake",
          event: "Stop",
          session_id: id,
          transcript_path: transcript(id),
          cwd: dir,
          places,
          ...(parent ? { parent_session_id: parent } : {}),
        },
        new Date(clock.getTime() + ms),
      );
    writeFileSync(transcript(), line("one") + line("two"));
    writeFileSync(transcript("c1"), line("sub one", "c1") + line("sub two", "c1"));
    spool("s1", { [dir]: recorded }, 0);
    // The subagent's hook ran later, while another repo stood at the folder, since put back.
    spool("c1", { [dir]: "another repo" }, 1000, "s1");
    await uploader().pass();
    // The subagent's own record is the folder as it reads now, as its parent's is.
    expect(session("s1").places).toEqual({ [dir]: recorded });
    expect(session("c1").places).toEqual({ [dir]: recorded });
    expect(session("c1").sent).toBe(true);
  });

  it("decides again when another process recorded its folder first, as another repo", async () => {
    mkdirSync(join(dir, ".git"));
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    // No sweep this pass: one would record the folder before the upload reads it.
    await updateState(paths, (s) => {
      s.uploader = { last_sweep: clock.toISOString() };
    });
    // A `seshi upload` records the folder as another repo after this pass read the state for
    // the session's history, and before it records the folder itself.
    let raced = false;
    const racing: CaptureAgent = {
      ...agent,
      identify: (path, head) => {
        const state = readState(paths);
        const s = state.sessions["fake:s1"];
        if (!raced && s && new Error().stack?.includes("sessionHistory")) {
          raced = true;
          s.places = { [dir]: "another repo" };
          writeFileSync(paths.state, JSON.stringify(state));
        }
        return agent.identify(path, head);
      },
    };
    await uploader({ agents: [racing] }).pass();
    expect(raced).toBe(true);
    expect(server.uploads).toHaveLength(0);
    expect(session().places).toEqual({ [dir]: "another repo" });
    // The next pass decides from the record: held.
    await uploader().pass();
    expect(server.uploads).toHaveLength(0);
  });

  it("asks nothing of the server for a session never sent", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    await updateState(paths, (s) => {
      s.sessions["fake:s1"] = {
        agent: "fake",
        session_id: "s1",
        first_seen: "x",
        toggle: "off",
        retract: "pending",
      };
    });
    await uploader().pass();
    expect(server.retractions).toEqual([]);
    expect(session()).toMatchObject({ retract: "done" });
    expect(session().generation).toBeUndefined();
  });

  it("records a refused retraction, and retries one that could not reach the server", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await uploader().pass();
    await turnOff();
    server.failNext = [new StoreError("down")];
    await uploader().pass();
    expect(session()).toMatchObject({ retract: "pending", failures: 1 });
    clock = new Date(clock.getTime() + 60_000);
    server.allowRetract = false;
    await uploader().pass();
    expect(session()).toMatchObject({ retract: "failed", retract_error: "off" });
  });

  it("retracts as done a session the server said it holds nothing of, though the resend failed", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await uploader().pass();
    server.sessions.delete("s1");
    appendFileSync(transcript(), line("three"));
    server.failNext = [undefined, new StoreError("down")];
    await uploader().pass();
    expect(server.uploads.map((u) => u.offset)).toEqual([
      0,
      Buffer.byteLength(line("one") + line("two")),
      0,
    ]);
    expect(session()).toMatchObject({ stored: false, file_offset: 0, server_offset: 0 });
    await turnOff();
    clock = new Date(clock.getTime() + 60_000);
    await uploader().pass();
    expect(session()).toMatchObject({ retract: "done", last_status: "retracted" });
  });

  it("never reports as retracted a stored session the server cannot find for this owner", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await uploader().pass();
    // Stored under another owner since (another username, a sign-in that changed the owner).
    server.sessions.delete("s1");
    await turnOff();
    await uploader().pass();
    expect(session()).toMatchObject({ retract: "failed", stored: true });
    expect(session().retract_error).toContain("no such session");
    expect(session().secret).toBeDefined();

    // Already removed (an admin's delete): that is done.
    writeFileSync(transcript("s2"), line("one", "s2") + line("two", "s2"));
    hooked("s2");
    await uploader().pass();
    (server.sessions.get("s2") as { gone?: boolean }).gone = true;
    await turnOff("s2");
    await uploader().pass();
    expect(session("s2")).toMatchObject({ retract: "done", generation: 1 });
  });
});

describe("labels", () => {
  /** The uploader's own environment, changed as a test goes. */
  let env: Record<string, string>;
  beforeEach(() => {
    env = {};
    host = { ...host, env };
  });
  const labelSnapshot = (): RulesSnapshot => ({
    rules: DEFAULT_RULES,
    labels: { labels: { team: "platform", "dosu.project": { env: "DOSU_PROJECT" } }, paths: [] },
  });

  it("sends the labels a hook pinned at first sight with every upload, whatever came later", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    let spooled = 0;
    const spool = (labels: Record<string, string>) =>
      appendSpool(
        paths,
        {
          v: 1,
          kind: "capture",
          at: clock.toISOString(),
          agent: "fake",
          event: "Stop",
          session_id: "s1",
          transcript_path: transcript(),
          cwd: dir,
          labels,
        },
        new Date(clock.getTime() + ++spooled),
      );
    // Two hooks ran before the uploader took the spool: the first one's labels stay.
    spool({ "dosu.project": "first" });
    spool({ "dosu.project": "second" });
    const run = uploader({ rules: async () => labelSnapshot() });
    await run.pass();
    expect(session().labels).toEqual({ "dosu.project": "first" });
    expect(server.uploads[0]?.labels).toEqual({ "dosu.project": "first" });
    // Later the environment and the hooks say otherwise: the session's labels do not move.
    writeFileSync(transcript(), line("one") + line("two") + line("three"));
    spool({ "dosu.project": "third" });
    env.DOSU_PROJECT = "env-now";
    await run.pass();
    expect(server.uploads).toHaveLength(2);
    expect(server.uploads[1]?.labels).toEqual({ "dosu.project": "first" });
    expect(session().labels).toEqual({ "dosu.project": "first" });
  });

  it("sends none for a session pinned with none", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    appendSpool(paths, {
      v: 1,
      kind: "capture",
      at: clock.toISOString(),
      agent: "fake",
      event: "Stop",
      session_id: "s1",
      transcript_path: transcript(),
      cwd: dir,
      labels: {},
    });
    await uploader({ rules: async () => labelSnapshot() }).pass();
    expect(server.uploads[0]).not.toHaveProperty("labels");
    expect(session().labels).toEqual({});
  });

  it("resolves a session the sweep found with its own environment and the session's folder", async () => {
    await updateState(paths, (s) => {
      s.agents.fake = { installed_at: "2026-10-15T00:00:00Z" };
    });
    writeFileSync(
      transcript("swept"),
      `${JSON.stringify({ id: "swept", cwd: dir, at: "2026-10-20T00:00:00Z" })}\n${JSON.stringify({ id: "swept" })}\n`,
    );
    env.DOSU_PROJECT = "github.com/acme/uploader-env";
    await uploader({
      rules: async () => ({
        ...labelSnapshot(),
        labels: {
          labels: { team: "platform", "dosu.project": { env: "DOSU_PROJECT" } },
          paths: [{ path: dir, labels: { folder: "yes" } }],
        },
      }),
    }).pass({ sweep: true });
    const expected = {
      team: "platform",
      "dosu.project": "github.com/acme/uploader-env",
      folder: "yes",
    };
    expect(session("swept").labels).toEqual(expected);
    expect(session("swept").labels_by).toBe("uploader");
    expect(server.uploads.find((u) => u.session_id === "swept")?.labels).toEqual(expected);
  });

  it("lets a hook's labels replace those the uploader resolved, until the session is sent", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    writeFileSync(transcript("s2"), line("one", "s2") + line("two", "s2"));
    // The sweep got to both before their hooks' entries reached the spool; s2 went up since.
    await updateState(paths, (st) => {
      for (const [id, sent] of [
        ["s1", false],
        ["s2", true],
      ] as const) {
        st.sessions[`fake:${id}`] = {
          agent: "fake",
          session_id: id,
          path: transcript(id),
          cwd: dir,
          first_seen: clock.toISOString(),
          labels: { "dosu.project": "from-uploader" },
          labels_by: "uploader",
          ...(sent ? { sent: true } : {}),
        };
      }
    });
    for (const id of ["s1", "s2"]) {
      appendSpool(paths, {
        v: 1,
        kind: "capture",
        at: clock.toISOString(),
        agent: "fake",
        event: "Stop",
        session_id: id,
        transcript_path: transcript(id),
        cwd: dir,
        labels: { "dosu.project": "from-hook" },
      });
    }
    await uploader({ rules: async () => labelSnapshot() }).pass();
    expect(session().labels).toEqual({ "dosu.project": "from-hook" });
    expect(session()).not.toHaveProperty("labels_by");
    expect(server.uploads.find((u) => u.session_id === "s1")?.labels).toEqual({
      "dosu.project": "from-hook",
    });
    expect(session("s2").labels).toEqual({ "dosu.project": "from-uploader" });
  });

  it("resolves and pins labels for a session no hook resolved them for", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    env.DOSU_PROJECT = "github.com/acme/app";
    await uploader({ rules: async () => labelSnapshot() }).pass();
    const expected = { team: "platform", "dosu.project": "github.com/acme/app" };
    expect(session().labels).toEqual(expected);
    expect(server.uploads[0]?.labels).toEqual(expected);
  });
});

describe("the spool and the sweep", () => {
  it("takes in hooks, registering the agent as installed from then", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await uploader().pass();
    expect(readState(paths).agents.fake).toEqual({
      installed_at: clock.toISOString(),
      hooks_at: clock.toISOString(),
    });
  });

  it("keeps when the agent's hooks last ran, never moving it back", async () => {
    writeFileSync(transcript(), line("one"));
    const first = clock.toISOString();
    hooked();
    await uploader().pass();
    clock = new Date(clock.getTime() + 60_000);
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await uploader().pass();
    const later = clock.toISOString();
    expect(readState(paths).agents.fake).toEqual({ installed_at: first, hooks_at: later });
    // An entry spooled earlier but taken in after (a slow hook) leaves it where it is.
    appendSpool(paths, {
      v: 1,
      kind: "seen",
      at: first,
      agent: "fake",
      session_id: "s1",
      transcript_path: transcript(),
      cwd: dir,
    });
    await uploader().pass();
    expect(readState(paths).agents.fake?.hooks_at).toBe(later);
  });

  it("finds sessions started since install, never before, through the same rules", async () => {
    await updateState(paths, (s) => {
      s.agents.fake = { installed_at: "2026-10-15T00:00:00Z" };
    });
    const write = (id: string, at: string, cwd = dir) => {
      const file = transcript(id);
      writeFileSync(file, `${JSON.stringify({ id, cwd, at })}\n${JSON.stringify({ id })}\n`);
      return file;
    };
    write("new", "2026-10-20T00:00:00Z");
    const old = write("old", "2026-10-01T00:00:00Z");
    const before = new Date("2026-10-01T00:00:00Z");
    utimesSync(old, before, before);
    mkdirSync(join(dir, "excluded", ".git"), { recursive: true });
    mkdirSync(join(dir, "excluded", ".seshi"));
    writeFileSync(join(dir, "excluded", ".seshi", "config.toml"), "capture = false\n");
    write("repo-off", "2026-10-20T00:00:00Z", join(dir, "excluded"));
    const pass = await uploader().pass();
    expect(pass.found).toBe(1);
    // Found: the new one. The repo's own rule left the other out, and it is recorded so.
    expect(Object.keys(readState(paths).sessions).sort()).toEqual(["fake:new", "fake:repo-off"]);
    expect(session("repo-off")).toMatchObject({ left_out: clock.toISOString() });
    expect(server.sessions.has("new")).toBe(true);
    // A backfill on purpose reaches back.
    await uploader().pass({ sweep: true, sweepSince: new Date("2026-09-01T00:00:00Z") });
    expect(server.sessions.has("old")).toBe(true);
    expect(server.sessions.has("repo-off")).toBe(false);
  });

  it("records a chat only in its agent's store that its repo's own rule keeps out as denied", async () => {
    const repo = (name: string) => {
      const at = join(dir, name);
      mkdirSync(join(at, ".git"), { recursive: true });
      writeFileSync(join(at, ".git", "HEAD"), "ref: refs/heads/main\n");
      return at;
    };
    const [off, later] = [repo("off"), repo("later")];
    mkdirSync(join(off, ".seshi"));
    writeFileSync(join(off, ".seshi", "config.toml"), "capture = false\n");
    const recorded = placeKey(placeOf(later)) as string;
    await updateState(paths, (s) => {
      s.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
      // Known, kept out before its repo turned capture off.
      s.sessions["fake:db3"] = {
        agent: "fake",
        session_id: "db3",
        first_seen: clock.toISOString(),
        cwd: later,
        left_out: clock.toISOString(),
        places: { [later]: recorded },
        toggle: "off",
      };
    });
    mkdirSync(join(later, ".seshi"));
    writeFileSync(join(later, ".seshi", "config.toml"), "capture = false\n");
    const chat = (id: string, cwd: string) => ({
      info: { session_id: id, cwd },
      updatedMs: clock.getTime(),
      transcript: () => `${JSON.stringify({ id, cwd })}\n${line("two", id)}`,
    });
    const store: CaptureAgent = {
      ...agent,
      stored: async () => [chat("db1", off), chat("db2", dir), chat("db3", later)],
    };
    await uploader({ agents: [store] }).pass({ sweep: true });
    // No copy here, so no pass decides them again: the sweep's record is all there is.
    expect(session("db1")).toMatchObject({
      left_out: clock.toISOString(),
      denied: { [off]: { key: placeKey(placeOf(off)) } },
    });
    expect(session("db1").path).toBeUndefined();
    expect(session("db2")).not.toHaveProperty("denied");
    expect(session("db3")).toMatchObject({ denied: { [later]: { key: recorded } } });
    expect(session("db3").path).toBeUndefined();
  });

  it("forgets a session whose transcript is gone, unless a retraction waits", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    writeFileSync(transcript("s2"), line("one", "s2") + line("two", "s2"));
    hooked();
    hooked("s2");
    await uploader().pass();
    await updateState(paths, (s) => {
      const s2 = s.sessions["fake:s2"] as SessionState;
      s2.toggle = "off";
      s2.retract = "pending";
      s2.next_attempt_at = new Date(clock.getTime() + 3600_000).toISOString();
    });
    rmSync(transcript());
    rmSync(transcript("s2"));
    await uploader().pass({ sweep: true });
    expect(Object.keys(readState(paths).sessions)).toEqual(["fake:s2"]);
  });

  it("finds a transcript the hook did not name, through the agent", async () => {
    writeFileSync(
      transcript("late"),
      `${JSON.stringify({ id: "late" })}\n${JSON.stringify({ id: "late" })}\n`,
    );
    const locating = { ...agent, locate: (id: string) => transcript(id) };
    appendSpool(paths, {
      v: 1,
      kind: "capture",
      at: clock.toISOString(),
      agent: "fake",
      event: "stop",
      session_id: "late",
      cwd: dir,
    });
    await uploader({ agents: [locating] }).pass();
    expect(server.sessions.has("late")).toBe(true);
    expect(session("late").path).toBe(transcript("late"));
  });

  it("keeps a toggle set before any hook named the transcript while the transcript exists", async () => {
    await updateState(paths, (s) => {
      s.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
      s.sessions["fake:early"] = {
        agent: "fake",
        session_id: "early",
        cwd: dir,
        first_seen: "2026-10-20T00:00:00Z",
        toggle: "off",
      };
    });
    writeFileSync(transcript("early"), line("one", "early") + line("two", "early"));
    const locating = {
      ...agent,
      locate: (id: string) => (existsSync(transcript(id)) ? transcript(id) : undefined),
    };
    await uploader({ agents: [locating] }).pass({ sweep: true });
    expect(session("early")).toMatchObject({ toggle: "off", path: transcript("early") });
    expect(server.uploads).toHaveLength(0);
    // Without a transcript to find it is forgotten after a day, as any session without one.
    await updateState(paths, (s) => {
      s.sessions["fake:gone"] = {
        agent: "fake",
        session_id: "gone",
        first_seen: "2026-10-20T00:00:00Z",
        toggle: "off",
      };
    });
    await uploader({ agents: [locating] }).pass({ sweep: true });
    expect(readState(paths).sessions["fake:gone"]).toBeUndefined();
  });
});

describe("running", () => {
  it("writes nothing on a pass with nothing to do", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await uploader().pass();
    const before = readFileSync(paths.state, "utf8");
    clock = new Date(clock.getTime() + 5000);
    await uploader().pass();
    expect(readFileSync(paths.state, "utf8")).toBe(before);
  });

  it("stops after being idle, and when the signal aborts", async () => {
    let t = 0;
    const idle = uploader({
      idleMs: 30,
      pollMs: 5,
      now: () => new Date(clock.getTime() + t++ * 10),
    });
    await idle.run();
    const stop = new AbortController();
    const running = uploader({ pollMs: 5 }).run({ signal: stop.signal, keepAlive: true });
    stop.abort();
    await running;
  });

  /** An uploader whose clock moves a minute every pass (the rules are read once per pass), on the
   * real defaults: 5 idle minutes, 30 minutes of retrying after the last success. */
  const timed = (sink: SessionSink = server) => {
    const start = clock.getTime();
    const minutes = () => (clock.getTime() - start) / 60_000;
    const run = uploader({
      sink: async () => sink,
      pollMs: 1,
      rules: async () => {
        clock = new Date(clock.getTime() + 60_000);
        return { rules: DEFAULT_RULES };
      },
    });
    return { run, minutes };
  };

  it("stops after 5 clean idle minutes, as before", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    const { run, minutes } = timed();
    await run.run();
    expect(server.sessions.has("s1")).toBe(true);
    // Worked on the first pass, then idle from there.
    expect(minutes()).toBe(6);
  });

  it("is idle after a refusal: nothing waits to retry", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    server.failNext = [new SessionRejected("too_large", "big")];
    const { run, minutes } = timed();
    await run.run();
    expect(session().error).toMatchObject({ permanent: true });
    expect(minutes()).toBe(6);
  });

  it("stays up while uploads wait to retry, for 30 minutes after its last success", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    writeFileSync(transcript("s2"), line("one", "s2") + line("two", "s2"));
    hooked();
    hooked("s2");
    const sink: SessionSink = Object.create(server);
    const start = clock.getTime();
    // An outage: nothing goes through, except s1 once ten minutes in; s2 never does.
    sink.ingest = async (upload, options) => {
      const minute = (clock.getTime() - start) / 60_000;
      if (upload.session_id === "s1" && minute >= 10) return server.ingest(upload, options);
      throw new ServerError(503, "unavailable", "down");
    };
    const { run, minutes } = timed(sink);
    await run.run();
    expect(server.sessions.has("s1")).toBe(true);
    expect(server.sessions.has("s2")).toBe(false);
    // s1 went up at minute 10 or a little after (its backoff); 30 minutes later it stopped.
    const success = Date.parse(session().uploaded_at as string);
    expect((clock.getTime() - success) / 60_000).toBe(30);
    expect(minutes()).toBeGreaterThan(35);
    expect(session("s2")).toMatchObject({ error: { permanent: false } });
    // Nothing is lost: s2 still waits for the next uploader.
    expect(readState(paths).uploader?.queued).toBe(1);
  });

  it("stays up at most 30 minutes when nothing has succeeded since it started", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await updateState(paths, (s) => {
      s.sessions["fake:s2"] = {
        agent: "fake",
        session_id: "s2",
        first_seen: clock.toISOString(),
        toggle: "off",
        retract: "pending",
        secret: "x",
        sent: true,
      };
    });
    const sink: SessionSink = Object.create(server);
    sink.ingest = async () => {
      throw new StoreError("cannot reach");
    };
    sink.retract = async () => {
      throw new StoreError("cannot reach");
    };
    const { run, minutes } = timed(sink);
    await run.run();
    expect(minutes()).toBe(30);
    expect(session("s2").retract).toBe("pending");
  });

  it("sends sessions seen at the same moment in key order, whatever the spool order", async () => {
    // Two hooks in the same millisecond: the spool's random suffix, not the hook, decided
    // which entry was read first, and so which session went first.
    for (const [id, spooledAt] of [
      ["s2", new Date(1)],
      ["s1", new Date(2)],
    ] as const) {
      writeFileSync(transcript(id), line("one", id) + line("two", id));
      hooked(id, transcript(id), spooledAt);
    }
    await uploader().pass();
    expect(server.uploads.map((u) => u.session_id)).toEqual(["s1", "s2"]);
  });

  it("beats between sessions, and stops mid-pass once another uploader took over", async () => {
    for (const id of ["s1", "s2"]) {
      writeFileSync(transcript(id), line("one", id) + line("two", id));
      hooked(id);
    }
    const lock = acquireUploaderLock(paths, clock) as HeldUploaderLock;
    const beats: string[] = [];
    const sink: SessionSink = Object.create(server);
    sink.ingest = async (upload) => {
      beats.push(JSON.parse(readFileSync(paths.uploaderLock, "utf8")).beat);
      const result = await server.ingest(upload);
      // Another uploader takes the lock over while this upload is in flight.
      writeFileSync(paths.uploaderLock, JSON.stringify({ ...lock.lock, token: "theirs" }));
      return result;
    };
    await uploader({ sink: async () => sink, pollMs: 5 }).run({ lock, keepAlive: true });
    expect(server.uploads.map((u) => u.session_id)).toEqual(["s1"]);
    expect(beats).toHaveLength(1);
  });
});

describe("resending stale sessions (X4.9)", () => {
  const HOUR = 3600 * 1000;
  const later = (ms: number) => {
    clock = new Date(clock.getTime() + ms);
  };
  const staleAt = (current: string) => {
    server.staleList = [{ format: "claude-code", session_id: "s1", built_with: "1", current }];
  };
  const rebuilds = () => server.uploads.filter((u) => u.rebuild);

  it("resends a session the server lists as stale, whole with rebuild, once per version", async () => {
    writeFileSync(transcript(), line("one") + line("two") + line("three"));
    hooked();
    await uploader().pass();
    expect(session().stored).toBe(true);
    // Asked right after the first session was stored, and then not again within the hour.
    expect(server.staleCalls).toBe(1);
    staleAt("2");
    later(5000);
    await uploader().pass();
    expect(server.staleCalls).toBe(1);

    later(HOUR);
    await uploader().pass();
    expect(server.staleCalls).toBe(2);
    expect(session().rebuild).toMatchObject({ for: "2", key: expect.stringMatching(/^rebuild-/) });
    expect(sessionWord(session())).toBe("resending");
    const key = session().rebuild?.key;

    // The next pass sends it whole, with its key, proving the machine with the secret.
    await uploader().pass();
    expect(rebuilds()).toHaveLength(1);
    expect(rebuilds()[0]).toMatchObject({
      offset: 0,
      transcript: line("one") + line("two") + line("three"),
      rebuild: true,
      idempotency_key: `${key}@${Buffer.byteLength(line("one") + line("two") + line("three"))}`,
    });
    expect(rebuilds()[0]?.replace).toBeUndefined();
    expect(server.rebuildSecrets).toEqual([session().secret]);
    expect(session().rebuild).toBeUndefined();
    expect(session().rebuilt_for).toBe("2");

    // Still listed (review dropped the rebuild, say): not sent again, pass after pass.
    later(HOUR);
    await uploader().pass();
    await uploader().pass();
    expect(server.staleCalls).toBe(3);
    expect(rebuilds()).toHaveLength(1);

    // A newer normalizer still: once more.
    staleAt("3");
    later(HOUR);
    await uploader().pass();
    await uploader().pass();
    expect(rebuilds()).toHaveLength(2);
    // Chunks go on as before afterwards.
    appendFileSync(transcript(), line("four"));
    hooked();
    await uploader().pass();
    expect(server.uploads.at(-1)).toMatchObject({ transcript: line("four") });
    expect(server.uploads.at(-1)?.rebuild).toBeUndefined();
  });

  it("does not count a stale rebuild as queued before its scheduled time", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    staleAt("2");
    expect((await uploader({ random: () => 0.5 }).pass()).queued).toBe(0);
    expect(session().rebuild?.not_before).toBeDefined();
    later(HOUR);
    expect((await uploader().pass()).queued).toBe(0);
  });

  it("never resends a session turned off, and stops one turned off while it waits", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    writeFileSync(transcript("s2"), line("one", "s2") + line("two", "s2"));
    hooked();
    hooked("s2");
    await uploader().pass();
    server.staleList = [
      { format: "claude-code", session_id: "s1", current: "2" },
      { format: "claude-code", session_id: "s2", current: "2" },
    ];
    await updateState(paths, (s) => {
      (s.sessions["fake:s1"] as SessionState).toggle = "off";
    });
    later(HOUR);
    await uploader().pass();
    expect(session().rebuild).toBeUndefined();
    expect(session("s2").rebuild).toBeDefined();
    // Turned off after it was marked: nothing of it goes.
    await updateState(paths, (s) => {
      (s.sessions["fake:s2"] as SessionState).toggle = "off";
    });
    await uploader().pass();
    expect(rebuilds()).toHaveLength(0);
  });

  it("marks a stale Oh My Pi subagent while its parent's log cannot be read, and holds it", async () => {
    // No log is read in the state's lock: the resend waits, as any upload of it does.
    writeFileSync(transcript("root"), "");
    const kid = `${JSON.stringify({ id: "kid", cwd: dir, parent: "root" })}\n`;
    writeFileSync(transcript("kid"), kid + line("two", "kid"));
    const omp: CaptureAgent = { ...agent, name: "omp", sweep: [], locate: (id) => transcript(id) };
    await updateState(paths, (s) => {
      s.sessions["omp:root"] = {
        agent: "omp",
        session_id: "root",
        first_seen: "x",
        path: transcript("root"),
      };
      s.sessions["omp:kid"] = {
        agent: "omp",
        session_id: "kid",
        first_seen: "x",
        cwd: dir,
        path: transcript("kid"),
        parent_session_id: "root",
        stored: true,
        sent: true,
        secret: "s",
        file_offset: statSync(transcript("kid")).size,
      };
    });
    server.staleList = [{ format: "claude-code", session_id: "kid", current: "2" }];
    await uploader({ agents: [omp] }).pass();
    expect(readState(paths).sessions["omp:kid"]?.rebuild).toMatchObject({ for: "2" });
    await uploader({ agents: [omp] }).pass();
    expect(server.uploads).toHaveLength(0);
  });

  it("does not ask before anything was stored, and asks again later after a failure", async () => {
    await uploader().pass();
    expect(server.staleCalls).toBe(0);
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    server.staleFails = 1;
    const up = uploader();
    await up.pass();
    expect(server.staleCalls).toBe(1);
    expect(readState(paths).uploader?.last_stale_check).toBeUndefined();
    // Not on every pass while the server cannot answer.
    later(5000);
    await up.pass();
    expect(server.staleCalls).toBe(1);
    later(10 * 60 * 1000);
    await up.pass();
    expect(server.staleCalls).toBe(2);
    expect(readState(paths).uploader?.last_stale_check).toBe(clock.toISOString());
  });

  it("keeps a rebuild's key across a retry, and gives up a rebuild the server refuses", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await uploader().pass();
    staleAt("2");
    later(HOUR);
    await uploader().pass();
    const key = session().rebuild?.key;
    server.failNext = [new StoreError("down")];
    await uploader().pass();
    expect(session().rebuild?.key).toBe(key);
    later(HOUR);
    await uploader().pass();
    const end = Buffer.byteLength(line("one") + line("two"));
    expect(rebuilds().map((u) => u.idempotency_key)).toEqual([`${key}@${end}`, `${key}@${end}`]);
    expect(session().rebuild).toBeUndefined();

    // Refused for good (another machine wrote it): not tried again, and chunks go on.
    staleAt("3");
    later(HOUR);
    await uploader().pass();
    server.failNext = [
      new Forbidden("only the session's original writer or an admin may rebuild it"),
    ];
    await uploader().pass();
    expect(session().rebuild).toBeUndefined();
    expect(session().rebuilt_for).toBe("3");
    expect(session().error).toMatchObject({ code: "forbidden", permanent: true });
    appendFileSync(transcript(), line("three"));
    hooked();
    await uploader().pass();
    expect(server.uploads.at(-1)).toMatchObject({ transcript: line("three") });
  });

  it("names the piece in a rebuild's key, so a retry of a grown log is not answered as the first", async () => {
    // Found by the scenario explorer (33): a rebuild landed but answered 500 (a failed delete
    // of a replaced object); the transcript grew before the retry, which went with the same key
    // and was answered with the first attempt's result, leaving the offsets past what the
    // server held.
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await uploader().pass();
    staleAt("2");
    later(HOUR);
    await uploader().pass();
    const key = session().rebuild?.key;
    server.failNext = [new StoreError("down")];
    await uploader().pass();
    appendFileSync(transcript(), line("three"));
    later(HOUR);
    await uploader().pass();
    const ends = [line("one") + line("two"), line("one") + line("two") + line("three")];
    expect(rebuilds().map((u) => u.idempotency_key)).toEqual(
      ends.map((text) => `${key}@${Buffer.byteLength(text)}`),
    );
  });

  it("sends a session marked by hand whole with rebuild, even one the server holds nothing of", async () => {
    // A first envelope review dropped leaves nothing on the server (F3.4).
    writeFileSync(transcript(), line("one"));
    hooked();
    await uploader().pass();
    expect(session()).toMatchObject({ sent: true, stored: false, last_status: "filtered" });
    await updateState(paths, (s) => {
      (s.sessions["fake:s1"] as SessionState).rebuild = { at: clock.toISOString(), key: "k1" };
    });
    await uploader().pass();
    expect(rebuilds()).toHaveLength(1);
    expect(rebuilds()[0]).toMatchObject({
      offset: 0,
      idempotency_key: `k1@${Buffer.byteLength(line("one"))}`,
    });
    expect(session().rebuild).toBeUndefined();
    expect(session().rebuilt_for).toBeUndefined();
  });
});

describe("a worktree removed before its session is uploaded", () => {
  /** `payroll`, a checkout, and `wt`, a worktree of it elsewhere, as the Copilot app makes. */
  const worktree = () => {
    const main = join(dir, "payroll");
    const wt = join(dir, "wt");
    mkdirSync(join(main, ".git", "worktrees", "wt"), { recursive: true });
    writeFileSync(join(main, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(main, ".git", "worktrees", "wt", "commondir"), "../..\n");
    writeFileSync(join(main, ".git", "worktrees", "wt", "HEAD"), "ref: refs/heads/wt\n");
    mkdirSync(wt);
    writeFileSync(join(wt, ".git"), `gitdir: ${join(main, ".git", "worktrees", "wt")}\n`);
    return { main, wt };
  };
  const at = (cwd: string, text: string) => `${JSON.stringify({ id: "s1", cwd, text })}\n`;
  /** A hook's capture of `s1`, spooled with where its folders are then, as a hook spools it;
   * `recorded: false` for a hook from before seshi recorded that. */
  const hook = (cwd: string, extra: { folders?: string[]; recorded?: boolean } = {}) => {
    const places = extra.recorded === false ? undefined : placeKeys([[cwd, placeOf(cwd)]]);
    appendSpool(paths, {
      v: 1,
      kind: "capture",
      at: clock.toISOString(),
      agent: "fake",
      event: "Stop",
      session_id: "s1",
      transcript_path: transcript(),
      cwd,
      ...(extra.folders ? { folders: extra.folders } : {}),
      ...(places ? { places } : {}),
    });
  };
  const later = () => {
    clock = new Date(clock.getTime() + 1000);
  };

  it("holds a session the sweep left out by its checkout's rule once the worktree goes", async () => {
    const { main, wt } = worktree();
    await updateState(paths, (s) => {
      s.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
    });
    const rules: RulesSnapshot = {
      rules: { ...DEFAULT_RULES, paths: [{ path: main, capture: false }] },
    };
    writeFileSync(transcript(), at(wt, "one"));
    await uploader({ rules: async () => rules }).pass();
    expect(server.uploads).toEqual([]);
    // Left out, and recorded with the repo and checkout it was in.
    expect(session()).toMatchObject({
      left_out: clock.toISOString(),
      denied: { [wt]: { key: placeKey(placeOf(wt)), path: main } },
      places: { [wt]: placeKey(placeOf(wt)) },
    });
    // The worktree goes, the chat goes on, and the next sweep finds it again: nothing names it now.
    rmSync(wt, { recursive: true, force: true });
    appendFileSync(transcript(), at(wt, "two"));
    clock = new Date(clock.getTime() + 3600 * 1000);
    await uploader({ rules: async () => rules }).pass();
    expect(server.uploads).toEqual([]);
  });

  it("holds a redacted worktree seen while global capture was off", async () => {
    const { main, wt } = worktree();
    await updateState(paths, (s) => {
      s.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
    });
    const rules = {
      ...DEFAULT_RULES,
      enabled: false,
      redactToolCalls: [{ entry: main, path: main }],
    };
    const run = uploader({ rules: async () => ({ rules }) });
    writeFileSync(transcript(), at(wt, "one"));
    await run.pass({ sweep: true });
    expect(session()?.places).toEqual({ [wt]: placeKey(placeOf(wt)) });

    rmSync(wt, { recursive: true, force: true });
    rules.enabled = true;
    await run.pass({ sweep: true });
    expect(server.uploads).toEqual([]);
  });

  it("holds a session in a submodule of a worktree once the whole worktree goes", async () => {
    const { main, wt } = worktree();
    // An initialized submodule in the worktree: its own git folder, no commondir.
    mkdirSync(join(main, ".git", "worktrees", "wt", "modules", "lib"), { recursive: true });
    writeFileSync(
      join(main, ".git", "worktrees", "wt", "modules", "lib", "HEAD"),
      "ref: refs/heads/main\n",
    );
    const lib = join(wt, "vendor", "lib");
    mkdirSync(lib, { recursive: true });
    writeFileSync(
      join(lib, ".git"),
      `gitdir: ${join(main, ".git", "worktrees", "wt", "modules", "lib")}\n`,
    );
    await updateState(paths, (s) => {
      s.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
    });
    const rules: RulesSnapshot = {
      rules: { ...DEFAULT_RULES, paths: [{ path: main, capture: false }] },
    };
    writeFileSync(transcript(), at(lib, "one"));
    await uploader({ rules: async () => rules }).pass();
    expect(session()).toMatchObject({
      left_out: clock.toISOString(),
      places: { [lib]: expect.any(String) },
    });
    rmSync(wt, { recursive: true, force: true });
    appendFileSync(transcript(), at(lib, "two"));
    later();
    await uploader({ rules: async () => rules }).pass({ sweep: true });
    expect(server.uploads).toEqual([]);
  });

  it("holds a session in two repos once the one that kept it out goes, the other still there", async () => {
    // Only the org's repos are captured. home is one; work, a repo in it, turns capture off;
    // other is one the org captures, with no repo around it.
    const remote = (name: string) => `[remote "origin"]\n\turl = git@github.com:acme/${name}.git\n`;
    const repo = (at: string, name: string) => {
      mkdirSync(join(at, ".git"), { recursive: true });
      writeFileSync(join(at, ".git", "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(join(at, ".git", "config"), remote(name));
    };
    const home = join(dir, "home");
    const work = join(home, "work");
    const other = join(dir, "other");
    repo(home, "home");
    repo(work, "work");
    mkdirSync(join(work, ".seshi"));
    writeFileSync(join(work, ".seshi", "config.toml"), "capture = false\n");
    repo(other, "other");
    await updateState(paths, (s) => {
      s.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
    });
    const rules: RulesSnapshot = { rules: { ...DEFAULT_RULES, remotes: ["github.com/acme"] } };
    // It runs in other, and worked in work before.
    const line = (text: string) =>
      `${JSON.stringify({ id: "s1", cwd: other, folders: [work], text })}\n`;
    writeFileSync(transcript(), line("one"));
    await uploader({ rules: async () => rules }).pass();
    expect(server.uploads).toEqual([]);
    expect(Object.keys(session().places ?? {}).sort()).toEqual([other, work].sort());
    // work stops being a repo: it reads as home now, which the org captures, as other is.
    rmSync(join(work, ".git"), { recursive: true, force: true });
    rmSync(join(work, ".seshi"), { recursive: true, force: true });
    appendFileSync(transcript(), line("two"));
    later();
    await uploader({ rules: async () => rules }).pass({ sweep: true });
    expect(server.uploads).toEqual([]);
  });
  it("holds a session its repo kept out once it is gone and a repo the org captures is found around it", async () => {
    // The home folder is a repo the org captures; work, a repo in it that turns capture off.
    const remote = (name: string) => `[remote "origin"]\n\turl = git@github.com:acme/${name}.git\n`;
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(dir, ".git", "config"), remote("home"));
    const work = join(dir, "work");
    mkdirSync(join(work, ".git"), { recursive: true });
    writeFileSync(join(work, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(work, ".git", "config"), remote("work"));
    mkdirSync(join(work, ".seshi"));
    writeFileSync(join(work, ".seshi", "config.toml"), "capture = false\n");
    await updateState(paths, (s) => {
      s.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
    });
    const rules: RulesSnapshot = { rules: { ...DEFAULT_RULES, remotes: ["github.com/acme"] } };
    writeFileSync(transcript(), at(work, "one"));
    await uploader({ rules: async () => rules }).pass();
    expect(session()).toMatchObject({
      left_out: clock.toISOString(),
      places: { [work]: expect.any(String) },
    });
    // The repo goes: its folder now reads as the home repo, which the org captures. Still held.
    rmSync(work, { recursive: true, force: true });
    appendFileSync(transcript(), at(work, "two"));
    later();
    await uploader({ rules: async () => rules }).pass({ sweep: true });
    expect(server.uploads).toEqual([]);
  });

  it("holds a session another checkout took the path of", async () => {
    const { wt } = worktree();
    writeFileSync(transcript(), at(wt, "one"));
    hook(wt);
    await uploader().pass();
    expect(server.uploads).toHaveLength(1);
    // wt, removed, is now a worktree of another repo; the chat goes on there.
    const web = join(dir, "web");
    mkdirSync(join(web, ".git", "worktrees", "wt"), { recursive: true });
    writeFileSync(join(web, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(web, ".git", "worktrees", "wt", "commondir"), "../..\n");
    writeFileSync(join(web, ".git", "worktrees", "wt", "HEAD"), "ref: refs/heads/wt\n");
    writeFileSync(join(wt, ".git"), `gitdir: ${join(web, ".git", "worktrees", "wt")}\n`);
    appendFileSync(transcript(), at(wt, "two"));
    later();
    hook(wt);
    await uploader().pass();
    expect(server.uploads).toHaveLength(1);
  });

  it("records a denial its repo's rule makes, until a decision captures the session", async () => {
    const { wt } = worktree();
    const off = join(wt, ".seshi", "config.toml");
    mkdirSync(join(wt, ".seshi"));
    writeFileSync(off, "capture = false\n");
    writeFileSync(transcript(), at(wt, "one"));
    hook(wt);
    await uploader().pass();
    expect(server.uploads).toEqual([]);
    expect(session().denied).toEqual({ [wt]: { key: placeKey(placeOf(wt)) } });
    // The repo turns capture on: captured, so no longer denied.
    rmSync(off);
    appendFileSync(transcript(), at(wt, "two"));
    later();
    await uploader().pass();
    expect(server.uploads).toHaveLength(1);
    expect(session()).not.toHaveProperty("denied");
    // A hook's word goes too: its skip records it, its capture takes it back.
    const spool = (
      entry:
        | { kind: "seen"; denied: Record<string, { key: string }> }
        | {
            kind: "capture";
            places?: Record<string, string>;
          },
    ) =>
      appendSpool(paths, {
        v: 1,
        ...(entry.kind === "capture" ? { ...entry, event: "Stop" } : entry),
        at: clock.toISOString(),
        agent: "fake",
        session_id: "s1",
      });
    spool({ kind: "seen", denied: { [wt]: { key: "k" } } });
    await uploader().pass({ sweep: false });
    expect(session().denied).toEqual({ [wt]: { key: "k" } });
    spool({ kind: "capture", places: { [wt]: "k" } });
    await uploader().pass({ sweep: false });
    expect(session()).not.toHaveProperty("denied");
  });

  it("keeps a denial still in the spool when a capture after it never read its folder as that repo", async () => {
    const { wt } = worktree();
    writeFileSync(transcript(), at(wt, "one"));
    // The hook skipped it there, then (the worktree gone, that skip not drained yet) captured it.
    for (const entry of [
      { kind: "seen" as const, denied: { [wt]: { key: "k" } }, places: { [wt]: "k" } },
      { kind: "capture" as const, event: "Stop" },
      { kind: "capture" as const, event: "Stop", places: { [wt]: "another" } },
    ]) {
      appendSpool(paths, {
        v: 1,
        ...entry,
        at: clock.toISOString(),
        agent: "fake",
        session_id: "s1",
      });
    }
    await uploader().pass({ sweep: false });
    expect(session().denied).toEqual({ [wt]: { key: "k" } });
  });

  it("records no denial by a repo at a session's folder other than the one recorded", async () => {
    const { wt } = worktree();
    writeFileSync(transcript(), at(wt, "one"));
    hook(wt);
    await uploader().pass();
    expect(server.uploads).toHaveLength(1);
    // wt is another repo now, which turns capture off.
    rmSync(wt, { recursive: true, force: true });
    mkdirSync(join(wt, ".git"), { recursive: true });
    writeFileSync(join(wt, ".git", "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(wt, ".seshi"));
    writeFileSync(join(wt, ".seshi", "config.toml"), "capture = false\n");
    appendFileSync(transcript(), at(wt, "two"));
    later();
    await uploader().pass();
    expect(server.uploads).toHaveLength(1);
    expect(session()).not.toHaveProperty("denied");
  });

  it("holds a session whose worktree went before its first upload, and says so once a run", async () => {
    const { wt } = worktree();
    writeFileSync(transcript(), at(wt, "one"));
    hook(wt);
    rmSync(wt, { recursive: true, force: true });
    const logged: string[] = [];
    const run = uploader({ log: (l) => logged.push(l) });
    await run.pass();
    await run.pass();
    expect(server.uploads).toEqual([]);
    expect(logged).toEqual([
      `fake:s1: ${wt} is gone or no longer in the repo seshi first saw it in, so this session's uploads are held: restore that folder to resume them, or seshi capture resend --session s1 --agent fake --release sends the rest, judged by the rules where it is now`,
    ]);
    // For capture status, until it is no longer held.
    expect(readState(paths).uploader?.held).toEqual(["fake:s1"]);
    await updateState(paths, (s) => {
      delete (s.sessions["fake:s1"] as SessionState).places;
    });
    await run.pass();
    expect(server.uploads).toHaveLength(1);
    expect(readState(paths).uploader).not.toHaveProperty("held");
  });

  it("holds it when a repo around the gone worktree is found instead, a later hook's too", async () => {
    // The home folder is itself a repo (dotfiles): after the worktree goes, it is found instead.
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
    const { wt } = worktree();
    const recorded = placeKey(placeOf(wt));
    writeFileSync(transcript(), at(wt, "one"));
    hook(wt);
    await uploader().pass();
    expect(server.uploads).toHaveLength(1);
    rmSync(wt, { recursive: true, force: true });
    expect(placeOf(wt).repo?.root).toBe(dir);
    // The chat's end (archiving it) fires a hook after the worktree went: it reads the home repo.
    appendFileSync(transcript(), at(wt, "two"));
    later();
    hook(wt);
    await uploader().pass();
    expect(server.uploads).toHaveLength(1);
    expect(session().places).toEqual({ [wt]: recorded });
  });

  it("keeps a left-out session with no file of its own when its agent's store went unread", async () => {
    const day = 24 * 3600 * 1000;
    await updateState(paths, (s) => {
      // The agent was uninstalled: no install time, so no sweep reads its store.
      s.sessions["fake:db-left"] = {
        agent: "fake",
        session_id: "db-left",
        first_seen: new Date(clock.getTime() - 2 * day).toISOString(),
        left_out: new Date(clock.getTime() - 2 * day).toISOString(),
      };
    });
    const stored: CaptureAgent = { ...agent, stored: async () => [] };
    await uploader({ agents: [stored] }).pass({ sweep: true });
    expect(session("db-left")).toBeDefined();
  });

  it("keeps a left-out session with no file of its own while its agent's store has it", async () => {
    const day = 24 * 3600 * 1000;
    const ago = (days: number) => new Date(clock.getTime() - days * day).toISOString();
    await updateState(paths, (s) => {
      s.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
      // In an agent's database: no transcript file of its own. A sweep found it there lately.
      s.sessions["fake:db-left"] = {
        agent: "fake",
        session_id: "db-left",
        first_seen: ago(40),
        cwd: join(dir, "wt"),
        left_out: ago(40),
        swept_at: ago(2),
      };
      // Not found there for longer than KEPT_IN_STORE_MS: deleted from the store.
      s.sessions["fake:db-gone"] = {
        agent: "fake",
        session_id: "db-gone",
        first_seen: ago(40),
        left_out: ago(40),
        swept_at: ago(31),
      };
      s.sessions["fake:db-other"] = { agent: "fake", session_id: "db-other", first_seen: ago(2) };
    });
    // Its agent keeps sessions in a store, read on this sweep.
    await uploader({ agents: [{ ...agent, stored: async () => [] }] }).pass({ sweep: true });
    expect(Object.keys(readState(paths).sessions)).toEqual(["fake:db-left"]);
  });

  it("forgets a left-out session with no file of its own only after a sweep read its store", async () => {
    await updateState(paths, (s) => {
      s.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
      s.sessions["fake:db-gone"] = {
        agent: "fake",
        session_id: "db-gone",
        first_seen: "2026-09-01T00:00:00Z",
        left_out: "2026-09-01T00:00:00Z",
        swept_at: "2026-09-20T00:00:00Z",
      };
    });
    // A month without a sweep, then its database cannot be read: kept.
    const locked: CaptureAgent = {
      ...agent,
      stored: async () => {
        throw new Error("database is locked");
      },
    };
    await uploader({ agents: [locked] }).pass({ sweep: true });
    expect(Object.keys(readState(paths).sessions)).toEqual(["fake:db-gone"]);
    // Read, and not there: forgotten.
    await uploader({ agents: [{ ...agent, stored: async () => [] }] }).pass({ sweep: true });
    expect(Object.keys(readState(paths).sessions)).toEqual([]);
  });

  it("records where a store-only child's parent was, by the sweep", async () => {
    // The parent worked in a repo that turns capture off; the child, in no repo.
    const repo = join(dir, "a");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, ".seshi"));
    writeFileSync(join(repo, ".seshi", "config.toml"), "capture = false\n");
    await updateState(paths, (s) => {
      s.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
      s.sessions["fake:main1"] = { agent: "fake", session_id: "main1", first_seen: "x", cwd: repo };
    });
    const text = `${JSON.stringify({ id: "db1", cwd: dir, parent: "main1" })}\n`;
    const stored: CaptureAgent = {
      ...agent,
      stored: async () => [
        {
          info: { session_id: "db1", cwd: dir, parent_session_id: "main1" },
          updatedMs: clock.getTime(),
          transcript: () => text,
        },
      ],
    };
    await uploader({ agents: [stored] }).pass({ sweep: true });
    expect(session("db1")).toMatchObject({
      left_out: clock.toISOString(),
      places: { [repo]: placeKey(placeOf(repo)) },
    });
  });

  it("records where a store-only session from before was, by the sweep, for once it goes", async () => {
    const { main, wt } = worktree();
    // Left out by its checkout's rule before seshi recorded where sessions were.
    await updateState(paths, (s) => {
      s.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
      s.sessions["fake:db1"] = {
        agent: "fake",
        session_id: "db1",
        first_seen: clock.toISOString(),
        cwd: wt,
        left_out: clock.toISOString(),
      };
    });
    const text = at(wt, "one").replace('"s1"', '"db1"');
    const stored: CaptureAgent = {
      ...agent,
      stored: async () => [
        {
          info: { session_id: "db1", cwd: wt },
          updatedMs: clock.getTime(),
          transcript: () => text,
        },
      ],
    };
    const rules: RulesSnapshot = {
      rules: { ...DEFAULT_RULES, paths: [{ path: main, capture: false }] },
    };
    const sweep = () =>
      uploader({ agents: [stored], rules: async () => rules }).pass({ sweep: true });
    await sweep();
    expect(session("db1").places).toEqual({ [wt]: placeKey(placeOf(wt)) });
    rmSync(wt, { recursive: true, force: true });
    later();
    await sweep();
    expect(server.uploads).toEqual([]);
  });

  it("keeps a held session's records when its copy is removed, while its agent's store has it", async () => {
    const { wt } = worktree();
    await updateState(paths, (s) => {
      s.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
    });
    // In the agent's database, handed to seshi whole: the sweep copies it out and sends it.
    let text = at(wt, "one").replace('"s1"', '"db1"');
    let updated = clock.getTime();
    const stored: CaptureAgent = {
      ...agent,
      stored: async () => [
        { info: { session_id: "db1", cwd: wt }, updatedMs: updated, transcript: () => text },
      ],
    };
    const sweep = () => uploader({ agents: [stored] }).pass({ sweep: true });
    await sweep();
    expect(server.uploads.map((u) => u.session_id)).toEqual(["db1"]);
    // The worktree goes, and a hook that holds the chat removes seshi's copy, as it does for a
    // session not captured. The chat goes on in the database.
    rmSync(wt, { recursive: true, force: true });
    rmSync(handedTranscriptPath(host, agent, "db1") as string);
    later();
    text += at(wt, "two").replace('"s1"', '"db1"');
    updated = clock.getTime();
    await sweep();
    expect(session("db1").places).toBeDefined();
    later();
    await sweep();
    expect(server.uploads).toHaveLength(1);
  });

  it("holds a store-only session's turns the sweep withheld, once its worktree goes", async () => {
    const { wt } = worktree();
    await updateState(paths, (s) => {
      s.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
    });
    // In the agent's database only, no hook: the sweep copies it out while it is captured.
    let text = at(wt, "one").replace('"s1"', '"db1"');
    let updated = clock.getTime();
    const stored: CaptureAgent = {
      ...agent,
      stored: async () => [
        { info: { session_id: "db1", cwd: wt }, updatedMs: updated, transcript: () => text },
      ],
    };
    const sweep = () => uploader({ agents: [stored] }).pass({ sweep: true });
    await sweep();
    expect(server.uploads.map((u) => u.session_id)).toEqual(["db1"]);
    // Its repo turns capture off, and the chat goes on: the sweep copies nothing more.
    mkdirSync(join(wt, ".seshi"));
    writeFileSync(join(wt, ".seshi", "config.toml"), "capture = false\n");
    later();
    text += at(wt, "two").replace('"s1"', '"db1"');
    updated = clock.getTime();
    await sweep();
    expect(server.uploads).toHaveLength(1);
    // The worktree goes: still nothing more.
    rmSync(wt, { recursive: true, force: true });
    later();
    await sweep();
    expect(server.uploads).toHaveLength(1);
  });

  it("lets nothing in by what was recorded: a new chat where an allowed repo was is judged as now", async () => {
    const app = join(dir, "app");
    mkdirSync(join(app, ".git"), { recursive: true });
    writeFileSync(join(app, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(
      join(app, ".git", "config"),
      '[remote "origin"]\n\turl = git@github.com:acme/app.git\n',
    );
    const rules: RulesSnapshot = { rules: { ...DEFAULT_RULES, remotes: ["github.com/acme"] } };
    const chat = (id: string) => {
      writeFileSync(transcript(id), `${JSON.stringify({ id, cwd: app, text: "x".repeat(40) })}\n`);
      const places = placeKeys([[app, placeOf(app)]]);
      appendSpool(paths, {
        v: 1,
        kind: "capture",
        at: clock.toISOString(),
        agent: "fake",
        event: "Stop",
        session_id: id,
        transcript_path: transcript(id),
        cwd: app,
        ...(places ? { places } : {}),
      });
    };
    chat("s1");
    await uploader({ rules: async () => rules }).pass();
    expect(server.uploads.map((u) => u.session_id)).toEqual(["s1"]);
    // The folder stops being a repo: a new chat there is refused, as anywhere in no repo.
    rmSync(join(app, ".git"), { recursive: true, force: true });
    chat("s2");
    await uploader({ rules: async () => rules }).pass();
    expect(server.uploads.map((u) => u.session_id)).toEqual(["s1"]);
  });

  it("records where a session from before was on its upload, and holds it once the worktree goes", async () => {
    const { wt } = worktree();
    writeFileSync(transcript(), at(wt, "one"));
    hook(wt, { recorded: false });
    await uploader().pass();
    expect(server.uploads).toHaveLength(1);
    expect(session().places).toEqual({ [wt]: placeKey(placeOf(wt)) });
    rmSync(wt, { recursive: true, force: true });
    appendFileSync(transcript(), at(wt, "two"));
    later();
    hook(wt, { recorded: false });
    await uploader().pass();
    expect(server.uploads).toHaveLength(1);
  });

  it("holds a session once an earlier folder of its own is gone", async () => {
    const { wt } = worktree();
    const elsewhere = join(dir, "elsewhere");
    mkdirSync(elsewhere);
    // It started in the worktree and moved on; a hook from before seshi recorded folders.
    writeFileSync(transcript(), at(elsewhere, "one"));
    hook(elsewhere, { folders: [wt], recorded: false });
    await uploader().pass();
    expect(server.uploads).toHaveLength(1);
    expect(Object.keys(session().places ?? {})).toEqual([wt]);
    rmSync(wt, { recursive: true, force: true });
    appendFileSync(transcript(), at(elsewhere, "two"));
    later();
    hook(elsewhere, { folders: [wt], recorded: false });
    await uploader().pass();
    expect(server.uploads).toHaveLength(1);
  });

  it("holds a child by its parent's folder after the parent's log and the worktree go", async () => {
    const { wt } = worktree();
    const elsewhere = join(dir, "elsewhere");
    mkdirSync(elsewhere);
    // The repo turns capture off for everyone who works in it.
    mkdirSync(join(wt, ".seshi"));
    writeFileSync(join(wt, ".seshi", "config.toml"), "capture = false\n");
    // The parent is known only from its log, where no sweep looks: it worked in the worktree.
    const log = join(dir, "logs", "p1.jsonl");
    mkdirSync(join(dir, "logs"));
    writeFileSync(log, `${JSON.stringify({ id: "p1", cwd: wt })}\n`);
    const locating: CaptureAgent = {
      ...agent,
      locate: (id) => (id === "p1" && existsSync(log) ? log : undefined),
    };
    const child = (text: string) =>
      `${JSON.stringify({ id: "s1", cwd: elsewhere, parent: "p1", text })}\n`;
    const subagentStop = () =>
      appendSpool(paths, {
        v: 1,
        kind: "capture",
        at: clock.toISOString(),
        agent: "fake",
        event: "SubagentStop",
        session_id: "s1",
        transcript_path: transcript(),
        cwd: elsewhere,
        parent_session_id: "p1",
      });
    const pass = async (text: string) => {
      appendFileSync(transcript(), child(text));
      later();
      subagentStop();
      await uploader({ agents: [locating] }).pass();
    };
    await pass("one");
    expect(server.uploads).toEqual([]);
    expect(Object.keys(session().places ?? {})).toEqual([wt]);
    // The parent's log goes: the child is still judged by the folder it recorded, as it is.
    rmSync(log);
    await pass("two");
    expect(server.uploads).toEqual([]);
    // The worktree goes too: held.
    rmSync(wt, { recursive: true, force: true });
    await pass("three");
    expect(server.uploads).toEqual([]);
  });
});

describe("a session only a skipped backfill recorded", () => {
  const backfilled = (extra: Partial<SessionState> = {}): SessionState => ({
    agent: "fake",
    session_id: "s1",
    path: transcript(),
    cwd: dir,
    first_seen: clock.toISOString(),
    left_out: clock.toISOString(),
    backfill_skipped: clock.toISOString(),
    ...extra,
  });

  it("is left to a later seshi upload, until a hook sees it", async () => {
    writeFileSync(transcript(), line("one"));
    await updateState(paths, (s) => {
      s.sessions["fake:s1"] = backfilled();
    });
    // Its folder's rules allow it now: the uploader still does not send it on its own.
    await uploader().pass();
    expect(server.uploads).toEqual([]);
    hooked();
    await uploader().pass();
    expect(server.uploads.map((u) => u.session_id)).toEqual(["s1"]);
    expect(session().backfill_skipped).toBeUndefined();
  });

  it("is the sweep's once the sweep finds it on its own, started since the install", async () => {
    writeFileSync(transcript(), line("one"));
    await updateState(paths, (s) => {
      s.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
      s.sessions["fake:s1"] = backfilled();
    });
    await uploader().pass({ sweep: true });
    expect(server.uploads.map((u) => u.session_id)).toEqual(["s1"]);
  });

  it("does not let in a chat from before the install that only it recorded", async () => {
    // A chat in the agent's database, started before the install and changed since.
    const text = `${JSON.stringify({ id: "db1", cwd: dir, text: "x".repeat(40) })}\n`;
    const stored: CaptureAgent = {
      ...agent,
      stored: async () => [
        {
          info: { session_id: "db1", cwd: dir, started_at: "2026-09-01T00:00:00Z" },
          updatedMs: clock.getTime(),
          transcript: () => text,
        },
      ],
    };
    await updateState(paths, (s) => {
      s.agents.fake = { installed_at: "2026-10-01T00:00:00Z" };
      // Recorded by a backfill long ago: kept for `seshi upload`, which forgets it once gone.
      const long = new Date(clock.getTime() - 40 * 24 * 3600 * 1000).toISOString();
      s.sessions["fake:db1"] = backfilled({
        session_id: "db1",
        path: undefined,
        first_seen: long,
        left_out: long,
        backfill_skipped: long,
      });
    });
    await uploader({ agents: [stored] }).pass({ sweep: true });
    expect(server.uploads).toEqual([]);
    expect(session("db1").backfill_skipped).toBeDefined();
    expect(existsSync(handedTranscriptPath(host, agent, "db1") as string)).toBe(false);
  });
});

describe("forgetting a session whose transcript is gone", () => {
  it("forgets one with records once its file is gone, for an agent with no store", async () => {
    // Uploaded by hand from an agent seshi is not installed for; its transcript deleted since.
    await updateState(paths, (s) => {
      s.sessions["fake:s1"] = {
        agent: "fake",
        session_id: "s1",
        path: transcript(),
        cwd: dir,
        first_seen: clock.toISOString(),
        places: { [dir]: "somewhere" },
      };
    });
    await uploader().pass({ sweep: true });
    expect(readState(paths).sessions).toEqual({});
  });
});

describe("redacting tool calls (capture.redact_tool_calls)", () => {
  /** A stand-in for an agent's pass: every `text` field replaced, so nearly every line changes
   * length, as a real pass changes every tool call's. */
  const pass = (text: string) => text.replace(/"text":"[^"]*"/g, '"text":"[redacted:tool-call]"');
  const redacting: CaptureAgent = { ...agent, redactToolCalls: pass };
  const listed = (extra: Partial<RulesSnapshot["rules"]> = {}): RulesSnapshot => ({
    rules: { ...DEFAULT_RULES, redactToolCalls: [{ entry: "~/labs", path: dir }], ...extra },
  });
  const redactingUploader = (options: Partial<UploaderOptions> = {}) =>
    uploader({ agents: [redacting], rules: async () => listed(), ...options });
  const texts = ["one", "a much longer line of tool output", "x", "and a fourth one", "five"];

  it("runs the agent's pass on every piece of a long session, before pre-redaction, at the server's offsets", async () => {
    const seen: string[] = [];
    const preRedact: PreRedactor = {
      redact: ({ text }) => {
        seen.push(text);
        return { text };
      },
    };
    const whole = texts
      .slice(0, 4)
      .map((t) => line(t))
      .join("");
    writeFileSync(transcript(), whole);
    hooked();
    // A one-line first piece is a session here, as any 8 MiB one is.
    server.minLines = 1;
    await redactingUploader({ preRedact, maxChunkBytes: 1 }).pass();
    // The whole log in pieces first; the rest goes in chunks once the server holds it.
    appendFileSync(transcript(), line(texts[4] as string) + line("six") + line("seven"));
    hooked();
    await redactingUploader({ preRedact, maxChunkBytes: 1 }).pass();
    const all = [...texts, "six", "seven"].map((t) => line(t)).join("");
    expect(server.uploads.length).toBeGreaterThanOrEqual(4);
    // Pre-redaction (the org's patterns, sensitive files) only ever saw what the pass left.
    for (const text of seen) for (const t of texts) expect(text).not.toContain(`"${t}"`);
    // Each chunk went at the end of what the server held, counted in redacted bytes.
    let end = 0;
    for (const upload of server.uploads) {
      expect(upload.offset ?? 0).toBe(end);
      end += Buffer.byteLength(upload.transcript);
    }
    expect(server.sessions.get("s1")?.text).toBe(pass(all));
    expect(session()).toMatchObject({
      aligned: false,
      file_offset: Buffer.byteLength(all),
      server_offset: Buffer.byteLength(pass(all)),
    });
  });

  it("replaces whole, through the pass, when the transcript was rewritten", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await redactingUploader().pass();
    writeFileSync(transcript(), line("uno"));
    await redactingUploader().pass();
    expect(server.uploads.at(-1)).toMatchObject({
      offset: 0,
      replace: true,
      transcript: pass(line("uno")),
    });
    expect(server.sessions.get("s1")?.text).toBe(pass(line("uno")));
  });

  it("resends whole through the pass (seshi capture resend), extending nothing it did not send", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await redactingUploader().pass();
    appendFileSync(transcript(), line("three"));
    hooked();
    await redactingUploader().pass();
    const stored = server.sessions.get("s1")?.text;
    await updateState(paths, (s) => {
      (s.sessions["fake:s1"] as SessionState).rebuild = { at: clock.toISOString(), key: "k1" };
    });
    await redactingUploader().pass();
    const rebuild = server.uploads.filter((u) => u.rebuild);
    expect(rebuild).toHaveLength(1);
    // The pass gives a log what it gave its pieces: the rebuild is what the server held.
    expect(rebuild[0]?.transcript).toBe(stored);
    expect(stored).toBe(pass(line("one") + line("two") + line("three")));
    expect(session().aligned).toBe(false);
    expect(session().rebuild).toBeUndefined();
  });

  it("recovers from an offset the server disagrees with by sending the whole log again", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    await redactingUploader().pass();
    // The server lost the end of what it held.
    const held = server.sessions.get("s1") as { text: string };
    held.text = held.text.slice(0, held.text.indexOf("\n") + 1);
    appendFileSync(transcript(), line("three"));
    hooked();
    await redactingUploader().pass();
    expect(server.sessions.get("s1")?.text).toBe(pass(line("one") + line("two") + line("three")));
  });

  it("sends nothing of such a session when the agent has no pass, and says why", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    const outcome = await uploader({ rules: async () => listed() }).pass();
    expect(server.uploads).toHaveLength(0);
    expect(outcome.failed).toBe(1);
    expect(session().error).toMatchObject({ code: "tool_calls_not_redactable", permanent: true });
  });

  it("sends nothing of a place on both lists: exclusion wins", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    const both = listed({ exclude: [{ entry: "~/labs", path: dir }] });
    await uploader({ agents: [redacting], rules: async () => both }).pass();
    expect(server.uploads).toHaveLength(0);
  });

  it("leaves a session elsewhere as it is", async () => {
    writeFileSync(transcript(), line("one") + line("two"));
    hooked();
    const elsewhere: RulesSnapshot = {
      rules: { ...DEFAULT_RULES, redactToolCalls: [{ entry: "/other", path: "/other" }] },
    };
    await uploader({ agents: [redacting], rules: async () => elsewhere }).pass();
    expect(server.uploads[0]?.transcript).toBe(line("one") + line("two"));
  });
});
