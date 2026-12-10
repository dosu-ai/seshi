import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOOL_CALL_MARKER } from "@seshi/kit";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readDevinSession } from "./db";
import { devinDataDir } from "./paths";
import { devinFixture, writeDevinDb } from "./testing";
import { redactDevinToolCalls } from "./tool-calls";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "seshi-devin-"));
  const host = { env: {}, home, platform: "darwin" as const };
  writeDevinDb(join(devinDataDir(host), "sessions.db"), [devinFixture("dawn-lilac")]);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

// biome-ignore lint/suspicious/noExplicitAny: a test walks ATIF steps by path
type Step = Record<string, any>;

it("keeps what the person and the model said, and only the shape of tools, Devin's text and subagents", () => {
  const host = { env: {}, home, platform: "darwin" as const };
  const document = readDevinSession(host, "dawn-lilac").transcript;
  const out = JSON.parse(redactDevinToolCalls(document));
  const before = JSON.parse(document);
  expect(out.session_id).toBe(before.session_id);
  expect(out.extra).toEqual(before.extra);
  expect(out.agent).toEqual(before.agent);
  const steps = out.steps as Step[];
  const user = steps.find((s) => s.source === "user") as Step;
  expect(user.message).toBe(before.steps.find((s: Step) => s.source === "user").message);
  // Devin's environment notice is its own text.
  for (const s of steps.filter((s) => s.source === "system"))
    expect(s.message).toBe(TOOL_CALL_MARKER);
  const agent = steps.find((s) => s.reasoning_content && s.message) as Step;
  expect(agent.message).toBe("Now I'll read calc.py to add the function.");
  const exec = steps.find((s) => s.tool_calls?.[0]?.function_name === "exec") as Step;
  expect(exec.tool_calls[0]).toEqual({
    tool_call_id: "call_b3d9644fd974d336",
    function_name: "exec",
    arguments: { command: TOOL_CALL_MARKER, workdir: TOOL_CALL_MARKER },
  });
  expect(exec.observation.results[0]).toEqual({
    source_call_id: "call_b3d9644fd974d336",
    content: TOOL_CALL_MARKER,
    extra: { is_error: false },
  });
  expect(exec.metrics).toEqual(
    before.steps.find((s: Step) => s === exec || s.step_id === exec.step_id).metrics,
  );
  // The subagent's ref stays; everything it said is its parent's tool call.
  const ref = steps
    .flatMap((s) => s.observation?.results ?? [])
    .find((r: Step) => r.subagent_trajectory_ref);
  expect(ref.subagent_trajectory_ref).toEqual([{ trajectory_id: "95c17052" }]);
  for (const s of out.subagent_trajectories[0].steps as Step[]) {
    expect(["", TOOL_CALL_MARKER]).toContain(s.message);
    expect([undefined, TOOL_CALL_MARKER]).toContain(s.reasoning_content);
  }
  // No tool output survives anywhere.
  expect(JSON.stringify(out)).not.toContain("Exit code: 0");
  expect(JSON.stringify(out)).not.toContain("return a + b");
});

it("replaces a document that is not JSON whole", () => {
  expect(redactDevinToolCalls("not json")).toBe(JSON.stringify(TOOL_CALL_MARKER));
});
