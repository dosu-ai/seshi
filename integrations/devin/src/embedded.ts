/** Its subagents, under the ids the store splits an ATIF document into. Loaded by the uploader
 * only. */

import { ATIF_FORMAT } from "@seshi/formats";

export function embeddedDevinSessions(text: string, sessionId: string): string[] {
  return ATIF_FORMAT.split?.(text, sessionId)?.sessions.map((s) => s.session_key) ?? [];
}
