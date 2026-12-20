import { parseArgs } from "node:util";
import type { TokenRequest } from "@seshi/client";
import { type Account, openAccount } from "../account/account";
import { inviteLink, joinCommands, plainHttpRemote } from "../account/invite-link";
import { type Backend, openBackend } from "../backend";
import { EXIT } from "../cli/exit";
import { failWith, Refused } from "../cli/failures";
import { emit, helpOrUsageError, takeJson } from "../cli/output";
import { printable, styleFor } from "../cli/style";
import type { CommandContext } from "./index";
import { expiresAt } from "./tokens";

const USAGE = `usage: seshi invite <owner> [--expires <7d>] [--visibility org|owner] [--server <url>] [--json]
       seshi invite [--email <address>] [--expires <7d>] …   (a server that signs in through an IdP)

Make a single-use invite link for one person (an admin's command). They run the one command it
comes with, which installs seshi, signs them in as <owner> and hooks up their coding agents. On
a server with an IdP they sign in there; --email or <owner> then limits who may use it.
Invites last 7 days (at most 30). List them with seshi tokens ls --kind invite, take one back
with seshi tokens revoke <id>.`;

const OPTIONS = {
  server: { type: "string" },
  email: { type: "string" },
  expires: { type: "string" },
  visibility: { type: "string" },
} as const;

export async function run(ctx: CommandContext): Promise<number> {
  const { json, rest } = takeJson(ctx.argv);
  let values: { server?: string; email?: string; expires?: string; visibility?: string };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: rest,
      options: OPTIONS,
      strict: true,
      allowPositionals: true,
    }));
  } catch (err) {
    return helpOrUsageError(ctx, json, (err as Error).message, USAGE);
  }
  if (positionals.length > 1) {
    return helpOrUsageError(ctx, json, "invite takes one owner: one invite per person", USAGE);
  }
  if (
    values.visibility !== undefined &&
    values.visibility !== "org" &&
    values.visibility !== "owner"
  ) {
    return helpOrUsageError(ctx, json, "--visibility must be org or owner", USAGE);
  }
  let expires: string | undefined;
  try {
    expires = values.expires !== undefined ? expiresAt(values.expires, new Date()) : undefined;
  } catch (err) {
    return helpOrUsageError(ctx, json, (err as Error).message, USAGE);
  }
  const owner = positionals[0];
  let account: Account | undefined;
  let backend: Backend | undefined;
  try {
    account = await openAccount(ctx);
    const style = await styleFor(ctx, { json, theme: account.cli.theme });
    backend = await openBackend(ctx, account, values.server ? { server: values.server } : {});
    if (backend.mode !== "server") {
      throw new Refused(
        EXIT.config,
        "serverless_mode",
        "invites are for a seshi server; in serverless mode each person runs seshi init --serverless with their own bucket access",
      );
    }
    const server = backend.where;
    const request: TokenRequest = {
      kind: "invite",
      ...(owner !== undefined ? { owner } : {}),
      ...(values.email ? { email: values.email } : {}),
      ...(values.visibility ? { visibility: values.visibility as "org" | "owner" } : {}),
      ...(expires ? { expires_at: expires } : {}),
      label: `invite for ${owner ?? values.email ?? "anyone the IdP signs in"}`,
    };
    const issued = await backend.createToken(request);
    const link = inviteLink(server, issued.token);
    const commands = joinCommands(link);
    const who = owner ?? values.email ?? "anyone your IdP signs in";
    const warnings = plainHttpRemote(server)
      ? [`${server} is plain http: seshi join refuses an invite to it. Put TLS in front first`]
      : [];
    emit(
      ctx,
      json,
      {
        link,
        id: issued.record.id,
        for: owner ?? values.email ?? null,
        expires_at: issued.record.expires_at,
        commands,
        warnings,
      },
      () => [
        `${style.status("Invite", "success")} for ${style.bold(printable(who))}, single-use, expires ${(issued.record.expires_at ?? "").slice(0, 10)} (id ${issued.record.id}).`,
        "Send them this one command (shown once; anyone who has it can use it):",
        "",
        `  macOS, Linux:  ${commands.sh}`,
        "",
        `  Windows:       ${commands.powershell}`,
        "",
        `Already have seshi? seshi join '${link}'`,
        ...warnings.map((w) => style.warn(`warning: ${w}`)),
      ],
    );
    return EXIT.ok;
  } catch (err) {
    return failWith(ctx, json, err);
  } finally {
    await backend?.close();
  }
}
