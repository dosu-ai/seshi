import type { CaptureAgent } from "@seshi/kit";

export const CAPTURE_AGENTS: Readonly<Record<string, () => Promise<CaptureAgent>>> = {
  antigravity: () =>
    import("@seshi/integration-antigravity/capture").then((m) => m.ANTIGRAVITY_CAPTURE),
  "claude-code": () =>
    import("@seshi/integration-claude-code/capture").then((m) => m.CLAUDE_CODE_CAPTURE),
  codex: () => import("@seshi/integration-codex/capture").then((m) => m.CODEX_CAPTURE),
  "copilot-cli": () =>
    import("@seshi/integration-copilot-cli/capture").then((m) => m.COPILOT_CLI_CAPTURE),
  cursor: () => import("@seshi/integration-cursor/capture").then((m) => m.CURSOR_CAPTURE),
  devin: () => import("@seshi/integration-devin/capture").then((m) => m.DEVIN_CAPTURE),
  droid: () => import("@seshi/integration-droid/capture").then((m) => m.DROID_CAPTURE),
  // Before pi: an upload files a file under the first agent that reads it, and pi reads Oh My
  // Pi's files too.
  omp: () => import("@seshi/integration-pi/capture").then((m) => m.OMP_CAPTURE),
  opencode: () => import("@seshi/integration-opencode/capture").then((m) => m.OPENCODE_CAPTURE),
  pi: () => import("@seshi/integration-pi/capture").then((m) => m.PI_CAPTURE),
};

export function captureAgent(name: string): Promise<CaptureAgent> | undefined {
  return Object.hasOwn(CAPTURE_AGENTS, name) ? CAPTURE_AGENTS[name]?.() : undefined;
}

export function allCaptureAgents(): Promise<CaptureAgent[]> {
  return Promise.all(Object.values(CAPTURE_AGENTS).map((load) => load()));
}
