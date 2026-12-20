/** The pull requests a Claude Code session opened, as Claude Code records them itself: when a
 * session creates a PR (`gh pr create`, the GitHub tools), it appends a `pr-link` row to its
 * transcript, which `claude --from-pr` reads back:
 * `{"type":"pr-link","sessionId":"…","prNumber":412,"prUrl":"https://github.com/acme/app/pull/412","prRepository":"acme/app","timestamp":"…"}`.
 * The library that normalizes the transcript skips the row, so it is read here. */

import { isJsonObject } from "@seshi/kit";
import { normalizeRemote, type PullRequestLink, pullRequestOfUrl } from "@seshi/model";

/** The pull request a link names: from its URL (stored as the URL matched), else, for an
 * http(s) URL of another shape, its host and `prRepository`. */
function refOf(
  url: string,
  repository: unknown,
): { repo: string; url: string; number?: number } | undefined {
  const ref = pullRequestOfUrl(url);
  if (ref) return ref;
  if (typeof repository !== "string" || repository === "") return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
    return { repo: normalizeRemote(`https://${parsed.host}/${repository}`), url: parsed.href };
  } catch {
    return undefined;
  }
}

/** Every `pr-link` row in `transcript` (a whole log or a chunk of one), as links the session
 * created. A line that is not one, or not whole, is skipped. */
export function claudeCodePullRequests(transcript: string): PullRequestLink[] {
  const links: PullRequestLink[] = [];
  // Only the lines that name the row are split out: nearly every transcript has none.
  for (let at = transcript.indexOf('"pr-link"'); at !== -1; ) {
    const start = transcript.lastIndexOf("\n", at) + 1;
    const newline = transcript.indexOf("\n", at);
    const end = newline === -1 ? transcript.length : newline;
    const line = transcript.slice(start, end);
    at = newline === -1 ? -1 : transcript.indexOf('"pr-link"', end);
    let row: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!isJsonObject(parsed)) continue;
      row = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    if (row.type !== "pr-link" || typeof row.prUrl !== "string") continue;
    const named = refOf(row.prUrl, row.prRepository);
    const number = typeof row.prNumber === "number" ? row.prNumber : named?.number;
    if (!named || number === undefined || !Number.isSafeInteger(number) || number < 1) continue;
    links.push({
      repo: named.repo,
      number,
      url: named.url,
      relation: "created",
      source: "agent",
      ...(typeof row.timestamp === "string" && row.timestamp !== "" ? { at: row.timestamp } : {}),
    });
  }
  return links;
}
