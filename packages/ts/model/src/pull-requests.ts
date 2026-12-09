/** The pull requests (merge requests) a session shows, recorded on each trace's metadata
 * (`pull_requests`) so that analytics can tell which sessions opened which PRs. Found before
 * redaction, from two places: a record the agent wrote about it (Claude Code's `pr-link`, read by
 * its integration) and the URLs tool results print (`pullRequestsInRecords`). GitHub, GitLab and
 * Bitbucket, matched on the URL's path rather than its host, so GitHub Enterprise and self-hosted
 * GitLab count too. */

import { normalizeRemote } from "./exclude";
import type { PullRequestLink } from "./generated/trace";
import type { NormalizedRecord } from "./schemas/trajectory";

export type { PullRequestLink };

/** The most a trace records, created ones first: a tool that lists hundreds of PRs is noise. */
export const MAX_PULL_REQUESTS = 50;

/** The largest number a link may carry: anything past it is not a PR number. */
const MAX_NUMBER = 2 ** 31 - 1;

const HOST = String.raw`[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d{1,5})?`;
const PART = `[A-Za-z0-9_.-]+`;
/** The number, ended by something that is not part of a path segment's name. */
const NUMBER = String.raw`(\d{1,10})(?![A-Za-z0-9_-])`;

interface Shape {
  pattern: RegExp;
  /** The repository's remote, as `normalizeRemote` takes it, from the match. */
  repo: (m: RegExpExecArray) => string;
}

/** Most specific first: a URL is taken by the first shape it matches. */
const SHAPES: readonly Shape[] = [
  {
    // GitLab, groups nested to any depth: https://gitlab.com/acme/team/app/-/merge_requests/7
    pattern: new RegExp(
      `https?://(${HOST})/((?:${PART}/)+${PART})/-/merge_requests/${NUMBER}`,
      "g",
    ),
    repo: (m) => `${m[1]}/${m[2]}`,
  },
  {
    // Bitbucket Data Center: https://git.acme.com/projects/ENG/repos/app/pull-requests/7, whose
    // clone URL is https://git.acme.com/scm/eng/app.git.
    pattern: new RegExp(
      `https?://(${HOST})/projects/(${PART})/repos/(${PART})/pull-requests/${NUMBER}`,
      "g",
    ),
    repo: (m) => `${m[1]}/scm/${m[2]}/${m[3]}`,
  },
  {
    // Bitbucket Cloud: https://bitbucket.org/acme/app/pull-requests/7
    pattern: new RegExp(`https?://(${HOST})/(${PART})/(${PART})/pull-requests/${NUMBER}`, "g"),
    repo: (m) => `${m[1]}/${m[2]}/${m[3]}`,
  },
  {
    // GitHub and GitHub Enterprise: https://github.com/acme/app/pull/7
    pattern: new RegExp(`https?://(${HOST})/(${PART})/(${PART})/pull/${NUMBER}`, "g"),
    repo: (m) => `${m[1]}/${m[2]}/${m[3]}`,
  },
];

/** The public hosts that also serve their links under `www.`, where no clone is ever named. */
const WWW_ALIASES = /^www\.(?=(?:github\.com|gitlab\.com|bitbucket\.org)\/)/;

/** A PR's repository as `normalizeRemote` names a clone of it; `www.github.com` (and GitLab's
 * and Bitbucket's) named as the host itself, so one PR is one repository. Any other host is kept
 * as written, as a session's `repo` keeps it. */
function repoOf(remote: string): string {
  return normalizeRemote(`https://${remote}`).replace(WWW_ALIASES, "");
}

export interface PullRequestRef {
  repo: string;
  number: number;
  url: string;
}

/** What every shape's path holds before its number: text without it (nearly every tool result)
 * is not scanned four times. */
const MAYBE = /\/(?:pull|merge_requests|pull-requests)\/\d/;

/** Every pull request URL in `text`, each once, in the order they first appear. */
export function pullRequestUrls(text: string): PullRequestRef[] {
  return scan(text).map((f) => f.ref);
}

/** Each pull request in `text` once, as first written, with where it first and last appears
 * (however each time it is spelled). */
function scan(text: string): { at: number; last: number; ref: PullRequestRef }[] {
  if (!MAYBE.test(text)) return [];
  const found: { at: number; last: number; ref: PullRequestRef }[] = [];
  const byKey = new Map<string, { at: number; last: number; ref: PullRequestRef }>();
  // Every shape starts at `http(s)://` and holds no `//` after it, so two matches overlap only
  // when they start at the same place: a URL another shape took first is skipped by its start.
  const taken = new Set<number>();
  for (const shape of SHAPES) {
    shape.pattern.lastIndex = 0;
    for (let m = shape.pattern.exec(text); m !== null; m = shape.pattern.exec(text)) {
      const start = m.index;
      if (taken.has(start)) continue;
      taken.add(start);
      const number = Number(m[m.length - 1]);
      if (!Number.isSafeInteger(number) || number < 1 || number > MAX_NUMBER) continue;
      const repo = repoOf(shape.repo(m));
      const key = `${repo}#${number}`;
      const had = byKey.get(key);
      if (had) {
        if (start < had.at) {
          had.at = start;
          had.ref = { repo, number, url: m[0] };
        }
        had.last = Math.max(had.last, start);
        continue;
      }
      const entry = { at: start, last: start, ref: { repo, number, url: m[0] } };
      byKey.set(key, entry);
      found.push(entry);
    }
  }
  return found.sort((a, b) => a.at - b.at);
}

/** The pull request a URL names, or undefined when it names none. */
export function pullRequestOfUrl(url: string): PullRequestRef | undefined {
  const [first] = pullRequestUrls(url);
  return first;
}

/** Commands and tools that open a pull request: what one of them prints is one it created. */
const CREATE_COMMAND =
  /(?:^|[\s;&|(`"'])(?:gh\s+pr\s+create|glab\s+mr\s+create|hub\s+pull-request)(?=\s|$|["'`;&|)])/;
const CREATE_TOOL = /create[_-]?(?:pull[_-]?request|merge[_-]?request)/i;
/** `gh pr create`'s answer when the branch already has one: it names that PR, which it did not
 * open. */
const ALREADY_EXISTS = /(?:pull|merge) request[^\n]*already exists/i;

interface Call {
  name: string;
  args: string;
}

/** Whether a call opens a pull request: a create command in a shell, or a create tool (the
 * GitHub and GitLab MCP servers' `create_pull_request`, `create_merge_request`). */
function createsPullRequest(call: Call): boolean {
  if (CREATE_TOOL.test(call.name)) return true;
  return CREATE_COMMAND.test(commandText(call.args));
}

/** The argument keys a shell tool takes its command under, whatever their case: the ones the
 * sensitive-file rules read commands from (`@seshi/redact`'s `sensitive.ts`), such as Claude
 * Code's `command`, Codex's `cmd` and Antigravity's `CommandLine`. A call with none of them (a
 * search whose pattern is `gh pr create`) runs no command. */
const COMMAND_KEYS = new Set([
  "command",
  "cmd",
  "script",
  "commands",
  "commandline",
  "command_line",
]);

/** The command a call runs, as text: its command key's string, or its argv joined; empty for a
 * call that runs none, or whose arguments are not a JSON object (a freeform tool's input, such as
 * a patch, is not a command). */
function commandText(args: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(args);
  } catch {
    return "";
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "";
  const parts: string[] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (!COMMAND_KEYS.has(key.toLowerCase())) continue;
    if (typeof value === "string") parts.push(value);
    else if (Array.isArray(value)) {
      parts.push(value.filter((v): v is string => typeof v === "string").join(" "));
    }
  }
  return parts.join("\n");
}

/** Whether a result is a create tool's JSON answer naming the PR (`html_url`, `web_url`). */
function answersWithPr(content: string): boolean {
  if (!content.trimStart().startsWith("{")) return false;
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    return ["html_url", "web_url"].some((k) => typeof parsed?.[k] === "string");
  } catch {
    return false;
  }
}

/** The pull request a create call's result names as the one it opened: the `html_url` or
 * `web_url` of a create tool's JSON answer (whose other fields, such as the body, may mention
 * other PRs), else the last URL it prints (`gh pr create` prints the new PR's URL last). */
function madeBy(
  content: string,
  found: readonly { last: number; ref: PullRequestRef }[],
): PullRequestRef | undefined {
  const same = (a: PullRequestRef, b: PullRequestRef) => a.repo === b.repo && a.number === b.number;
  try {
    const parsed = JSON.parse(content) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      for (const key of ["html_url", "web_url"]) {
        const value = (parsed as Record<string, unknown>)[key];
        const ref = typeof value === "string" ? pullRequestOfUrl(value) : undefined;
        if (ref) return found.find((f) => same(f.ref, ref))?.ref ?? ref;
      }
    }
  } catch {
    // Not JSON: a command's output.
  }
  let made: { last: number; ref: PullRequestRef } | undefined;
  for (const f of found) if (!made || f.last > made.last) made = f;
  return made?.ref;
}

/** The pull requests tool results in `records` print, one link per result and PR (merge them
 * with `mergePullRequests`): `created` for the one PR a call that opens one made, when it did not
 * fail, `referenced` otherwise. Read before redaction. */
export function pullRequestsInRecords(records: readonly NormalizedRecord[]): PullRequestLink[] {
  const calls = new Map<string, Call>();
  const links: PullRequestLink[] = [];
  for (const record of records) {
    if (record.role === "assistant" && "tool_calls" in record && Array.isArray(record.tool_calls)) {
      for (const call of record.tool_calls) {
        if (typeof call?.id === "string") {
          calls.set(call.id, {
            name: typeof call.name === "string" ? call.name : "",
            args: typeof call.args === "string" ? call.args : "",
          });
        }
      }
      continue;
    }
    if (record.role !== "tool") continue;
    const {
      content,
      tool_call_id: id,
      timestamp,
      ok,
    } = record as {
      content?: unknown;
      tool_call_id?: unknown;
      timestamp?: unknown;
      ok?: unknown;
    };
    if (typeof content !== "string" || typeof id !== "string") continue;
    const found = scan(content);
    if (found.length === 0) continue;
    const call = calls.get(id);
    // A create tool's JSON answer names the PR it made; only a command's output (or an error
    // that is not that answer) can be `gh pr create`'s "already exists".
    const failed = ok === false || (!answersWithPr(content) && ALREADY_EXISTS.test(content));
    const made =
      call !== undefined && createsPullRequest(call) && !failed
        ? madeBy(content, found)
        : undefined;
    for (const { ref } of found) {
      const created = made !== undefined && made.repo === ref.repo && made.number === ref.number;
      links.push({
        ...ref,
        relation: created ? "created" : "referenced",
        source: "tool_output",
        tool_call_id: id,
        ...(typeof timestamp === "string" && timestamp !== "" ? { at: timestamp } : {}),
      });
    }
  }
  return links;
}

/** Whether `a` says more than `b` about the same pull request: created over referenced, then
 * the agent's own record over a tool's output. */
function stronger(a: PullRequestLink, b: PullRequestLink): boolean {
  if (a.relation !== b.relation) return a.relation === "created";
  return a.source === "agent" && b.source !== "agent";
}

/** The earlier of two times, compared as instants; one that does not parse loses to one that
 * does. */
function earliest(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined || b === undefined) return a ?? b;
  const x = Date.parse(a);
  const y = Date.parse(b);
  if (Number.isNaN(x)) return Number.isNaN(y) ? a : b;
  if (Number.isNaN(y)) return a;
  return y < x ? b : a;
}

/** One link per repository and number, in the order they first appear: the strongest one, with
 * the earliest time and a tool call id where only another link had one. At most
 * `MAX_PULL_REQUESTS`, created ones kept first. */
export function mergePullRequests(
  ...lists: readonly (readonly PullRequestLink[] | undefined)[]
): PullRequestLink[] {
  const byKey = new Map<string, PullRequestLink>();
  for (const list of lists) {
    for (const link of list ?? []) {
      const key = `${link.repo}#${link.number}`;
      const had = byKey.get(key);
      if (!had) {
        byKey.set(key, { ...link });
        continue;
      }
      const best = stronger(link, had) ? { ...link } : { ...had };
      const at = earliest(had.at, link.at);
      if (at !== undefined) best.at = at;
      else delete best.at;
      const callId = best.tool_call_id ?? had.tool_call_id ?? link.tool_call_id;
      if (callId !== undefined) best.tool_call_id = callId;
      byKey.set(key, best);
    }
  }
  const all = [...byKey.values()];
  if (all.length <= MAX_PULL_REQUESTS) return all;
  const created = all.filter((l) => l.relation === "created");
  const rest = all.filter((l) => l.relation !== "created");
  const kept = new Set([...created, ...rest].slice(0, MAX_PULL_REQUESTS));
  return all.filter((l) => kept.has(l));
}
