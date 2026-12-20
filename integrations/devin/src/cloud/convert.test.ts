import { normalized } from "@seshi/formats/testing";
import { describe, expect, test } from "vitest";
import { DEVIN_FORMAT } from "../index";
import { CUT_OUTPUT, convertSession, lineDiff, linkedKeys, namedRepos } from "./convert";

type Json = Record<string, unknown>;

// Synthetic replays in the shapes Devin's ACP endpoint sends (ACP v2 `session/update` params).
let counter = 0;
const at = (s: number) => new Date(Date.UTC(2026, 0, 2, 10, 0, s)).toISOString();
const ev = (update: Json, s: number, meta: Json = {}): Json => ({
  sessionId: "devin-aaaa",
  update: {
    ...update,
    _meta: {
      "cognition.ai/eventId": `event-${++counter}`,
      "cognition.ai/timestamp": at(s),
      ...meta,
    },
  },
});
const user = (text: string, s: number, sender: Json = { id: "user-1", email: "pat@example.com" }) =>
  ev(
    { sessionUpdate: "user_message_chunk", messageId: `u${s}`, content: { type: "text", text } },
    s,
    {
      "cognition.ai/sender": sender,
    },
  );
const thought = (text: string, s: number) =>
  ev({ sessionUpdate: "agent_thought", messageId: `t${s}`, content: [{ type: "text", text }] }, s);
const reply = (text: string, s: number) =>
  ev({ sessionUpdate: "agent_message", messageId: `a${s}`, content: [{ type: "text", text }] }, s);
const notice = (id: string, title: string, s: number) =>
  ev(
    {
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      title,
      kind: "other",
      status: "completed",
    },
    s,
    {
      "cognition.ai/eventType": "acu_consumption_at_last_user_interaction",
    },
  );
/** A shell call as Devin streams it: started, its output linked, completed with a preview. */
const shell = (
  id: string,
  command: string,
  preview: string,
  exit: string,
  s: number,
  key?: string,
) => [
  ev(
    {
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      title: command,
      kind: "execute",
      status: "in_progress",
    },
    s,
    { "cognition.ai/command": command, "cognition.ai/cwd": "/home/ubuntu" },
  ),
  ...(key
    ? [
        ev(
          {
            sessionUpdate: "tool_call_update",
            toolCallId: id,
            content: [
              {
                type: "content",
                content: {
                  type: "resource_link",
                  name: "terminal_output",
                  uri: `devin:///${key}`,
                  _meta: { "cognition.ai/contentsKey": key },
                },
              },
            ],
          },
          s,
        ),
      ]
    : []),
  ev(
    { sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", rawOutput: preview },
    s,
    {
      "cognition.ai/exitCode": exit,
    },
  ),
];
const edit = (id: string, path: string, s: number) =>
  ev(
    {
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      title: `Edit ${path}`,
      kind: "edit",
      status: "completed",
      content: [
        {
          type: "diff",
          changes: [{ path, operation: "modify" }],
          _meta: {
            "cognition.ai/contentsKey": "editor_files/devin-aaaa/after.txt",
            "cognition.ai/prevContentsKey": "editor_files/devin-aaaa/before.txt",
          },
        },
      ],
    },
    s,
    {
      "cognition.ai/fileUpdates": [
        { lines_added: 1, lines_removed: 1, start_line: 1, end_line: 3 },
      ],
    },
  );
const mcp = (id: string, s: number) => [
  ev(
    {
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      title: "MCP call devin_session_create (Devin MCP)",
      kind: "other",
      status: "in_progress",
      rawInput: { sessions: [{ prompt: "count the lines" }] },
    },
    s,
    { "cognition.ai/eventType": "mcp_tool_call_started" },
  ),
  ev(
    {
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      status: "completed",
      rawOutput: "Created 1 session(s)",
    },
    s,
    {
      "cognition.ai/eventType": "mcp_tool_call",
      "cognition.ai/exitCode": 0,
    },
  ),
];
const session: Json = {
  configOptions: [{ configId: "devin_version", currentValue: "devin-2-5" }],
  _meta: {
    "cognition.ai/url": "https://app.devin.ai/sessions/aaaa",
    "cognition.ai/sessionOrigin": "cli",
    "cognition.ai/orgId": "org-1",
  },
};
const OUTPUT = Array.from({ length: 400 }, (_, i) => `line ${i + 1}`).join("\n");
const KEY = "terminal_contents/devin-aaaa/1.bin";

describe("convertSession", () => {
  const updates = [
    user("List the files.", 0),
    notice("n1", "ACU usage reset", 1),
    thought("Listing the home folder", 2),
    ...shell("c1", "ls -la ~", OUTPUT.slice(0, 1000), "0", 3, KEY),
    thought("Now the edit", 4),
    edit("e1", "/w/notes.txt", 5),
    ...shell("c2", "false", "", "1", 6),
    ...mcp("m1", 7),
    reply("Done.", 8),
  ];

  test("builds steps the devin format reads: messages, thoughts, calls and their results", () => {
    const contents = new Map([
      [KEY, OUTPUT],
      ["editor_files/devin-aaaa/before.txt", "alpha\nbeta\ngamma\n"],
      ["editor_files/devin-aaaa/after.txt", "alpha\nBETA\ngamma\n"],
    ]);
    const out = convertSession("devin-aaaa", updates, session, contents, { owner: "user-1" });
    expect(out.complete).toBe(true);
    expect(out.ownerEmail).toBe("pat@example.com");
    const doc = out.document as { agent: Json; extra: Json; steps: Json[] };
    expect(doc.agent).toEqual({ name: "devin", version: "devin-2-5" });
    expect(doc.extra).toMatchObject({ devin_cloud: true, origin: "cli", org_id: "org-1" });
    expect(doc.steps.map((s) => s.source)).toEqual(["user", "system", "agent", "agent"]);
    const calls = doc.steps.flatMap((s) =>
      Array.isArray(s.tool_calls) ? s.tool_calls : [],
    ) as Json[];
    expect(calls.map((c) => c.function_name)).toEqual([
      "exec",
      "edit",
      "exec",
      "devin_session_create",
    ]);
    expect(calls[0]?.arguments).toEqual({ command: "ls -la ~", cwd: "/home/ubuntu" });
    expect(calls[1]?.arguments).toMatchObject({ file_path: "/w/notes.txt", lines_added: 1 });
    const results = doc.steps.flatMap((s) =>
      Array.isArray((s.observation as Json | undefined)?.results)
        ? ((s.observation as Json).results as Json[])
        : [],
    );
    expect(results[0]?.content).toBe(OUTPUT);
    expect(results[1]?.content).toBe("@@ line 2 @@\n-beta\n+BETA");
    expect(results[2]?.extra).toEqual({ is_error: true });
    expect(results[3]).toMatchObject({
      content: "Created 1 session(s)",
      extra: { is_error: false },
    });
  });

  test("a notice is not the session's own: it moves no revision", () => {
    const base = convertSession("devin-aaaa", updates, session, new Map());
    const later = convertSession(
      "devin-aaaa",
      [...updates, notice("n2", "session analysis: completed", 9)],
      session,
      new Map(),
    );
    expect(later.revision).toBe(base.revision);
  });

  test("an output not downloaded is Devin's preview, marked, and the session is not complete", () => {
    const out = convertSession("devin-aaaa", updates, session, new Map());
    expect(out.complete).toBe(false);
    const results = (out.document.steps as Json[]).flatMap((s) =>
      Array.isArray((s.observation as Json | undefined)?.results)
        ? ((s.observation as Json).results as Json[])
        : [],
    );
    expect(results[0]?.content).toBe(`${OUTPUT.slice(0, 1000)}${CUT_OUTPUT}`);
    expect(results[1]?.content).toBe("Edited /w/notes.txt");
  });

  test("with downloads off, Devin's start of an output is all there is: complete", () => {
    const out = convertSession("devin-aaaa", updates, session, new Map(), { downloads: false });
    expect(out.complete).toBe(true);
    expect(JSON.stringify(out.document)).toContain(JSON.stringify(CUT_OUTPUT).slice(1, -1));
  });

  test("gathers the repositories the session names: its repos option and its events", () => {
    const named = {
      ...session,
      configOptions: [{ configId: "repos", currentValue: "acme/app, acme/lib" }],
    };
    const withRepo = [
      ...updates,
      ev({ sessionUpdate: "agent_message", messageId: "r", content: [] }, 9, {
        "cognition.ai/repo": "acme/tools",
      }),
    ];
    expect(namedRepos(withRepo, named).sort()).toEqual(["acme/app", "acme/lib", "acme/tools"]);
  });

  test("an edit carrying its text inline is a diff, and needs no download", () => {
    const inline = ev(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "e2",
        kind: "edit",
        status: "completed",
        content: [{ type: "diff", path: "/w/a.txt", oldText: "x\ny\n", newText: "x\nY\n" }],
      },
      1,
    );
    const bare = ev(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "e3",
        kind: "edit",
        status: "completed",
        content: [{ type: "diff", changes: [{ path: "/w/b.txt" }] }],
      },
      2,
    );
    const out = convertSession("devin-aaaa", [user("Edit.", 0), inline, bare], session, new Map());
    expect(out.complete).toBe(true);
    const results = (out.document.steps as Json[]).flatMap((s) =>
      Array.isArray((s.observation as Json | undefined)?.results)
        ? ((s.observation as Json).results as Json[])
        : [],
    );
    expect(results.map((r) => r.content)).toEqual(["@@ line 2 @@\n-y\n+Y", "Edited /w/b.txt"]);
  });

  test("a link that comes after the preview still marks the cut", () => {
    const [started, linked, completed] = shell("c9", "make", "x".repeat(1000), "0", 1, KEY) as [
      Json,
      Json,
      Json,
    ];
    const out = convertSession(
      "devin-aaaa",
      [user("Build.", 0), started, completed, linked],
      session,
      new Map(),
    );
    expect(out.complete).toBe(false);
    expect(JSON.stringify(out.document)).toContain(JSON.stringify(CUT_OUTPUT).slice(1, -1));
  });

  test("separate thoughts keep a break between them", () => {
    const out = convertSession(
      "devin-aaaa",
      [thought("first", 0), thought("second", 1)],
      session,
      new Map(),
    );
    expect((out.document.steps as Json[])[0]?.reasoning_content).toBe("first\n\nsecond");
  });

  test("a child session names its parent, from its first message's sender", () => {
    const out = convertSession(
      "devin-bbbb",
      [
        user("Count the lines.", 0, { id: "devin-bot", devinSessionId: "aaaa", origin: "api" }),
        reply("3", 1),
      ],
      session,
      new Map(),
      { owner: "user-1" },
    );
    expect(out.parent).toBe("devin-aaaa");
    expect(out.ownerEmail).toBeUndefined();
  });

  test("lists every linked key: outputs and the files around an edit", () => {
    expect(linkedKeys(updates).sort()).toEqual(
      [KEY, "editor_files/devin-aaaa/after.txt", "editor_files/devin-aaaa/before.txt"].sort(),
    );
  });

  test("lineDiff keeps one hunk", () => {
    expect(lineDiff("a\nb\nc", "a\nB\nc")).toBe("@@ line 2 @@\n-b\n+B");
  });
});

describe("the stored record", () => {
  test("joins consecutive chunks of the same reply only", () => {
    const chunk = (text: string, messageId: string) =>
      ev({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } }, 1);
    const out = convertSession(
      "devin-aaaa",
      [
        user("Hi", 0),
        chunk("Hel", "a"),
        chunk("lo", "a"),
        chunk("!", "a"),
        chunk("Next", "b"),
        ...shell("c1", "make", "out", "0", 2, KEY),
        chunk("Done", "b"),
      ],
      session,
      new Map(),
    );
    const records = normalized(DEVIN_FORMAT, JSON.stringify(out.document)) as unknown as Json[];
    expect(
      records.filter((r) => r.role === "assistant" && r.content).map((r) => r.content),
    ).toEqual(["Hello!", "Next", "Done"]);
  });
  test("a failed call keeps ok: false, and a cut output keeps its marker", () => {
    const out = convertSession(
      "devin-aaaa",
      [user("Run it.", 0), ...shell("c1", "make", "x".repeat(1000), "7", 1, KEY)],
      session,
      new Map(),
    );
    const records = normalized(DEVIN_FORMAT, JSON.stringify(out.document)) as unknown as Json[];
    const tool = records.find((r) => r.role === "tool");
    expect(tool?.ok).toBe(false);
    expect(String(tool?.content).endsWith(CUT_OUTPUT)).toBe(true);
  });

  const resultsOf = (out: { document: Json }) =>
    (out.document.steps as Json[]).flatMap((s) =>
      Array.isArray((s.observation as Json | undefined)?.results)
        ? ((s.observation as Json).results as Json[])
        : [],
    );
  const callsOf = (out: { document: Json }) =>
    (out.document.steps as Json[]).flatMap((s) =>
      Array.isArray(s.tool_calls) ? (s.tool_calls as Json[]) : [],
    );

  test("an edit of several files keeps each file's change, once", () => {
    const diff = (path: string, from: string, to: string) => ({
      type: "diff",
      path,
      oldText: from,
      newText: to,
    });
    const call = (status: string) =>
      ev(
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "e4",
          kind: "edit",
          status,
          content: [diff("/w/a.txt", "a\n", "A\n"), diff("/w/b.txt", "b\n", "B\n")],
        },
        1,
      );
    // Devin sends the call again when it completes: its files are not doubled.
    const out = convertSession(
      "devin-aaaa",
      [user("Edit both.", 0), call("in_progress"), call("completed")],
      session,
      new Map(),
    );
    expect(resultsOf(out).map((r) => r.content)).toEqual([
      "@@ line 1 @@\n-a\n+A\n\n@@ line 1 @@\n-b\n+B",
    ]);
    expect(callsOf(out)[0]?.arguments).toMatchObject({
      file_path: "/w/a.txt",
      file_paths: ["/w/a.txt", "/w/b.txt"],
    });
  });

  test("an edit's file missing its download is complete once a later update gives its text", () => {
    const linked = ev(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "e5",
        kind: "edit",
        status: "in_progress",
        content: [
          {
            type: "diff",
            path: "/w/a.txt",
            _meta: { "cognition.ai/contentsKey": "editor_files/devin-aaaa/gone.txt" },
          },
        ],
      },
      1,
    );
    const inline = ev(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "e5",
        kind: "edit",
        status: "completed",
        content: [{ type: "diff", path: "/w/a.txt", oldText: "a\n", newText: "A\n" }],
      },
      2,
    );
    const partial = convertSession("devin-aaaa", [user("Edit.", 0), linked], session, new Map());
    expect(partial.complete).toBe(false);
    const out = convertSession(
      "devin-aaaa",
      [user("Edit.", 0), linked, inline],
      session,
      new Map(),
    );
    expect(out.complete).toBe(true);
    expect(resultsOf(out).map((r) => r.content)).toEqual(["@@ line 1 @@\n-a\n+A"]);
  });

  test("an edit that also links its command's output keeps both", () => {
    const out = convertSession(
      "devin-aaaa",
      [
        user("Edit.", 0),
        ev(
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "e5",
            kind: "edit",
            status: "completed",
            rawOutput: "start of the output",
            content: [
              { type: "diff", path: "/w/a.txt", oldText: "a\n", newText: "A\n" },
              {
                type: "content",
                content: { type: "resource_link", _meta: { "cognition.ai/contentsKey": KEY } },
              },
            ],
          },
          1,
        ),
      ],
      session,
      new Map([[KEY, "the whole output"]]),
    );
    expect(resultsOf(out).map((r) => r.content)).toEqual([
      "@@ line 1 @@\n-a\n+A\n\nthe whole output",
    ]);
    expect(out.complete).toBe(true);
  });

  test("an edit whose files were too large to keep whole is named, not diffed, and complete", () => {
    const out = convertSession(
      "devin-aaaa",
      [user("Edit.", 0), edit("e6", "/w/big.txt", 1)],
      session,
      new Map([
        ["editor_files/devin-aaaa/before.txt", "head\n… [9 characters left out]\ntail"],
        ["editor_files/devin-aaaa/after.txt", "after"],
      ]),
      { oversized: new Set(["editor_files/devin-aaaa/before.txt"]) },
    );
    expect(resultsOf(out).map((r) => r.content)).toEqual([
      "Edited /w/big.txt (too large to show the change)",
    ]);
    expect(out.complete).toBe(true);
  });

  test("a sender with no Devin session id names no parent", () => {
    const out = convertSession(
      "devin-bbbb",
      [user("Hi.", 0, { id: "devin-bot", devinSessionId: "" }), reply("Hello.", 1)],
      session,
      new Map(),
    );
    expect(out.parent).toBeUndefined();
    expect((out.document.extra as Json).parent_session).toBeUndefined();
  });

  test("a rename alone makes a new revision", () => {
    const base = [user("Hi.", 0), reply("Hello.", 1)];
    const titled = (title: string) =>
      convertSession(
        "devin-aaaa",
        [
          ...base,
          { sessionId: "devin-aaaa", update: { sessionUpdate: "session_info_update", title } },
        ],
        session,
        new Map(),
      );
    const first = titled("New session");
    const renamed = titled("Fix the login flake");
    expect(first.revision).not.toBe(renamed.revision);
    expect(titled("New session").revision).toBe(first.revision);
    expect((renamed.document.extra as Json).title).toBe("Fix the login flake");
  });

  test("only the first message's sender makes a parent", () => {
    const out = convertSession(
      "devin-aaaa",
      [
        user("Start.", 0),
        user("Child done.", 1, { id: "devin-bot", devinSessionId: "cccc" }),
        reply("Thanks.", 2),
      ],
      session,
      new Map(),
    );
    expect(out.parent).toBeUndefined();
  });
});
