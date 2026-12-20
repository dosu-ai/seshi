import { type CaptureState, judgedBy, sessionKey } from "@seshi/capture";
import type { CaptureHost } from "@seshi/kit";
import { captureAgent } from "../capture-agents";

/** A pi or Oh My Pi session as it is judged (`judgedBy`), without queueing a copy. Its own module
 * so the status line loads the agents only for such a session. */
export async function piStatus(state: CaptureState, host: CaptureHost, name: string, id: string) {
  const known = state.sessions[sessionKey(name, id)];
  const agent = await captureAgent(name);
  if (!agent) return { state, session: known, held: false };
  return judgedBy(
    agent,
    host,
    state,
    known,
    known ?? { agent: name, session_id: id, first_seen: "" },
  );
}
