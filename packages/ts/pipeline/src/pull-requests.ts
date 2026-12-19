/** The pull requests a trace records (`pull_requests` on its metadata), as redaction and review
 * left the records that show them. */

import { mergePullRequests, type NormalizedRecord, type PullRequestLink } from "@seshi/model";
import { type Redactor, redactTextWith, TOOL_CALL_MARKER } from "@seshi/redact";

/** The links a trace records, from the ones the upload showed (one per tool result, as the
 * format read them before redaction), merged to one per PR. A tool's link is kept only while the result
 * this trace stores still prints its URL, or when the org's `redact_tool_calls` blanked that
 * result whole (kept on purpose: a link names no more than the session's `repo`); a result
 * withheld, redacted by a rule or by review, or stored by an earlier trace gives none. Every link
 * is dropped when the rules would redact its URL. */
export function storedLinks(
  links: readonly PullRequestLink[] | undefined,
  write: readonly NormalizedRecord[],
  redactor: Redactor,
): PullRequestLink[] {
  if (!links || links.length === 0) return [];
  const results = new Map<string, string>();
  for (const record of write) {
    if (record.role !== "tool") continue;
    const content = (record as { content?: unknown }).content;
    results.set(record.tool_call_id, typeof content === "string" ? content : "");
  }
  // The rules see a link's URL as they would its record's text: a result `redact_tool_calls`
  // blanked never reached them, so they are run on the URL itself.
  const verdicts = new Map<string, boolean>();
  const unredacted = (link: PullRequestLink) => {
    const field = link.source === "agent" ? "text" : "tool_output";
    const key = `${field} ${link.url}`;
    let ok = verdicts.get(key);
    if (ok === undefined) {
      ok = redactTextWith(redactor, link.url, field).text === link.url;
      verdicts.set(key, ok);
    }
    return ok;
  };
  const shown = (link: PullRequestLink) => {
    if (link.source === "agent") return true;
    const content = link.tool_call_id === undefined ? undefined : results.get(link.tool_call_id);
    if (content === undefined) return false;
    return content === TOOL_CALL_MARKER || content.includes(link.url);
  };
  return mergePullRequests(links.filter((link) => shown(link) && unredacted(link)));
}
