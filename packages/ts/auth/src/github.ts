import type { Fetch } from "@seshi/model";
import type { GithubSettings } from "./settings";

/** What the CLI asks GitHub for: `read:org` to show the person's organization memberships,
 * private ones too. Nothing that reads or writes code. */
export const GITHUB_SCOPES = ["read:org"] as const;

/** A GitHub rate limit is no answer about the person: a 5xx, never a refusal, so the CLI keeps
 * its token and tries again later. GitHub answers 403 or 429 with these headers. */
function throwIfLimited(response: Response): void {
  if (response.status !== 403 && response.status !== 429) return;
  const headers = response.headers;
  if (headers.get("x-ratelimit-remaining") === "0" || headers.has("retry-after")) {
    throw new Error(`GitHub's rate limit was reached (${response.status}); try again later`);
  }
}

export class GithubTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GithubTokenError";
  }
}

export interface GithubIdentity {
  id: number;
  /** As GitHub spells it. */
  login: string;
  name?: string;
  /** The public email, which GitHub only lets be a verified one. */
  email?: string;
  admin: boolean;
}

/** Checks a GitHub access token from the CLI's device flow: who it belongs to, that they are an
 * active member of one of the configured organizations (the team boundary), and whether they
 * are on the admin team. With the app's client secret, also that GitHub issued the token to
 * this app, so a token the person gave some other app cannot sign in. Every check asks GitHub
 * again, so leaving the organization ends sign-in at the next renewal. */
export class GithubVerifier {
  private readonly fetchImpl: Fetch;

  constructor(
    private readonly settings: GithubSettings,
    fetchImpl?: Fetch,
  ) {
    this.fetchImpl = fetchImpl ?? ((input, init) => fetch(input, init));
  }

  private async get(path: string, token: string): Promise<Response> {
    try {
      return await this.fetchImpl(`${this.settings.api_url}${path}`, {
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "x-github-api-version": "2022-11-28",
        },
      });
    } catch (err) {
      throw new Error(`cannot reach GitHub: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** Throws `GithubTokenError` saying what was wrong (the API answers 401 with it). */
  async verify(token: string): Promise<GithubIdentity> {
    if (!/^[\x21-\x7e]{1,512}$/.test(token)) throw new GithubTokenError("not a GitHub token");
    // The token's own quota first: a made-up token is refused here, before the app's quota is
    // spent on it.
    const userResponse = await this.get("/user", token);
    if (userResponse.status === 401) {
      throw new GithubTokenError("GitHub does not accept the token (revoked or expired)");
    }
    throwIfLimited(userResponse);
    if (!userResponse.ok) throw new Error(`GitHub answered ${userResponse.status} for /user`);
    if (this.settings.client_secret) await this.checkApp(token);
    const user = (await userResponse.json()) as Record<string, unknown>;
    if (typeof user.id !== "number" || typeof user.login !== "string") {
      throw new Error("GitHub's /user answer has no id or login");
    }
    if (user.type !== undefined && user.type !== "User") {
      throw new GithubTokenError("only a person's GitHub account may sign in");
    }
    if (!(await this.memberOfAny(token))) {
      throw new GithubTokenError(
        `${user.login} is not an active member of ${this.settings.orgs.join(" or ")} on GitHub (or the sign-in app is not allowed to see it)`,
      );
    }
    const admin = await this.onAdminTeam(token, user.login);
    return {
      id: user.id,
      login: user.login,
      ...(typeof user.name === "string" && user.name ? { name: user.name } : {}),
      ...(typeof user.email === "string" && user.email ? { email: user.email } : {}),
      admin,
    };
  }

  /** `POST /applications/{client_id}/token`, which only answers 200 for a token this app was
   * issued, and only to a caller holding the app's secret. */
  private async checkApp(token: string): Promise<void> {
    const { client_id, client_secret } = this.settings;
    let response: Response;
    try {
      response = await this.fetchImpl(
        `${this.settings.api_url}/applications/${encodeURIComponent(client_id)}/token`,
        {
          method: "POST",
          headers: {
            accept: "application/vnd.github+json",
            authorization: `Basic ${Buffer.from(`${client_id}:${client_secret}`).toString("base64")}`,
            "content-type": "application/json",
            "x-github-api-version": "2022-11-28",
          },
          body: JSON.stringify({ access_token: token }),
        },
      );
    } catch (err) {
      throw new Error(`cannot reach GitHub: ${err instanceof Error ? err.message : err}`);
    }
    throwIfLimited(response);
    if (response.status === 404 || response.status === 422) {
      throw new GithubTokenError("the token was not issued to this server's GitHub app");
    }
    if (response.status === 401) {
      throw new Error(
        "GitHub refused auth.github.client_secret: check it belongs to auth.github.client_id",
      );
    }
    if (!response.ok) {
      throw new Error(`GitHub answered ${response.status} checking the token's app`);
    }
  }

  private async memberOfAny(token: string): Promise<boolean> {
    for (const org of this.settings.orgs) {
      const response = await this.get(`/user/memberships/orgs/${encodeURIComponent(org)}`, token);
      throwIfLimited(response);
      if (response.status === 403 || response.status === 404) continue;
      if (!response.ok) {
        throw new Error(`GitHub answered ${response.status} for the membership in ${org}`);
      }
      const membership = (await response.json()) as { state?: unknown };
      if (membership.state === "active") return true;
    }
    return false;
  }

  private async onAdminTeam(token: string, login: string): Promise<boolean> {
    const team = this.settings.admin_team;
    if (!team) return false;
    const [org, slug] = team.split("/") as [string, string];
    const response = await this.get(
      `/orgs/${encodeURIComponent(org)}/teams/${encodeURIComponent(slug)}/memberships/${encodeURIComponent(login)}`,
      token,
    );
    throwIfLimited(response);
    if (response.status === 403 || response.status === 404) return false;
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${team}`);
    const membership = (await response.json()) as { state?: unknown };
    return membership.state === "active";
  }
}
