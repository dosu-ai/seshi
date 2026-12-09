/** The pull requests a Claude Code session opened, as Claude Code records them itself: when a
 * session creates a PR (`gh pr create`, the GitHub tools), it appends a `pr-link` row to its
 * transcript, which `claude --from-pr` reads back:
 * `{"type":"pr-link","sessionId":"…","prNumber":412,"prUrl":"https://github.com/acme/app/pull/412","prRepository":"acme/app","timestamp":"…"}`.
 * The library that normalizes the transcript skips the row, so it is read here. */

import { normalizeRemote, type PullRequestLink, pullRequestOfUrl } from "@seshi/model";

/** The repository a link names: from its URL, else its host and `prRepository`. */
function repoOf(url: string, repository: unknown): { repo: string; number?: number } | undefined {
  const ref = pullRequestOfUrl(url);
  if (ref) return { repo: ref.repo, number: ref.number };
  if (typeof repository !== "string" || repository === "") return undefined;
  try {
    return { repo: normalizeRemote(`${new URL(url).host}/${repository}`) };
  } catch {
    return undefined;
  }
}

/** Every `pr-link` row in `transcript` (a whole log or a chunk of one), as links the session
 * created. A line that is not one, or not whole, is skipped. */
export function claudeCodePullRequests(transcript: string): PullRequestLink[] {
  const links: PullRequestLink[] = [];
  for (const line of transcript.split("\n")) {
    if (!line.includes('"pr-link"')) continue;
    let row: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
      row = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    if (row.type !== "pr-link" || typeof row.prUrl !== "string") continue;
    const named = repoOf(row.prUrl, row.prRepository);
    const number = typeof row.prNumber === "number" ? row.prNumber : named?.number;
    if (!named || number === undefined || !Number.isSafeInteger(number) || number < 1) continue;
    links.push({
      repo: named.repo,
      number,
      url: row.prUrl,
      relation: "created",
      source: "agent",
      ...(typeof row.timestamp === "string" && row.timestamp !== "" ? { at: row.timestamp } : {}),
    });
  }
  return links;
}
