import { type DeviceCode, deviceFlow, SignInError, webUrl } from "./oidc";

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface GithubTokens {
  access_token: string;
}

/** GitHub's device flow (an OAuth app with "Enable Device Flow" on): a code to enter at
 * github.com/login/device, then an access token the server checks with GitHub on every
 * renewal. An OAuth app's token does not expire, so it is kept as the login's renewal secret. */
export async function githubDeviceFlow(options: {
  url: string;
  clientId: string;
  scopes: readonly string[];
  fetch: Fetch;
  prompt(code: DeviceCode): void | Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<GithubTokens> {
  const base = options.url.replace(/\/+$/, "");
  if (!webUrl(base)) throw new SignInError(`the server names a GitHub that is not https (${base})`);
  try {
    return await deviceFlow<GithubTokens>({
      discovery: {
        device_authorization_endpoint: `${base}/login/device/code`,
        token_endpoint: `${base}/login/oauth/access_token`,
      },
      clientId: options.clientId,
      scopes: options.scopes,
      fetch: options.fetch,
      prompt: options.prompt,
      tokens: (body) => {
        if (typeof body.access_token !== "string") {
          throw new SignInError("GitHub answered without an access token");
        }
        return { access_token: body.access_token };
      },
      ...(options.sleep ? { sleep: options.sleep } : {}),
      ...(options.now ? { now: options.now } : {}),
    });
  } catch (err) {
    if (
      err instanceof SignInError &&
      /device_flow_disabled|device flow must be/i.test(err.message)
    ) {
      throw new SignInError(
        "the server's GitHub app does not allow the device flow: an admin turns on 'Enable Device Flow' in its settings",
      );
    }
    throw err;
  }
}
