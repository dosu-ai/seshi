import { existsSync } from "node:fs";
import {
  type CaptureState,
  identifyFiled,
  readHead,
  sessionHistory,
  sessionKey,
} from "@seshi/capture";
import type { CaptureHost } from "@seshi/kit";
import { captureAgent } from "../capture-agents";

/** A pi session or its parent may have been filed only under the other
 * agent's name. Derive the same view as upload without queueing a copy. */
export async function piStatus(state: CaptureState, host: CaptureHost, name: string, id: string) {
  const known = state.sessions[sessionKey(name, id)];
  const agent = await captureAgent(name);
  const path = known?.path && existsSync(known.path) ? known.path : agent?.locate?.(id, host);
  if (!agent || !path || identifyFiled(agent, path, readHead(path), host)?.session_id !== id)
    return { state, session: known };
  return sessionHistory(
    agent,
    host,
    state,
    known ?? { agent: name, session_id: id, first_seen: "" },
    path,
  );
}
