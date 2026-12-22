import type { FormatRegistry } from "@seshi/formats";
import type {
  RebuildMode,
  RebuildStart,
  RebuildsStatus,
  SessionMetadata,
  StaleSession,
  StaleSessionsPage,
} from "@seshi/model";
import { readRebuilds, recordRebuilds, type Store } from "@seshi/store";
import { listSessions } from "./ingest";

/** The session as a stale one, or undefined when it is current (or has nothing stored). */
export function staleSession(
  metadata: SessionMetadata,
  formats: FormatRegistry,
): StaleSession | undefined {
  if (metadata.status !== "stored" || !metadata.head) return undefined;
  const builtWith = metadata.normalizer?.format_version;
  if (!formats.isStale(metadata.format, builtWith)) return undefined;
  return {
    format: metadata.format,
    session_id: metadata.session_id,
    ...(builtWith !== undefined ? { built_with: builtWith } : {}),
    current: formats.versionOf(metadata.format) as string,
  };
}

/** One page of `owner`'s sessions, keeping the stale ones. Paged as `listSessions` is (by key),
 * so a page can hold none and still be `truncated`. `only` keeps the stale sessions of these
 * formats alone (the rebuilds open with `capture.rebuilds = "manual"`): with none, nothing is
 * looked at. */
export async function staleSessions(
  store: Store,
  owner: string,
  formats: FormatRegistry,
  options: { after?: string; limit?: number; only?: ReadonlySet<string> } = {},
): Promise<StaleSessionsPage> {
  const { only } = options;
  if (only?.size === 0) return { sessions: [], cursor: undefined, truncated: false };
  const page = await listSessions(store, owner, {
    ...(options.after !== undefined ? { startAfter: options.after } : {}),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
  });
  const sessions = page.sessions
    .map((m) => staleSession(m, formats))
    .filter((s): s is StaleSession => s !== undefined && (only?.has(s.format) ?? true));
  return { sessions, cursor: page.cursor, truncated: page.truncated };
}

/** Each format `formats` reads, its current normalizer version, and whether its stale sessions
 * are listed in `mode`: always when automatic; when manual, only while the last rebuild an
 * admin started for it is for the version current, so a later one waits for another start. */
export async function rebuildsStatus(
  store: Store,
  formats: FormatRegistry,
  mode: RebuildMode,
): Promise<RebuildsStatus> {
  return statusOf(await readRebuilds(store), formats, mode);
}

/** The formats whose stale sessions `GET /v1/sessions/stale` lists with manual rebuilds. */
export async function openRebuilds(store: Store, formats: FormatRegistry): Promise<Set<string>> {
  const { formats: each } = await rebuildsStatus(store, formats, "manual");
  return new Set(each.filter((f) => f.open).map((f) => f.format));
}

/** Start rebuilds of `names` at their current normalizer versions, by `by` at `at`: with manual
 * rebuilds, their stale sessions are listed from now on, until a format's version moves on. */
export async function startRebuilds(
  store: Store,
  formats: FormatRegistry,
  mode: RebuildMode,
  names: readonly string[],
  by: string,
  at: string,
): Promise<RebuildsStatus> {
  const started = Object.fromEntries(
    names.map((format): [string, RebuildStart] => [
      format,
      { version: formats.versionOf(format) as string, at, by },
    ]),
  );
  return statusOf(await recordRebuilds(store, started), formats, mode);
}

function statusOf(
  started: Record<string, RebuildStart>,
  formats: FormatRegistry,
  mode: RebuildMode,
): RebuildsStatus {
  return {
    mode,
    formats: [...formats.sources].sort().map((format) => {
      const current = formats.versionOf(format) as string;
      const last = Object.hasOwn(started, format) ? started[format] : undefined;
      return {
        format,
        current,
        open: mode === "automatic" || last?.version === current,
        ...(last ? { started: last } : {}),
      };
    }),
  };
}
