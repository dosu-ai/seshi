/** Where a Claude Code session compacted its context.
 *
 * On `/compact`, or when the context fills up, Claude Code asks the model for a summary of the
 * conversation so far and goes on with that summary in place of it. The transcript keeps
 * everything: the turns before, a `compact_boundary` system row, then the summary as a user row
 * marked `isCompactSummary`, then the turns after. The library normalizes the summary to a plain
 * user record, as if the member had typed it, and nothing says the model no longer sees what came
 * before. So the summary's record is labelled `compaction` (from here on the model was sent this
 * and what follows, not the records before it) and `synthetic` (Claude Code wrote it, not the
 * member). Line for line, so a chunk normalizes as the whole log does. */

import type { Injected, RecordLabels } from "@seshi/formats";

const MARKER = '"isCompactSummary"';

const LABELS: RecordLabels = { synthetic: true, compaction: true };

export function compactionSummaries(transcript: string): Injected {
  const labels = new Map<string, RecordLabels>();
  if (!transcript.includes(MARKER)) return { transcript, labels };
  for (const line of transcript.split("\n")) {
    if (!line.includes(MARKER)) continue;
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      if (row.type === "user" && row.isCompactSummary === true && typeof row.uuid === "string") {
        labels.set(row.uuid, LABELS);
      }
    } catch {}
  }
  return { transcript, labels };
}
