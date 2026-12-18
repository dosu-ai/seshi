import { type CaptureState, sessionKey, sharedLogHistory } from "@seshi/capture";
import type { CaptureHost } from "@seshi/kit";
import { captureAgent } from "../capture-agents";

/** A pi or Oh My Pi session as it is judged (`sharedLogHistory`), without queueing a copy. */
export async function piStatus(state: CaptureState, host: CaptureHost, name: string, id: string) {
  const known = state.sessions[sessionKey(name, id)];
  const agent = await captureAgent(name);
  const history =
    agent &&
    sharedLogHistory(agent, host, state, known ?? { agent: name, session_id: id, first_seen: "" });
  return history ?? { state, session: known };
}
