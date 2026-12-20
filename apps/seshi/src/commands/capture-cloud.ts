/** `seshi capture install|uninstall claude-code --cloud`: seshi's hooks committed to a
 * repository, for its Claude Code cloud sessions ([capture.md](../../../../docs/capture.md#claude-code-cloud-sessions)). */

import { resolve } from "node:path";
import { findRepo } from "@seshi/capture";
import { applyFileChanges } from "@seshi/kit";
import { VERSION } from "@seshi/model";
import { inspectAccount, serverOf } from "../account/account";
import { normalizeServer } from "../account/logins";
import { EXIT } from "../cli/exit";
import { Refused } from "../cli/failures";
import { emit } from "../cli/output";
import { styleFor } from "../cli/style";
import type { CommandContext } from "./index";

export interface CloudArgs {
  positionals: string[];
  server?: string;
  repo?: string;
  "dry-run"?: boolean;
}

const AGENT = "claude-code";

function repoRoot(args: CloudArgs): string {
  const folder = resolve(args.repo ?? process.cwd());
  const repo = findRepo(folder);
  if (!repo) {
    throw new Refused(
      EXIT.usage,
      "not_a_repository",
      `${folder} is not in a git repository: run it in the repository, or pass --repo <folder>`,
    );
  }
  return repo.root;
}

function checkAgents(args: CloudArgs): void {
  const others = args.positionals.filter((name) => name !== AGENT);
  if (others.length > 0) {
    throw new Refused(
      EXIT.usage,
      "usage",
      `--cloud installs for ${AGENT} only, not ${others.map((n) => `'${n}'`).join(", ")}`,
    );
  }
}

/** The server the script signs in to: `--server`, else the one this machine signs in to. */
function cloudServer(ctx: CommandContext, args: CloudArgs): string {
  if (args.server !== undefined) return normalizeServer(args.server);
  let named: string | undefined;
  try {
    named = serverOf(inspectAccount(ctx));
  } catch {
    named = undefined;
  }
  if (named === undefined) {
    throw new Refused(
      EXIT.usage,
      "usage",
      "which server should cloud sessions upload to? pass --server <url>",
    );
  }
  return named;
}

export async function installCloud(
  ctx: CommandContext,
  json: boolean,
  args: CloudArgs,
): Promise<number> {
  checkAgents(args);
  const repo = repoRoot(args);
  const server = cloudServer(ctx, args);
  const { cloudInstallChanges, cloudInstallPlan } = await import(
    "@seshi/integration-claude-code/cloud"
  );
  const options = { repo, server, version: VERSION };
  // A server URL the script cannot hold, or settings it cannot read, is the caller's to fix.
  const refuse = (err: unknown): never => {
    throw new Refused(EXIT.usage, "usage", err instanceof Error ? err.message : String(err));
  };
  let changes: ReturnType<typeof cloudInstallChanges> = [];
  try {
    changes = cloudInstallChanges(options);
  } catch (err) {
    refuse(err);
  }
  const style = await styleFor(ctx, { json });
  const host = new URL(server).host;
  const next = [
    "Commit both files. Then, in each cloud environment the repository's sessions run in (claude.ai/code, Environment settings):",
    `  1. allow the domain ${host} (Network access: Limited, Allowed domains)`,
    `  2. add a network secret for ${host}: Authorization, Bearer, a seshi token (seshi tokens create device --owner <you>)`,
  ];
  if (args["dry-run"]) {
    const files = cloudInstallPlan(options);
    emit(ctx, json, { repo, server, files, dry_run: true }, () => [
      `${style.status("dry run", "warn")}: nothing was changed; seshi capture install --cloud would:`,
      ...files.map((f) => `  ${f.action} ${f.path} (${f.summary})`),
    ]);
    return EXIT.ok;
  }
  applyFileChanges(changes);
  const changed = changes.map((c) => c.path);
  emit(ctx, json, { repo, server, changed }, () => [
    `${style.status("installed", "success")} ${AGENT} cloud hooks: ${changed.join(", ")}`,
    ...next,
  ]);
  return EXIT.ok;
}

export async function uninstallCloud(
  ctx: CommandContext,
  json: boolean,
  args: CloudArgs,
): Promise<number> {
  checkAgents(args);
  const repo = repoRoot(args);
  const { cloudUninstallChanges } = await import("@seshi/integration-claude-code/cloud");
  let changes: ReturnType<typeof cloudUninstallChanges> = [];
  try {
    changes = cloudUninstallChanges(repo);
  } catch (err) {
    throw new Refused(EXIT.usage, "usage", err instanceof Error ? err.message : String(err));
  }
  applyFileChanges(changes);
  const changed = changes.map((c) => c.path);
  const style = await styleFor(ctx, { json });
  emit(ctx, json, { repo, changed }, () => [
    changed.length > 0
      ? `${style.status("removed", "success")} ${AGENT} cloud hooks: ${changed.join(", ")}`
      : `seshi's cloud hooks were not in ${repo}`,
  ]);
  return EXIT.ok;
}
