/** The sessions a Devin document embeds, under the ids the store files them by: its subagents,
 * split as the store splits an ATIF document. Loaded by the uploader only. */

import { ATIF_FORMAT } from "@seshi/formats";

export function embeddedDevinSessions(text: string, sessionId: string): string[] {
  return ATIF_FORMAT.split?.(text, sessionId)?.sessions.map((s) => s.session_key) ?? [];
}
