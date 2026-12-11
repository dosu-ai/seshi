/** A hook table in Claude Code's shape, which Devin and Factory Droid share:
 * `{ <event>: [{ matcher?, hooks: [{ type, command, timeout }] }] }`. Install and uninstall change
 * only seshi's hooks; everything else, readable or not, stays as it is. */

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether a hook is seshi's. */
export type OwnHook = (hook: unknown) => boolean;

/** `config`'s hooks. Throws on a value that is not an object, which a write would lose. */
export function hookTable(config: Json, where: string): Json {
  const hooks = config.hooks;
  if (hooks === undefined) return {};
  if (!isObject(hooks)) throw new Error(`${where} has a 'hooks' that is not an object`);
  return hooks;
}

/** Every hook an event lists, across its groups. */
export function eventHooks(table: Json, event: string): unknown[] {
  const groups = table[event];
  return Array.isArray(groups)
    ? groups.flatMap((group) => (isObject(group) && Array.isArray(group.hooks) ? group.hooks : []))
    : [];
}

export function eventsWithOurs(table: Json, events: readonly string[], ours: OwnHook): string[] {
  return events.filter((event) => eventHooks(table, event).some(ours));
}

/** `table` with seshi's hook for each of `events`, one per matcher. `hook` rewrites one already
 * there in place, and is given it to keep its settings; a new one goes last, in its own group.
 * Throws on an event that is not a list rather than lose it. */
export function withOurHooks(
  table: Json,
  events: readonly string[],
  ours: OwnHook,
  hook: (event: string, found?: Json) => Json,
  where: string,
): Json {
  const out: Json = { ...table };
  for (const event of events) {
    const groups = table[event] ?? [];
    if (!Array.isArray(groups)) {
      throw new Error(`${where} has hooks for ${event} that are not a list of groups`);
    }
    const matchers = new Set<unknown>();
    const next = groups.flatMap((group) => {
      const list = isObject(group) ? group.hooks : undefined;
      if (!Array.isArray(list)) return [group];
      const kept = list.flatMap((entry) => {
        if (!ours(entry)) return [entry];
        const matcher = (group as Json).matcher;
        if (matchers.has(matcher)) return [];
        matchers.add(matcher);
        return [hook(event, isObject(entry) ? entry : undefined)];
      });
      return kept.length > 0 || list.length === 0 ? [{ ...(group as Json), hooks: kept }] : [];
    });
    if (matchers.size === 0) next.push({ hooks: [hook(event)] });
    out[event] = next;
  }
  return out;
}

/** Sets `key` as `out`'s own entry: plain assignment of `__proto__`, which JSON can hold as an
 * event, would change `out`'s prototype instead. */
const put = (out: Json, key: string, value: unknown) =>
  Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });

/** `table` without seshi's hooks. Only a group or event this empties goes; one already empty, or
 * one it cannot read, stays. `touched`: whether any hook went. */
export function withoutOurHooks(table: Json, ours: OwnHook): { table: Json; touched: boolean } {
  const out: Json = {};
  let touched = false;
  for (const [event, groups] of Object.entries(table)) {
    if (!Array.isArray(groups)) {
      put(out, event, groups);
      continue;
    }
    const kept: unknown[] = [];
    for (const group of groups) {
      const list = isObject(group) ? group.hooks : undefined;
      if (!Array.isArray(list)) {
        kept.push(group);
        continue;
      }
      const left = list.filter((entry) => !ours(entry));
      if (left.length === list.length) {
        kept.push(group);
        continue;
      }
      touched = true;
      if (left.length > 0) kept.push({ ...(group as Json), hooks: left });
    }
    if (kept.length > 0 || groups.length === 0) put(out, event, kept);
  }
  return { table: out, touched };
}

/** `config` with `table` as its hooks, or without `hooks` once the table is empty. */
export function withHookTable(config: Json, table: Json): Json {
  const { hooks: _, ...rest } = config;
  return Object.keys(table).length > 0 ? { ...config, hooks: table } : rest;
}
