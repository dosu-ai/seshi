/** The folders an agent's transcript says its session moved to (`CaptureAgent.folders`), read in
 * pieces of whole lines, so the uploader and `seshi upload` judge a session by each. */

import type { Hash } from "node:crypto";
import { readSync } from "node:fs";
import type { CaptureAgent } from "@seshi/kit";

const PIECE_BYTES = 1024 * 1024;

export interface FoldersRead {
  folders: string[];
  /** The offset read up to: the end of the last whole line before `size`. */
  offset: number;
}

/** What `agent.folders` finds in the open file `fd` from byte `from` up to `size`, whole lines
 * only; undefined when the agent reads none or the file cannot be read. A line longer than a
 * piece is read whole (the piece grows to hold it), never passed over unread. `hash` takes in
 * the bytes read, up to `offset`. */
export function readFolders(
  agent: CaptureAgent,
  fd: number,
  from: number,
  size: number,
  hash?: Hash,
): FoldersRead | undefined {
  if (!agent.folders) return undefined;
  const folders: string[] = [];
  let offset = from;
  try {
    let buffer = Buffer.alloc(PIECE_BYTES);
    while (offset < size) {
      const got = readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
      const end = buffer.subarray(0, got).lastIndexOf(10);
      if (end !== -1) {
        hash?.update(buffer.subarray(0, end + 1));
        folders.push(...agent.folders(buffer.subarray(0, end + 1).toString("utf8")));
        offset += end + 1;
      } else if (got === buffer.length) {
        // One line longer than the piece: read it again in a piece twice as long.
        buffer = Buffer.alloc(buffer.length * 2);
      } else {
        // A line not finished yet: read when it is.
        break;
      }
    }
  } catch {
    return undefined;
  }
  return { folders, offset };
}
