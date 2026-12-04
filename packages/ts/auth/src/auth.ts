import { type Claims, type Fetch, Forbidden, Unauthorized, type Visibility } from "@seshi/model";
import { isOwner, type Store, type TokenKind, type TokenRecord } from "@seshi/store";
import type { JWTVerifyGetKey } from "jose";
import { idTokenClaims, pickClaims } from "./claims";
import { GITHUB_SCOPES, GithubTokenError, GithubVerifier } from "./github";
import { IdTokenError, OidcVerifier } from "./oidc";
import { isOpaqueToken, secretsEqual } from "./opaque";
import { claimOwner, isServiceOwner, OwnerAliases, serviceOwner, usernameOwner } from "./owner";
import type { Principal } from "./principal";
import { CREDENTIAL_SCOPES, type Role, type Scope, serviceScopesValid } from "./scopes";
import { looksLikeJwt, SESSION_TOKEN_SECONDS, SessionTokens } from "./session-token";
import type { AuthSettings } from "./settings";
import { type IssueOptions, TokenService } from "./tokens";

export const DEVICE_TOKEN_DAYS = 90;
/** How long an invite lasts unless the admin says otherwise, and the longest it may. */
export const INVITE_DAYS = 7;
export const MAX_INVITE_DAYS = 30;
/** The org key without the username it needs (X5.12). It carries the key's scopes, so a route
 * no username would open answers 403, not "add the username". */
export class UsernameMissing extends Unauthorized {
  constructor(readonly scopes: ReadonlySet<Scope>) {
    super("the org key needs the username in the X-Seshi-User header");
  }
}

export const USER_HEADER = "x-seshi-user";
export const OIDC_SCOPES = ["openid", "email", "profile"] as const;
export type OrgKeyOwner = "*";
export const ORG_KEY_OWNER: OrgKeyOwner = "*";

const MACHINE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

function staticCredentialId(owner: string): string {
  return `static-${owner}`;
}

export interface AuthOptions {
  store: Store;
  deployment: string;
  now?: () => Date;
  fetch?: Fetch;
  oidcKeys?: JWTVerifyGetKey;
  sources?: readonly string[];
  tokenCacheMs?: number;
}

export interface AuthModes {
  org_key: boolean;
  oidc: {
    issuer: string;
    client_id: string;
    /** An installed app's secret the IdP wants from the CLI (Google); not confidential. */
    client_secret?: string;
    audience: string;
    scopes: string[];
  } | null;
  /** Sign-in with GitHub (device flow), or null. */
  github: { client_id: string; url: string; scopes: string[] } | null;
  session_token_seconds: number;
  delete_fresh_seconds: number;
}

/** One of `id_token` (an IdP's) or `github_token` (a GitHub access token), whichever the
 * server signs in with. */
export interface ExchangeRequest {
  id_token?: string;
  github_token?: string;
  nonce?: string;
  machine?: { id: string; name?: string };
  visibility?: Visibility;
}

export interface ExchangeResult {
  session_token: string;
  expires_at: string;
  owner: string;
  role: Exclude<Role, "service">;
  scopes: Scope[];
  device_token?: { token: string; id: string; expires_at: string };
}

export interface TokenRequest {
  kind: TokenKind;
  owner?: string;
  /** For an invite on a server with a sign-in: the only email that may redeem it. */
  email?: string;
  service?: string;
  scopes?: Scope[];
  visibility?: Visibility;
  expires_at?: Date | null;
  label?: string;
}

/** Who a sign-in proves the caller is (X5.8, X5.3). */
export interface SignInIdentity {
  owner: string;
  claims: Claims;
  role: "admin" | "member";
}

/** `POST /v1/auth/invites/redeem`'s body: the invite, the machine it is redeemed on, and, on a
 * server with an IdP, the same sign-in an exchange takes. */
export interface RedeemRequest {
  invite: string;
  machine: { id: string; name?: string };
  id_token?: string;
  github_token?: string;
  nonce?: string;
  visibility?: Visibility;
}

/** An exchange's answer on a server with an IdP; on one without, a device token alone (that
 * does not expire: a person without an IdP has nothing to renew it with). */
export interface RedeemResult {
  owner: string;
  role: Exclude<Role, "service">;
  scopes: Scope[];
  session_token?: string;
  expires_at?: string;
  device_token: { token: string; id: string; expires_at: string | null };
}

export class AuthRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AuthRequestError";
  }
}

export class AdminInitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdminInitError";
  }
}

function checkMachine(machine: ExchangeRequest["machine"]): void {
  if (machine !== undefined && !MACHINE_ID.test(machine.id)) {
    throw new AuthRequestError("bad_field", "machine.id must be 1-128 letters, digits and . _ : -");
  }
}

/** `value` as a person's owner id, exactly as given (an IdP subject is case-sensitive);
 * undefined when it is not one. */
function personOwner(value: string | undefined): string | undefined {
  const owner = value?.trim();
  return owner && isOwner(owner) && !isServiceOwner(owner) ? owner : undefined;
}

export class Auth {
  readonly tokens: TokenService;
  readonly aliases: OwnerAliases;
  readonly sessions: SessionTokens | undefined;
  readonly oidc: OidcVerifier | undefined;
  readonly github: GithubVerifier | undefined;
  private readonly now: () => Date;
  private sources: ReadonlySet<string> | undefined;

  constructor(
    readonly settings: AuthSettings,
    options: AuthOptions,
  ) {
    this.now = options.now ?? (() => new Date());
    this.tokens = new TokenService(options.store, {
      now: this.now,
      ...(options.tokenCacheMs !== undefined ? { cacheMs: options.tokenCacheMs } : {}),
    });
    this.aliases = new OwnerAliases(settings.aliases);
    this.sessions =
      Object.keys(settings.sessionKeys).length > 0
        ? new SessionTokens({
            keys: settings.sessionKeys,
            signingKeyId: settings.signingKeyId,
            deployment: options.deployment,
            now: this.now,
          })
        : undefined;
    if (settings.oidc && this.sessions === undefined) {
      throw new Error("auth.oidc needs a key in auth.session_keys to sign session tokens");
    }
    if (settings.github && this.sessions === undefined) {
      throw new Error("auth.github needs a key in auth.session_keys to sign session tokens");
    }
    this.github = settings.github ? new GithubVerifier(settings.github, options.fetch) : undefined;
    this.oidc = settings.oidc
      ? new OidcVerifier({
          issuer: settings.oidc.issuer,
          ...(settings.oidc.issuers ? { issuers: settings.oidc.issuers } : {}),
          audience: settings.oidc.audience,
          now: this.now,
          ...(options.fetch ? { fetch: options.fetch } : {}),
          ...(options.oidcKeys ? { keys: options.oidcKeys } : {}),
        })
      : undefined;
    this.sources = options.sources ? new Set(options.sources) : undefined;
  }

  /** The configured source ids a writing service token may act for (a config reload). */
  setSources(ids: readonly string[]): void {
    this.sources = new Set(ids);
  }

  modes(): AuthModes {
    const { oidc, github } = this.settings;
    return {
      org_key: this.settings.orgKey,
      oidc: oidc
        ? {
            issuer: oidc.issuer,
            client_id: oidc.client_id,
            ...(oidc.client_secret ? { client_secret: oidc.client_secret } : {}),
            audience: oidc.audience,
            scopes: [...OIDC_SCOPES],
          }
        : null,
      github: github
        ? { client_id: github.client_id, url: github.url, scopes: [...GITHUB_SCOPES] }
        : null,
      session_token_seconds: SESSION_TOKEN_SECONDS,
      delete_fresh_seconds: 600,
    };
  }

  /** The principal a bearer token stands for. `user` is the `X-Seshi-User` header, which an
   * org-key caller must send (X5.12) and anyone else may leave out. Throws `Unauthorized` for
   * anything it does not accept, with no detail beyond what the caller can fix. */
  async authenticate(token: string | undefined, user?: string): Promise<Principal> {
    if (!token) throw new Unauthorized();
    const fixed = this.settings.staticTokens.find((t) => secretsEqual(t.token, token));
    if (fixed) return this.staticPrincipal(fixed.owner);
    if (isOpaqueToken(token)) {
      const record = await this.tokens.verify(token);
      if (!record) throw new Unauthorized();
      return this.recordPrincipal(record, user);
    }
    if (looksLikeJwt(token) && this.sessions) {
      const claims = await this.sessions.verify(token);
      if (!claims) throw new Unauthorized();
      return {
        kind: claims.role === "admin" ? "admin" : "person",
        owner: claims.owner,
        owner_basis: "verified",
        role: claims.role,
        scopes: this.sessionScopes(claims.role, claims.scopes),
        credential: "session",
        credential_id: claims.id,
        issued_at: claims.issued_at,
        expires_at: claims.expires_at,
        claims: {
          ...(claims.email ? { email: claims.email } : {}),
          ...(claims.name ? { name: claims.name } : {}),
        },
      };
    }
    throw new Unauthorized();
  }

  /** What a member's session credential may do: `member_session`, and `sql` while this
   * server's `[search.sql] members = true` (T7). */
  memberSessionScopes(): Scope[] {
    return [
      ...CREDENTIAL_SCOPES.member_session,
      ...(this.settings.memberSql ? ["sql" as const] : []),
    ];
  }

  /** A session token's scopes as this server grants them now. A member's `sql` comes from the
   * server's setting, not the token: one signed while `members` was on carries no `sql` once it
   * is off, and one signed before gains it. An admin's are the token's. */
  private sessionScopes(role: Role, signed: readonly Scope[]): Set<Scope> {
    if (role === "admin") return new Set(signed);
    const scopes = new Set<Scope>(signed.filter((s) => s !== "sql"));
    if (this.settings.memberSql) scopes.add("sql");
    return scopes;
  }

  private staticPrincipal(owner: string): Principal {
    return {
      kind: "static",
      owner,
      owner_basis: "verified",
      role: "member",
      scopes: new Set(CREDENTIAL_SCOPES.static),
      credential: "static",
      credential_id: staticCredentialId(owner),
      claims: {},
    };
  }

  private recordPrincipal(record: TokenRecord, user: string | undefined): Principal {
    const common = {
      scopes: new Set(record.scopes as Scope[]),
      credential_id: record.id,
      ...(record.visibility ? { visibility: record.visibility } : {}),
      ...(record.expires_at ? { expires_at: new Date(record.expires_at) } : {}),
    };
    switch (record.kind) {
      case "org": {
        if (!this.settings.orgKey) throw new Unauthorized("the org key is turned off");
        const owner = user === undefined ? undefined : usernameOwner(user);
        if (owner === undefined) {
          throw new UsernameMissing(common.scopes);
        }
        return {
          ...common,
          kind: "person",
          owner,
          owner_basis: "claimed",
          role: "member",
          credential: "org_key",
          claims: pickClaims({ username: user }) ?? {},
        };
      }
      case "admin":
        return {
          ...common,
          kind: "admin",
          owner: record.owner,
          owner_basis: "verified",
          role: "admin",
          credential: "admin",
          claims: record.claims ?? {},
        };
      case "device":
        return {
          ...common,
          kind: "device",
          owner: record.owner,
          owner_basis: record.owner_basis ?? "verified",
          role: "member",
          credential: "device",
          claims: record.claims ?? {},
        };
      case "service":
        return {
          ...common,
          kind: "service",
          owner: record.owner,
          owner_basis: "service",
          role: "service",
          credential: "service",
          claims: {},
        };
      case "invite":
        throw new Unauthorized("an invite is not a credential: redeem it with seshi join");
      default:
        throw new Unauthorized();
    }
  }

  /** Check a sign-in (an IdP ID token, or a GitHub token) and answer a session token, and a
   * device token when the request names a machine (its first sign-in there, or a renewal:
   * earlier device tokens for that machine are revoked). Throws `AuthRequestError` (`no_idp`)
   * without a sign-in, `Unauthorized` for a token that does not check out. */
  async exchange(request: ExchangeRequest): Promise<ExchangeResult> {
    checkMachine(request.machine);
    const identity = await this.signInIdentity(request);
    return this.grant(identity, request);
  }

  /** Who a sign-in proves the caller is, without issuing anything. Throws as `exchange` does. */
  async signInIdentity(
    request: Pick<ExchangeRequest, "id_token" | "github_token" | "nonce">,
  ): Promise<SignInIdentity> {
    if (!this.sessions || (!this.oidc && !this.github)) {
      throw new AuthRequestError("no_idp", "this server has no IdP; sign in with the org key");
    }
    const given = [request.id_token, request.github_token].filter((t) => t !== undefined);
    if (given.length > 1) {
      throw new AuthRequestError("bad_field", "send one of id_token or github_token, not both");
    }
    if (given.length === 0 || given[0] === "") {
      throw new AuthRequestError(
        "missing_field",
        this.github ? "github_token is required" : "id_token is required",
      );
    }
    if (request.github_token !== undefined) {
      if (!this.github) {
        throw new AuthRequestError("bad_field", "this server signs in with an IdP: send id_token");
      }
      return this.githubIdentity(this.github, request.github_token);
    }
    if (!this.oidc) {
      throw new AuthRequestError(
        "bad_field",
        "this server signs in with GitHub: send github_token",
      );
    }
    return this.idTokenIdentity(this.oidc, request.id_token as string, request.nonce);
  }

  private async idTokenIdentity(
    verifier: OidcVerifier,
    idToken: string,
    nonce: string | undefined,
  ): Promise<SignInIdentity> {
    const oidc = this.settings.oidc as NonNullable<AuthSettings["oidc"]>;
    let payload: Record<string, unknown>;
    try {
      payload = await verifier.verify(idToken, nonce);
    } catch (err) {
      if (err instanceof IdTokenError) throw new Unauthorized(err.message);
      throw err;
    }
    const domains = oidc.hosted_domains ?? [];
    if (domains.length > 0) {
      const hd = typeof payload.hd === "string" ? payload.hd.toLowerCase() : undefined;
      if (hd === undefined || !domains.includes(hd)) {
        throw new Unauthorized(
          `the account is not in ${domains.join(" or ")} (hd: ${hd ?? "none, a personal account"})`,
        );
      }
    }
    if (oidc.owner_claim === "email" && payload.email_verified === false) {
      throw new Unauthorized(
        "the ID token's email is not verified, and owner ids come from the email (owner_claim)",
      );
    }
    const owner = claimOwner(payload, oidc.owner_claim);
    if (owner === undefined) {
      throw new Unauthorized(
        `the ID token has no ${oidc.owner_claim} claim to take the owner from`,
      );
    }
    const claims = idTokenClaims(payload);
    return { owner, claims, role: this.idpRole(payload, claims) };
  }

  private async githubIdentity(verifier: GithubVerifier, token: string): Promise<SignInIdentity> {
    const github = this.settings.github as NonNullable<AuthSettings["github"]>;
    let user: Awaited<ReturnType<GithubVerifier["verify"]>>;
    try {
      user = await verifier.verify(token);
    } catch (err) {
      if (err instanceof GithubTokenError) throw new Unauthorized(err.message);
      throw err;
    }
    // GitHub logins are case-insensitive, so lowercased, as org-key usernames are.
    const owner = github.owner === "id" ? String(user.id) : user.login.toLowerCase();
    if (!isOwner(owner)) throw new Unauthorized(`'${owner}' cannot be an owner id`);
    const claims =
      pickClaims({
        username: user.login,
        ...(user.name ? { name: user.name } : {}),
        ...(user.email ? { email: user.email.toLowerCase() } : {}),
        account_ids: { github: String(user.id) },
      }) ?? {};
    const role =
      user.admin || (claims.email !== undefined && this.settings.admins.includes(claims.email))
        ? "admin"
        : "member";
    return { owner, claims, role };
  }

  /** The session token, and the device token when `request` names a machine, for a person
   * whose sign-in checked out. */
  async grant(
    identity: SignInIdentity,
    request: Pick<ExchangeRequest, "machine" | "visibility"> & {
      /** Leave the machine's earlier device tokens: the caller retires them (an invite). */
      keepOld?: boolean;
    } = {},
  ): Promise<ExchangeResult> {
    if (!this.sessions) {
      throw new AuthRequestError("no_idp", "this server has no IdP; sign in with the org key");
    }
    checkMachine(request.machine);
    const { owner, claims, role } = identity;
    const scopes = role === "admin" ? [...CREDENTIAL_SCOPES.admin] : this.memberSessionScopes();
    const session = await this.sessions.sign({
      owner,
      role,
      scopes,
      ...(claims.email ? { email: claims.email } : {}),
      ...(claims.name ? { name: claims.name } : {}),
    });
    const result: ExchangeResult = {
      session_token: session.token,
      expires_at: session.expires_at.toISOString(),
      owner,
      role,
      scopes,
    };
    if (request.machine) {
      const device = await this.deviceToken({
        owner,
        machine: request.machine,
        scopes: CREDENTIAL_SCOPES.device,
        visibility: request.visibility,
        expires_at: new Date(this.now().getTime() + DEVICE_TOKEN_DAYS * DAY_MS),
        created_by: { kind: "person", principal: owner, credential_id: session.id },
        claims,
        ...(request.keepOld ? { keepOld: true } : {}),
      });
      result.device_token = {
        token: device.token,
        id: device.record.id,
        expires_at: device.record.expires_at as string,
      };
    }
    return result;
  }

  /** Whether people sign in here (an IdP or GitHub), rather than with the org key. */
  private signsIn(): boolean {
    return this.sessions !== undefined && (this.oidc !== undefined || this.github !== undefined);
  }

  /** A device token for one machine, revoking the owner's earlier ones for it. */
  private async deviceToken(options: {
    owner: string;
    machine: { id: string; name?: string };
    scopes: readonly Scope[];
    visibility: Visibility | undefined;
    expires_at: Date | null;
    created_by: NonNullable<TokenRecord["created_by"]>;
    claims: Claims;
    /** Leave the machine's earlier tokens alone: the caller retires them once it keeps this one. */
    keepOld?: boolean;
  }): Promise<{ token: string; record: TokenRecord }> {
    const { owner, machine } = options;
    const name = machine.name?.slice(0, 128);
    const issued = await this.tokens.issue({
      kind: "device",
      owner,
      scopes: options.scopes,
      owner_basis: "verified",
      ...(options.visibility ? { visibility: options.visibility } : {}),
      expires_at: options.expires_at,
      machine: { id: machine.id, ...(name ? { name } : {}) },
      ...(name ? { label: name } : {}),
      created_by: options.created_by,
      claims: options.claims,
    });
    if (!options.keepOld) await this.retireMachineTokens(owner, machine.id, issued.record.id);
    return issued;
  }

  /** Revoke the owner's device tokens for a machine, but the one just issued. */
  private async retireMachineTokens(owner: string, machineId: string, keep: string): Promise<void> {
    for (const old of await this.tokens.list({ owner, kind: "device" })) {
      if (old.machine?.id === machineId && old.id !== keep) await this.tokens.revoke(old.id);
    }
  }

  /** Use up an invite (single-use) and sign its holder in on one machine. With an IdP the
   * person signs in as usual (the request carries the ID token) and must be who the invite
   * names, if it names anyone; without one, the invite names the owner and the answer is a
   * device token for them that can upload, read and search. A wrong person does not use the
   * invite up. Throws `Unauthorized` for an invite that is not live, `Forbidden` for the wrong
   * person, `AuthRequestError` for a request that does not make sense. */
  async redeemInvite(request: RedeemRequest): Promise<RedeemResult> {
    checkMachine(request.machine);
    const invite = await this.tokens.verify(request.invite);
    if (invite?.kind !== "invite") {
      throw new Unauthorized(
        "this invite does not work: it was used already, revoked, or it expired. Ask for a new one",
      );
    }
    const pinned = invite.owner === ORG_KEY_OWNER ? undefined : invite.owner;
    const email = invite.claims?.email?.toLowerCase();
    // The admin's choice of visibility, when the invite has one, is not the redeemer's to change.
    const visibility = invite.visibility ?? request.visibility;
    if (this.signsIn()) {
      if (request.id_token === undefined && request.github_token === undefined) {
        throw new AuthRequestError(
          "sign_in_needed",
          "this server signs in through its IdP: redeem the invite with the sign-in (id_token or github_token)",
        );
      }
      const identity = await this.signInIdentity({
        ...(request.id_token !== undefined ? { id_token: request.id_token } : {}),
        ...(request.github_token !== undefined ? { github_token: request.github_token } : {}),
        ...(request.nonce !== undefined ? { nonce: request.nonce } : {}),
      });
      if (pinned !== undefined && identity.owner !== pinned) {
        throw new Forbidden(`this invite is for ${pinned}, and you signed in as ${identity.owner}`);
      }
      if (email !== undefined && identity.claims.email?.toLowerCase() !== email) {
        throw new Forbidden(
          `this invite is for ${email}, and you signed in as ${identity.claims.email ?? identity.owner}`,
        );
      }
      // Tokens first, the invite last: a failure on the way leaves the invite usable.
      const result = await this.grant(identity, {
        machine: request.machine,
        ...(visibility ? { visibility } : {}),
        keepOld: true,
      });
      const device = result.device_token as RedeemResult["device_token"];
      await this.useInvite(invite, identity.owner, request.machine, device.id);
      return { ...result, device_token: device };
    }
    if (request.id_token !== undefined || request.github_token !== undefined) {
      throw new AuthRequestError("bad_field", "this server has no IdP: send no sign-in");
    }
    if (pinned === undefined) {
      throw new Unauthorized("this invite names no one, and this server has no IdP to ask");
    }
    const scopes = [...CREDENTIAL_SCOPES.invited];
    const device = await this.deviceToken({
      owner: pinned,
      machine: request.machine,
      scopes,
      visibility,
      expires_at: null,
      created_by: { kind: "invite", principal: pinned, credential_id: invite.id },
      claims: invite.claims ?? {},
      keepOld: true,
    });
    await this.useInvite(invite, pinned, request.machine, device.record.id);
    return {
      owner: pinned,
      role: "member",
      scopes,
      device_token: { token: device.token, id: device.record.id, expires_at: null },
    };
  }

  /** Use the invite up for the device token just issued (`issued`), then retire the machine's
   * earlier tokens. Losing the invite to another redemption revokes `issued`. */
  private async useInvite(
    invite: TokenRecord,
    owner: string,
    machine: { id: string; name?: string },
    issued: string,
  ): Promise<void> {
    const name = machine.name?.slice(0, 128);
    const used = await this.tokens.redeem(invite.id, {
      owner,
      machine: { id: machine.id, ...(name ? { name } : {}) },
    });
    if (!used) {
      await this.tokens.revoke(issued);
      throw new Unauthorized("this invite was just used. Ask for a new one");
    }
    await this.retireMachineTokens(owner, machine.id, issued);
  }

  /** Admin when the ID token lists `admin_group` in its groups claim, or names a verified
   * email on the admins list (Google's ID tokens carry no groups) (X5.3). */
  private idpRole(payload: Record<string, unknown>, claims: Claims): "admin" | "member" {
    const { oidc, admins } = this.settings;
    const groups = oidc ? payload[oidc.groups_claim] : undefined;
    if (oidc?.admin_group && Array.isArray(groups) && groups.includes(oidc.admin_group)) {
      return "admin";
    }
    if (claims.email && admins.includes(claims.email)) return "admin";
    return "member";
  }

  /** Issue a stored token as an admin asked for it. Throws `AuthRequestError` for a request
   * that does not make sense. */
  async issue(
    request: TokenRequest,
    by: Principal,
  ): Promise<{ token: string; record: TokenRecord }> {
    const base: Pick<IssueOptions, "visibility" | "expires_at" | "label" | "created_by"> = {
      ...(request.visibility ? { visibility: request.visibility } : {}),
      ...(request.label ? { label: request.label.slice(0, 128) } : {}),
      created_by: { kind: by.kind, principal: by.owner, credential_id: by.credential_id },
    };
    const expires = request.expires_at;
    if (expires && expires.getTime() <= this.now().getTime()) {
      throw new AuthRequestError("bad_field", "expires_at must be in the future");
    }
    switch (request.kind) {
      case "org":
        if (!this.settings.orgKey) {
          throw new AuthRequestError("bad_field", "the org key is turned off (auth.org_key)");
        }
        return this.tokens.issue({
          ...base,
          kind: "org",
          owner: ORG_KEY_OWNER,
          scopes: CREDENTIAL_SCOPES.org,
          owner_basis: "claimed",
          expires_at: expires ?? null,
        });
      case "admin":
      case "device": {
        const owner = personOwner(request.owner);
        if (owner === undefined) {
          throw new AuthRequestError(
            "bad_field",
            `a ${request.kind} token needs owner: a person's owner id (X5.8)`,
          );
        }
        const scopes =
          request.kind === "admin" ? CREDENTIAL_SCOPES.admin : CREDENTIAL_SCOPES.device;
        const defaultExpiry =
          request.kind === "device"
            ? new Date(this.now().getTime() + DEVICE_TOKEN_DAYS * DAY_MS)
            : null;
        return this.tokens.issue({
          ...base,
          kind: request.kind,
          owner,
          scopes,
          owner_basis: "verified",
          expires_at: expires === undefined ? defaultExpiry : expires,
        });
      }
      case "service": {
        const scopes = request.scopes ?? [...CREDENTIAL_SCOPES.service_read];
        if (!serviceScopesValid(scopes)) {
          throw new AuthRequestError(
            "bad_field",
            "a service token reads (sessions:read, search) or writes (sessions:write), not both",
          );
        }
        if (request.service === undefined) {
          throw new AuthRequestError(
            "bad_field",
            "a service token needs service: its name or source id",
          );
        }
        let owner: string;
        try {
          owner = serviceOwner(request.service);
        } catch {
          throw new AuthRequestError(
            "bad_field",
            "service must be words of a-z and 0-9 joined by -",
          );
        }
        if (
          scopes.includes("sessions:write") &&
          this.sources &&
          !this.sources.has(request.service)
        ) {
          throw new AuthRequestError(
            "bad_field",
            `a service token that writes acts for a configured source; no source has id '${request.service}' (X5.4)`,
          );
        }
        return this.tokens.issue({
          ...base,
          kind: "service",
          owner,
          scopes,
          owner_basis: "service",
          expires_at: expires ?? null,
        });
      }
      case "invite":
        return this.issueInvite(request, base);
      default:
        throw new AuthRequestError(
          "bad_field",
          "kind must be org, admin, device, service or invite",
        );
    }
  }

  /** An invite: single-use, and live for `INVITE_DAYS` unless it says otherwise (at most
   * `MAX_INVITE_DAYS`). Without an IdP it must name the owner who redeems it; with one it may
   * name an owner or an email, or no one (anyone the IdP signs in). */
  private issueInvite(
    request: TokenRequest,
    base: Pick<IssueOptions, "visibility" | "expires_at" | "label" | "created_by">,
  ): Promise<{ token: string; record: TokenRecord }> {
    const owner = request.owner === undefined ? undefined : personOwner(request.owner);
    if (request.owner !== undefined && owner === undefined) {
      throw new AuthRequestError("bad_field", "owner must be a person's owner id (X5.8)");
    }
    const email = request.email?.trim().toLowerCase();
    if (email !== undefined && !/^[^\s@]+@[^\s@]+$/.test(email)) {
      throw new AuthRequestError("bad_field", "email must be an email address");
    }
    if (!this.signsIn()) {
      if (owner === undefined) {
        throw new AuthRequestError(
          "bad_field",
          "this server has no IdP, so an invite names who it is for: owner",
        );
      }
      if (email !== undefined) {
        throw new AuthRequestError(
          "bad_field",
          "this server has no IdP to check an email: name the owner instead",
        );
      }
    }
    const now = this.now().getTime();
    const expires = request.expires_at ?? new Date(now + INVITE_DAYS * DAY_MS);
    // A minute's slack: a client computes "30d" on its own clock.
    if (expires.getTime() > now + MAX_INVITE_DAYS * DAY_MS + 60_000) {
      throw new AuthRequestError("bad_field", `an invite lasts at most ${MAX_INVITE_DAYS} days`);
    }
    return this.tokens.issue({
      ...base,
      kind: "invite",
      owner: owner ?? ORG_KEY_OWNER,
      scopes: CREDENTIAL_SCOPES.invite,
      ...(email ? { claims: { email } } : {}),
      expires_at: expires,
    });
  }

  async initAdmin(options: { owner: string; force?: boolean; rotateOrgKey?: boolean }): Promise<{
    admin?: { token: string; record: TokenRecord };
    org_key?: { token: string; record: TokenRecord };
    revoked: TokenRecord[];
  }> {
    const owner = personOwner(options.owner);
    if (owner === undefined) {
      throw new AdminInitError(
        "--owner must be a person's owner id: letters, digits and . _ - @ + (up to 128)",
      );
    }
    const admins = await this.tokens.list({ kind: "admin" });
    const orgKeys = await this.tokens.list({ kind: "org" });
    const makeAdmin = admins.length === 0 || options.force === true;
    if (options.rotateOrgKey && !this.settings.orgKey) {
      throw new AdminInitError("the org key is turned off (auth.org_key.enabled = false)");
    }
    const makeOrgKey =
      this.settings.orgKey && (orgKeys.length === 0 || options.rotateOrgKey === true);
    if (!makeAdmin && !makeOrgKey) {
      throw new AdminInitError(
        `already set up: ${admins.length} admin token(s)${this.settings.orgKey ? " and an org key" : ""} exist. --force makes another admin token; --rotate-org-key replaces the org key`,
      );
    }
    const by = { kind: "admin", principal: "seshi admin init" };
    const result: Awaited<ReturnType<Auth["initAdmin"]>> = { revoked: [] };
    if (makeAdmin) {
      result.admin = await this.tokens.issue({
        kind: "admin",
        owner,
        scopes: CREDENTIAL_SCOPES.admin,
        owner_basis: "verified",
        expires_at: null,
        label: "first admin (seshi admin init)",
        created_by: by,
      });
    }
    if (makeOrgKey) {
      for (const old of orgKeys) {
        const revoked = await this.tokens.revoke(old.id);
        if (revoked) result.revoked.push(revoked);
      }
      result.org_key = await this.tokens.issue({
        kind: "org",
        owner: ORG_KEY_OWNER,
        scopes: CREDENTIAL_SCOPES.org,
        owner_basis: "claimed",
        expires_at: null,
        label: "org key (seshi admin init)",
        created_by: by,
      });
    }
    return result;
  }
}
