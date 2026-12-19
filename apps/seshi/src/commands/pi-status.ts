import { type CaptureState, HELD, sessionKey, sharedLogHistory } from "@seshi/capture";
import type { CaptureHost } from "@seshi/kit";
import { captureAgent } from "../capture-agents";

/** A pi or Oh My Pi session as it is judged (`sharedLogHistory`), without queueing a copy;
 * `held`, said in place of a decision to capture, when the uploader holds it. */
export async function piStatus(state: CaptureState, host: CaptureHost, name: string, id: string) {
  const known = state.sessions[sessionKey(name, id)];
  const agent = await captureAgent(name);
  const history =
    agent &&
    sharedLogHistory(agent, host, state, known ?? { agent: name, session_id: id, first_seen: "" });
  if (!history) return { state, session: known, held: undefined };
  return { ...history, held: history.unreadable ? HELD : undefined };
}
