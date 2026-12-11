/** A sandbox for the verify-seshi harness (.claude/skills/verify-seshi/scripts/control-seshi):
 * a temporary folder whose path has spaces, holding the harness's runs, a Copilot home with a
 * status line of its own, a host home whose login shell puts a decoy `seshi` and a decoy `bun`
 * first on PATH (each leaves a marker when run), and an unrelated folder to run hooks from.
 * Hooks are run as an external app runs them (`bash -lc "<command>"`, spawned here, never
 * eval'd by an agent), so a test can prove they reach the run's own build and state. Nothing
 * touches the real home, agent settings or `~/.local/state/seshi`. Used by
 * tests/capture/capture.test.ts (source mode) and scripts/check-hook.ts --binary. */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { commandLine } from "@seshi/kit";

export const CONTROL = resolve(
  import.meta.dirname,
  "..",
  ".claude/skills/verify-seshi/scripts/control-seshi",
);
const REPO = resolve(import.meta.dirname, "..");

/** A Copilot CLI session log, and the session it is. */
export const COPILOT_LOG = join(
  REPO,
  "integrations/copilot-cli/testdata/transcripts/copilot-log.copilot-cli.jsonl",
);
export const COPILOT_SESSION = "4f0c2a7e-8b1d-4c3e-9f5a-6b7c8d9e0a1b";
export const PREVIOUS_STATUS_LINE = { type: "command", command: "echo PREVIOUS-LINE" };

export interface Ran {
  code: number;
  out: string;
  err: string;
}

function ran(proc: { exitCode: number | null; stdout: Buffer; stderr: Buffer }): Ran {
  return { code: proc.exitCode ?? -1, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => relative(dir, join(e.parentPath, e.name)))
    .sort();
}

export class HarnessSandbox {
  readonly dir = mkdtempSync(join(tmpdir(), "seshi harness "));
  readonly root = join(this.dir, "runs root");
  readonly evidence = join(this.dir, "evidence");
  readonly decoys = join(this.dir, "decoy bin");
  readonly markers = join(this.dir, "decoy markers");
  readonly hostHome = join(this.dir, "host home");
  readonly copilotHome = join(this.dir, "copilot home");
  readonly elsewhere = join(this.dir, "some other folder");
  /** Bun for the harness: a copy in the sandbox when `ownBun`, so a test can take it away. */
  readonly bun: string;
  private readonly binary: string | undefined;
  run = "";

  constructor(options: { ownBun?: boolean; binary?: string } = {}) {
    for (const d of [this.decoys, this.markers, this.hostHome, this.copilotHome, this.elsewhere])
      mkdirSync(d, { recursive: true });
    for (const name of ["seshi", "bun"]) {
      const decoy = join(this.decoys, name);
      writeFileSync(
        decoy,
        `#!/bin/sh\necho "$0 $*" >> '${join(this.markers, name)}'\necho "this seshi does not capture 'copilot-cli' (decoy ${name})" >&2\nexit 1\n`,
      );
      chmodSync(decoy, 0o755);
    }
    // The login shell an external app starts finds the decoys first, as an older seshi
    // installed in the user's own PATH would be.
    writeFileSync(
      join(this.hostHome, ".bash_profile"),
      `PATH='${this.decoys}':"$PATH"\nexport PATH\n`,
    );
    writeFileSync(
      join(this.copilotHome, "settings.json"),
      `${JSON.stringify({ statusLine: PREVIOUS_STATUS_LINE }, null, 2)}\n`,
    );
    const log = join(this.copilotHome, "session-state", COPILOT_SESSION, "events.jsonl");
    mkdirSync(join(log, ".."), { recursive: true });
    copyFileSync(COPILOT_LOG, log);
    this.bun = process.execPath;
    if (options.ownBun) {
      mkdirSync(join(this.dir, "bun bin"));
      this.bun = join(this.dir, "bun bin", "bun");
      copyFileSync(process.execPath, this.bun);
      chmodSync(this.bun, 0o755);
    }
    this.binary = options.binary;
  }

  get runDir(): string {
    return join(this.root, this.run);
  }
  get launcher(): string {
    return join(this.runDir, "bin", "seshi");
  }
  get stateDir(): string {
    return join(this.runDir, "home", ".local", "state", "seshi");
  }

  /** control-seshi, from the unrelated folder, with a PATH that has the real Bun only. */
  control(args: readonly string[]): Ran {
    const env: Record<string, string> = {
      PATH: "/usr/bin:/bin",
      HOME: this.hostHome,
      TMPDIR: this.dir,
      VERIFY_SESHI_ROOT: this.root,
      VERIFY_SESHI_EVIDENCE: this.evidence,
      VERIFY_SESHI_BUN: this.bun,
      COPILOT_HOME: this.copilotHome,
    };
    if (this.binary) env.VERIFY_SESHI_BINARY = this.binary;
    if (this.run) env.VERIFY_SESHI_RUN = this.run;
    return ran(Bun.spawnSync([CONTROL, ...args], { cwd: this.elsewhere, env }));
  }

  /** `control-seshi up`, keeping the run it printed. */
  up(...options: string[]): Ran {
    const up = this.control(["up", ...options]);
    this.run = /^export VERIFY_SESHI_RUN=(\S+)$/m.exec(up.out)?.[1] ?? "";
    return up;
  }

  /** A command line as an external app runs a hook or status line: a login shell with the host
   * home, the run's Copilot home and nothing else of the run's, from an unrelated folder. */
  external(command: string, stdin = ""): Ran {
    return ran(
      Bun.spawnSync(["/bin/bash", "-lc", command], {
        cwd: this.elsewhere,
        env: {
          HOME: this.hostHome,
          PATH: "/usr/bin:/bin",
          COPILOT_HOME: this.copilotHome,
        },
        stdin: Buffer.from(stdin),
      }),
    );
  }

  /** A Copilot hook's payload for the sandbox's session, from the unrelated folder. */
  payload(event: string): string {
    return JSON.stringify({
      session_id: COPILOT_SESSION,
      cwd: this.elsewhere,
      hook_event_name: event,
    });
  }

  /** Events queued in the run's spool. */
  spooled(): string[] {
    return filesUnder(join(this.stateDir, "spool")).filter((f) => f.endsWith(".json"));
  }

  /** What the decoys left: none when neither ran. */
  decoyMarkers(): string[] {
    return filesUnder(this.markers);
  }

  /** Files in the host home besides its .bash_profile: none when nothing used the host's state. */
  hostFiles(): string[] {
    return filesUnder(this.hostHome).filter((f) => f !== ".bash_profile");
  }

  readCopilot(file: string): string {
    return readFileSync(join(this.copilotHome, file), "utf8");
  }

  cleanup(): void {
    if (this.run) this.control(["down"]);
    rmSync(this.dir, { recursive: true, force: true });
  }
}

/** The --binary launcher, end to end, for scripts/check-hook.ts --binary: `up --binary` on
 * that build, doctor, a harness install for Copilot CLI, its Stop hook run as written by an
 * external login shell that finds the decoys first, then down. The problems found; none when it
 * works. */
export function binaryHarnessSmoke(binary: string): string[] {
  const box = new HarnessSandbox({ binary: resolve(binary) });
  const problems: string[] = [];
  const check = (ok: boolean, problem: string) => {
    if (!ok) problems.push(problem);
    return ok;
  };
  try {
    const up = box.up("--binary");
    if (!check(up.code === 0 && box.run !== "", `up --binary failed: ${up.out}${up.err}`))
      return problems;
    const doctor = box.control(["doctor"]);
    check(
      doctor.code === 0 &&
        doctor.out.includes(`launcher ${box.launcher}`) &&
        doctor.out.includes(`target   ${resolve(binary)}`),
      `doctor did not report the launcher and its target ${resolve(binary)}: ${doctor.out}${doctor.err}`,
    );
    const install = box.control(["cli", "--", "capture", "install", "copilot-cli"]);
    if (!check(install.code === 0, `capture install failed: ${install.out}${install.err}`))
      return problems;
    const program = commandLine([box.launcher]);
    const stop = JSON.parse(box.readCopilot("hooks/seshi.json")).hooks.Stop[0];
    check(
      stop.bash === `${program} hook copilot-cli Stop` &&
        stop.powershell === `& ${program} hook copilot-cli Stop`,
      `the Stop hook does not name the launcher: ${JSON.stringify(stop)}`,
    );
    const before = box.spooled().length;
    const hook = box.external(stop.bash, box.payload("Stop"));
    check(hook.code === 0, `the hook failed from a login shell: ${hook.out}${hook.err}`);
    check(box.spooled().length > before, "the hook queued nothing in the run's state");
    check(box.decoyMarkers().length === 0, `a decoy ran: ${box.decoyMarkers().join(", ")}`);
    check(box.hostFiles().length === 0, `the host home was written: ${box.hostFiles().join(", ")}`);
    return problems;
  } finally {
    box.cleanup();
  }
}
