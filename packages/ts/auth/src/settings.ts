import { GOOGLE_ISSUER, isGoogleIssuer, type ServerConfig, signingKeyId } from "@seshi/config";
import { isOwner } from "@seshi/store";
import { isServiceOwner, OwnerAliases } from "./owner";
import { MIN_SESSION_KEY_LENGTH } from "./session-token";

export const MIN_STATIC_TOKEN_LENGTH = 16;

export const PLACEHOLDER_TOKEN_PREFIX = "replace-with";

export interface OidcSettings {
  issuer: string;
  client_id: string;
  audience: string;
  owner_claim: string;
  admin_group?: string;
  groups_claim: string;
  /** Sent to the CLI: an installed app's secret, which Google wants and which is not secret. */
  client_secret?: string;
  /** Google Workspace domains an ID token's `hd` must name; empty: no check. */
  hosted_domains?: string[];
  /** The issuer values ID tokens may carry: Google's also come without the scheme. */
  issuers?: string[];
}

export interface GithubSettings {
  client_id: string;
  /** Kept on the server, to check a token was issued to this app. */
  client_secret?: string;
  /** Lowercased. */
  orgs: string[];
  /** `org/team-slug`, lowercased. */
  admin_team?: string;
  owner: "login" | "id";
  /** Where people sign in: https://github.com or a GitHub Enterprise Server. */
  url: string;
  /** Its REST API. */
  api_url: string;
}

/** GitHub's REST API for a GitHub address: api.github.com, or `/api/v3` on Enterprise Server. */
export function githubApiUrl(url: string): string {
  const base = url.replace(/\/+$/, "");
  return base === "https://github.com" ? "https://api.github.com" : `${base}/api/v3`;
}

export interface AuthSettings {
  staticTokens: { token: string; owner: string }[];
  orgKey: boolean;
  oidc?: OidcSettings;
  github?: GithubSettings;
  admins: string[];
  aliases: Record<string, string>;
  sessionKeys: Record<string, string>;
  signingKeyId?: string;
  /** Members' session credentials carry `sql`: the server's `[search.sql] members = true`, on a
   * LanceDB index (T7). Off when left out. */
  memberSql?: boolean;
}

export class AuthSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthSettingsError";
  }
}

function fail(message: string): never {
  throw new AuthSettingsError(message);
}

/** The settings from a loaded config whose secrets are resolved; `AuthSettingsError` for the
 * first one that cannot work. */
export function authSettings(config: ServerConfig): AuthSettings {
  const { auth } = config;
  const staticTokens = Object.entries(auth.tokens).map(([owner, secret]) => {
    if (!isOwner(owner) || isServiceOwner(owner)) {
      fail(
        `auth.tokens: '${owner}' is not a valid owner id: letters, digits and . _ - @ + (up to 128)`,
      );
    }
    const token = secret.reveal().trim();
    if (token.length < MIN_STATIC_TOKEN_LENGTH) {
      fail(
        `auth.tokens.${owner} must be ${MIN_STATIC_TOKEN_LENGTH}+ characters (try: openssl rand -hex 24)`,
      );
    }
    if (token.toLowerCase().startsWith(PLACEHOLDER_TOKEN_PREFIX)) {
      fail(
        `auth.tokens.${owner} is still the placeholder from .env.example: set a real token (try: openssl rand -hex 24)`,
      );
    }
    return { token, owner };
  });
  if (new Set(staticTokens.map((t) => t.token)).size !== staticTokens.length) {
    fail("auth.tokens: the same token is given to two owners");
  }
  try {
    new OwnerAliases(auth.owner_aliases);
  } catch (err) {
    fail((err as Error).message);
  }
  const sessionKeys = Object.fromEntries(
    Object.entries(auth.session_keys).map(([kid, secret]) => {
      const value = secret.reveal().trim();
      if (value.length < MIN_SESSION_KEY_LENGTH) {
        fail(
          `auth.session_keys.${kid} must be ${MIN_SESSION_KEY_LENGTH}+ characters (try: openssl rand -hex 32)`,
        );
      }
      return [kid, value];
    }),
  );
  // Google's issuer as Google spells it, whatever slash the config ends it with.
  const issuer = auth.oidc && isGoogleIssuer(auth.oidc.issuer) ? GOOGLE_ISSUER : auth.oidc?.issuer;
  const oidc = auth.oidc
    ? {
        issuer: issuer as string,
        client_id: auth.oidc.client_id,
        audience: auth.oidc.audience ?? auth.oidc.client_id,
        owner_claim: auth.oidc.owner_claim,
        ...(auth.oidc.admin_group ? { admin_group: auth.oidc.admin_group } : {}),
        groups_claim: auth.oidc.groups_claim,
        ...(auth.oidc.client_secret ? { client_secret: auth.oidc.client_secret } : {}),
        hosted_domains: auth.oidc.hosted_domains.map((d) => d.trim().toLowerCase()),
        issuers: isGoogleIssuer(auth.oidc.issuer)
          ? [GOOGLE_ISSUER, "accounts.google.com"]
          : [auth.oidc.issuer],
      }
    : undefined;
  if (oidc && isGoogleIssuer(oidc.issuer) && oidc.hosted_domains.length === 0) {
    fail(
      "auth.oidc.hosted_domains is required with Google's issuer: without it any Google account could sign in",
    );
  }
  if (auth.oidc && auth.github) fail("set auth.oidc or auth.github, not both");
  const github = auth.github
    ? {
        client_id: auth.github.client_id,
        ...(auth.github.client_secret
          ? { client_secret: auth.github.client_secret.reveal().trim() }
          : {}),
        orgs: auth.github.orgs.map((o) => o.trim().toLowerCase()),
        ...(auth.github.admin_team ? { admin_team: auth.github.admin_team.toLowerCase() } : {}),
        owner: auth.github.owner,
        url: auth.github.url.replace(/\/+$/, ""),
        api_url: githubApiUrl(auth.github.url),
      }
    : undefined;
  const kid = signingKeyId(config);
  return {
    staticTokens,
    orgKey: auth.org_key.enabled,
    ...(oidc ? { oidc } : {}),
    ...(github ? { github } : {}),
    admins: auth.admins.map((a) => a.trim().toLowerCase()),
    aliases: { ...auth.owner_aliases },
    // The config refuses members on any other backend; checked here all the same (T11).
    memberSql: config.search.backend === "lance" && config.search.sql.members,
    sessionKeys,
    ...(kid ? { signingKeyId: kid } : {}),
  };
}
