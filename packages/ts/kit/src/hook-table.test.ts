import { describe, expect, it } from "vitest";
import {
  eventHooks,
  eventsWithOurs,
  hookTable,
  withHookTable,
  withOurHooks,
  withoutOurHooks,
} from "./hook-table";

const ours = (hook: unknown) =>
  typeof hook === "object" && hook !== null && (hook as { command?: unknown }).command === "ours";
const hook = (_event: string, found?: Record<string, unknown>) =>
  found ? { ...found, command: "ours" } : { type: "command", command: "ours", timeout: 30 };
const theirs = { type: "command", command: "theirs" };

describe("a hook table in Claude Code's shape", () => {
  it("reads the config's hooks, refusing one that is not an object", () => {
    expect(hookTable({}, "x")).toEqual({});
    expect(hookTable({ hooks: { Stop: [] } }, "x")).toEqual({ Stop: [] });
    expect(() => hookTable({ hooks: [] }, "settings.json")).toThrow(
      "settings.json has a 'hooks' that is not an object",
    );
  });

  it("adds seshi's hook in a group of its own, after anyone else's", () => {
    const table = { Stop: [{ hooks: [theirs] }] };
    expect(withOurHooks(table, ["Stop", "SessionEnd"], ours, hook, "x")).toEqual({
      Stop: [{ hooks: [theirs] }, { hooks: [{ type: "command", command: "ours", timeout: 30 }] }],
      SessionEnd: [{ hooks: [{ type: "command", command: "ours", timeout: 30 }] }],
    });
    expect(table).toEqual({ Stop: [{ hooks: [theirs] }] });
  });

  it("rewrites seshi's hook in place, one per matcher, keeping its settings", () => {
    const table = {
      Stop: [
        { matcher: "a", hooks: [theirs, { command: "ours", timeout: 5 }] },
        { matcher: "a", hooks: [{ command: "ours" }] },
        { matcher: "b", hooks: [{ command: "ours", timeout: 9 }] },
      ],
    };
    const ours5 = (h: unknown) =>
      ours(h) || (h as { command?: string }).command?.startsWith("old") === true;
    expect(withOurHooks(table, ["Stop"], ours5, hook, "x")).toEqual({
      Stop: [
        { matcher: "a", hooks: [theirs, { command: "ours", timeout: 5 }] },
        { matcher: "b", hooks: [{ command: "ours", timeout: 9 }] },
      ],
    });
  });

  it("refuses an event it cannot read at install, and leaves groups it does not understand", () => {
    expect(() => withOurHooks({ Stop: { hooks: [] } }, ["Stop"], ours, hook, "f.json")).toThrow(
      "f.json has hooks for Stop that are not a list of groups",
    );
    const odd = { Stop: [null, "x", { matcher: "m" }, { hooks: "x" }] };
    expect(withOurHooks(odd, ["Stop"], ours, hook, "x").Stop).toEqual([
      ...odd.Stop,
      { hooks: [{ type: "command", command: "ours", timeout: 30 }] },
    ]);
  });

  it("takes seshi's hooks out, and only what that empties", () => {
    const table = {
      Stop: [{ hooks: [theirs, { command: "ours" }] }, { hooks: [{ command: "ours" }] }],
      SessionEnd: [{ hooks: [{ command: "ours" }] }],
      Empty: [],
      Group: [{ hooks: [] }],
      Odd: { hooks: [{ command: "ours" }] },
      Notify: [{ matcher: "m" }],
    };
    expect(withoutOurHooks(table, ours)).toEqual({
      table: {
        Stop: [{ hooks: [theirs] }],
        Empty: [],
        Group: [{ hooks: [] }],
        Odd: { hooks: [{ command: "ours" }] },
        Notify: [{ matcher: "m" }],
      },
      touched: true,
    });
    expect(withoutOurHooks({ Empty: [], Stop: [{ hooks: [theirs] }] }, ours)).toEqual({
      table: { Empty: [], Stop: [{ hooks: [theirs] }] },
      touched: false,
    });
  });

  it("keeps an event named __proto__ as an entry of its own", () => {
    const table = JSON.parse(
      '{"__proto__":[{"hooks":[{"command":"theirs"}]}],"Stop":[{"hooks":[{"command":"ours"}]}]}',
    );
    const out = withoutOurHooks(table, ours);
    expect(out.touched).toBe(true);
    expect(Object.getPrototypeOf(out.table)).toBe(Object.prototype);
    expect(JSON.parse(JSON.stringify(out.table))).toEqual(
      JSON.parse('{"__proto__":[{"hooks":[{"command":"theirs"}]}]}'),
    );
    expect(JSON.stringify(out.table)).toBe('{"__proto__":[{"hooks":[{"command":"theirs"}]}]}');
  });

  it("lists an event's hooks and the events with seshi's", () => {
    const table = { Stop: [{ hooks: [theirs] }, null, { hooks: [{ command: "ours" }] }], End: "x" };
    expect(eventHooks(table, "Stop")).toEqual([theirs, { command: "ours" }]);
    expect(eventHooks(table, "End")).toEqual([]);
    expect(eventsWithOurs(table, ["Stop", "End", "Start"], ours)).toEqual(["Stop"]);
  });

  it("drops hooks from the config once the table is empty, and keeps its place otherwise", () => {
    expect(withHookTable({ a: 1, hooks: { x: [] }, b: 2 }, {})).toEqual({ a: 1, b: 2 });
    expect(Object.keys(withHookTable({ a: 1, hooks: {}, b: 2 }, { x: [] }))).toEqual([
      "a",
      "hooks",
      "b",
    ]);
  });
});
