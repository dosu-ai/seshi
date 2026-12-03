import { normalizeServer } from "./logins";

const INVITE = /^seshi_[0-9a-f]{20}_[A-Za-z0-9_-]{43}$/;
const RELEASES = "https://github.com/dosu-ai/seshi/releases/latest/download";

/** The link an admin sends: the server's join page, with the invite in the fragment so a
 * browser that opens it never sends the invite anywhere. */
export function inviteLink(server: string, invite: string): string {
  return `${normalizeServer(server)}/join#${invite}`;
}

/** The server and invite an invite link holds; undefined for anything else. */
export function parseInviteLink(text: string): { server: string; invite: string } | undefined {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  const invite = url.hash.slice(1);
  const path = url.pathname.replace(/\/+$/, "");
  if (!INVITE.test(invite) || !path.endsWith("/join")) return undefined;
  url.hash = "";
  url.search = "";
  url.pathname = path.slice(0, -"/join".length);
  try {
    return { server: normalizeServer(url.toString()), invite };
  } catch {
    return undefined;
  }
}

/** Whether a server is reached in clear text somewhere other than this machine. */
export function plainHttpRemote(server: string): boolean {
  const url = new URL(server);
  const loopback =
    url.hostname === "localhost" ||
    url.hostname === "[::1]" ||
    /^127(\.\d+){3}$/.test(url.hostname);
  return url.protocol === "http:" && !loopback;
}

/** One command that installs seshi and joins, for macOS and Linux, and for Windows. */
export function joinCommands(link: string): { sh: string; powershell: string } {
  const quoted = `'${link.replaceAll("'", "")}'`;
  return {
    sh: `curl -fsSL ${RELEASES}/install.sh | sh -s -- --join ${quoted}`,
    powershell: `& ([scriptblock]::Create((irm ${RELEASES}/install.ps1))) -Join ${quoted}`,
  };
}
