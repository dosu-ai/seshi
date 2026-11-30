import { createVerify, generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  applicationDefaultToken,
  CLOUD_PLATFORM_SCOPE,
  credentialsFileToken,
  GCS_READONLY_SCOPE,
  GCS_SCOPE,
  GcsAuthError,
  impersonatedServiceAccountToken,
  metadataServerToken,
  parseCredentialsFile,
  serviceAccountAssertion,
} from "./gcs-auth";
import { StoreError } from "./store";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const NOW = new Date("2026-11-20T09:00:00.000Z");

const serviceAccount = {
  type: "service_account",
  client_email: "seshi@proj.iam.gserviceaccount.com",
  private_key: PEM,
  private_key_id: "kid-1",
  token_uri: "https://oauth2.example/token",
};

interface Seen {
  url: string;
  init?: RequestInit;
}

function recorder(respond: (seen: Seen) => Response) {
  const seen: Seen[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    const request = { url, ...(init ? { init } : {}) };
    seen.push(request);
    return respond(request);
  };
  return { seen, fetch };
}

const tokenAnswer = (token: string, expiresIn = 3600) =>
  new Response(JSON.stringify({ access_token: token, expires_in: expiresIn }));

function decode(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
}

describe("a service account key", () => {
  it("signs an RS256 JWT for the storage scope, to the key's token URI", () => {
    const jwt = serviceAccountAssertion(serviceAccount, NOW);
    const [header, claims, signature] = jwt.split(".") as [string, string, string];
    expect(decode(header)).toEqual({ alg: "RS256", typ: "JWT", kid: "kid-1" });
    expect(decode(claims)).toEqual({
      iss: serviceAccount.client_email,
      scope: GCS_SCOPE,
      aud: "https://oauth2.example/token",
      iat: NOW.getTime() / 1000,
      exp: NOW.getTime() / 1000 + 3600,
    });
    const ok = createVerify("RSA-SHA256")
      .update(`${header}.${claims}`)
      .verify(publicKey, Buffer.from(signature, "base64url"));
    expect(ok).toBe(true);
  });

  it("exchanges the JWT for a token, keeps it until near expiry, and shares one exchange", async () => {
    let now = NOW;
    let n = 0;
    const { seen, fetch } = recorder(() => tokenAnswer(`t${++n}`));
    const token = credentialsFileToken(
      parseCredentialsFile(JSON.stringify(serviceAccount), "key"),
      { fetch, now: () => now },
    );
    expect(await Promise.all([token(), token()])).toEqual(["t1", "t1"]);
    now = new Date(NOW.getTime() + 50 * 60 * 1000);
    expect(await token()).toBe("t1");
    now = new Date(NOW.getTime() + 56 * 60 * 1000);
    expect(await token()).toBe("t2");
    expect(seen).toHaveLength(2);
    expect(seen[0]?.url).toBe("https://oauth2.example/token");
    const form = new URLSearchParams(seen[0]?.init?.body as string);
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    expect(form.get("assertion")?.split(".")).toHaveLength(3);
  });

  it("keeps a token that comes with under five minutes to live for half its life", async () => {
    let now = NOW;
    let n = 0;
    const { seen, fetch } = recorder(() => tokenAnswer(`t${++n}`, 290));
    const token = credentialsFileToken(
      parseCredentialsFile(JSON.stringify(serviceAccount), "key"),
      { fetch, now: () => now },
    );
    expect(await token()).toBe("t1");
    now = new Date(NOW.getTime() + 140 * 1000);
    expect(await token()).toBe("t1");
    now = new Date(NOW.getTime() + 146 * 1000);
    expect(await token()).toBe("t2");
    expect(seen).toHaveLength(2);
  });

  it("says why an exchange was refused", async () => {
    const { fetch } = recorder(
      () =>
        new Response(JSON.stringify({ error: "invalid_grant", error_description: "bad key" }), {
          status: 400,
        }),
    );
    const token = credentialsFileToken(parseCredentialsFile(JSON.stringify(serviceAccount), "k"), {
      fetch,
    });
    const err = await token().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GcsAuthError);
    expect((err as Error).message).toBe(
      "token for service account seshi@proj.iam.gserviceaccount.com: 400 invalid_grant: bad key",
    );
  });
});

describe("a credentials file", () => {
  it("takes gcloud's user credentials, trading the refresh token", async () => {
    const { seen, fetch } = recorder(() => tokenAnswer("user-token"));
    const file = parseCredentialsFile(
      JSON.stringify({
        type: "authorized_user",
        client_id: "cid",
        client_secret: "cs",
        refresh_token: "rt",
      }),
      "adc",
    );
    expect(await credentialsFileToken(file, { fetch })()).toBe("user-token");
    expect(seen[0]?.url).toBe("https://oauth2.googleapis.com/token");
    expect(Object.fromEntries(new URLSearchParams(seen[0]?.init?.body as string))).toEqual({
      grant_type: "refresh_token",
      client_id: "cid",
      client_secret: "cs",
      refresh_token: "rt",
    });
  });

  it("refuses other kinds by name, and what is not one", () => {
    expect(() =>
      parseCredentialsFile(JSON.stringify({ type: "external_account" }), "/k.json"),
    ).toThrow(/\/k\.json: credentials of type external_account are not supported/);
    expect(() => parseCredentialsFile("{", "/k.json")).toThrow(
      "/k.json is not a Google credentials JSON file",
    );
    expect(() =>
      parseCredentialsFile(JSON.stringify({ type: "service_account" }), "/k.json"),
    ).toThrow(StoreError);
  });
});

describe("the metadata server", () => {
  it("asks with Metadata-Flavor: Google, at GCE_METADATA_HOST when set", async () => {
    const { seen, fetch } = recorder(() => tokenAnswer("wi-token"));
    expect(await metadataServerToken({ GCE_METADATA_HOST: "10.0.0.9:8080" }, { fetch })()).toBe(
      "wi-token",
    );
    expect(seen[0]?.url).toBe(
      `http://10.0.0.9:8080/computeMetadata/v1/instance/service-accounts/default/token?scopes=${encodeURIComponent(GCS_SCOPE)}`,
    );
    expect(seen[0]?.init?.headers).toEqual({ "metadata-flavor": "Google" });
  });

  it("gives up on a metadata server that never answers", async () => {
    const token = metadataServerToken(
      {},
      {
        metadataTimeoutMs: 20,
        fetch: (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          }),
      },
    );
    await expect(token()).rejects.toThrow(/did not answer within 0.02 s/);
  });

  it("says where credentials can come from when it does not answer", async () => {
    const token = metadataServerToken(
      {},
      {
        fetch: async () => {
          throw new TypeError("fetch failed");
        },
      },
    );
    await expect(token()).rejects.toThrow(/no Google credentials: the metadata server/);
  });
});

describe("Application Default Credentials", () => {
  const files: Record<string, string> = {
    "/keys/sa.json": JSON.stringify(serviceAccount),
    [join("/home/me", ".config", "gcloud", "application_default_credentials.json")]: JSON.stringify(
      { type: "authorized_user", client_id: "c", client_secret: "s", refresh_token: "r" },
    ),
  };
  const read = (path: string) => {
    const text = files[path];
    if (text === undefined) throw new Error(`ENOENT ${path}`);
    return text;
  };
  const exists = (path: string) => path in files;
  const urlOf = async (env: Record<string, string>) => {
    const { seen, fetch } = recorder(() => tokenAnswer("t"));
    await applicationDefaultToken(env, { fetch, read, exists })();
    return seen[0]?.url;
  };

  it("takes GOOGLE_APPLICATION_CREDENTIALS, then gcloud's file, then the metadata server", async () => {
    expect(await urlOf({ GOOGLE_APPLICATION_CREDENTIALS: "/keys/sa.json", HOME: "/home/me" })).toBe(
      "https://oauth2.example/token",
    );
    expect(await urlOf({ HOME: "/home/me" })).toBe("https://oauth2.googleapis.com/token");
    expect(await urlOf({ HOME: "/nobody" })).toContain(
      "http://metadata.google.internal/computeMetadata/v1/",
    );
  });

  it("fails at once when GOOGLE_APPLICATION_CREDENTIALS names no readable file", () => {
    expect(() =>
      applicationDefaultToken({ GOOGLE_APPLICATION_CREDENTIALS: "/keys/none.json" }, { read }),
    ).toThrow("cannot read Google credentials /keys/none.json");
  });
});

describe("impersonatedServiceAccountToken", () => {
  it("mints a read-only token via IAM Credentials API using a cloud-platform caller token and renews before expiry", async () => {
    let time = Date.parse("2026-11-29T12:00:00Z");
    const now = () => new Date(time);
    let minted = 0;
    const seen: { url: string; headers: Record<string, string>; body?: string }[] = [];
    const fetch = async (input: string, init?: RequestInit) => {
      seen.push({
        url: input,
        headers: (init?.headers as Record<string, string>) ?? {},
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      if (input.includes("/computeMetadata/v1/")) {
        return new Response(JSON.stringify({ access_token: "caller-tok", expires_in: 3600 }));
      }
      minted++;
      const expireTime = new Date(time + 3600_000).toISOString();
      return new Response(JSON.stringify({ accessToken: `imp-${minted}`, expireTime }));
    };
    const token = impersonatedServiceAccountToken(
      "adx-seshi-sql@p.iam.gserviceaccount.com",
      {
        HOME: "/nobody",
      },
      { fetch, now },
    );
    expect(await token()).toBe("imp-1");
    expect(await token()).toBe("imp-1");
    expect(minted).toBe(1);
    expect(seen[0]?.url).toContain(encodeURIComponent(CLOUD_PLATFORM_SCOPE));
    expect(seen[1]?.url).toBe(
      "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/adx-seshi-sql%40p.iam.gserviceaccount.com:generateAccessToken",
    );
    expect(seen[1]?.headers.authorization).toBe("Bearer caller-tok");
    expect(JSON.parse(seen[1]?.body ?? "{}")).toEqual({
      scope: [GCS_READONLY_SCOPE],
      lifetime: "3600s",
    });
    // Advance within the 5-minute renewal window: mints a fresh impersonated token.
    time += 56 * 60 * 1000;
    expect(await token()).toBe("imp-2");
    expect(minted).toBe(2);
  });

  it("throws GcsAuthError when IAM Credentials API refuses impersonation", async () => {
    const token = impersonatedServiceAccountToken(
      "adx-seshi-sql@p.iam.gserviceaccount.com",
      {},
      {
        sourceToken: async () => "caller-tok",
        fetch: async () =>
          new Response(
            JSON.stringify({
              error: { status: "PERMISSION_DENIED", message: "missing tokenCreator" },
            }),
            { status: 403 },
          ),
      },
    );
    await expect(token()).rejects.toThrow(GcsAuthError);
    await expect(token()).rejects.toThrow(/403 PERMISSION_DENIED: missing tokenCreator/);
  });

  it("aborts a hung IAM Credentials exchange at timeoutMs, clears the shared refresh, and retries on the next call", async () => {
    let attempts = 0;
    const token = impersonatedServiceAccountToken(
      "adx-seshi-sql@p.iam.gserviceaccount.com",
      {},
      {
        timeoutMs: 25,
        sourceToken: async () => "caller-tok",
        fetch: (_input, init) => {
          attempts++;
          if (attempts === 1) {
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
            });
          }
          return Promise.resolve(
            new Response(
              JSON.stringify({
                accessToken: "imp-recovered",
                expireTime: new Date(Date.now() + 3600_000).toISOString(),
              }),
            ),
          );
        },
      },
    );
    const [first, second] = await Promise.allSettled([token(), token()]);
    expect(attempts).toBe(1);
    expect(first.status).toBe("rejected");
    expect(second.status).toBe("rejected");
    expect((first as PromiseRejectedResult).reason).toBeInstanceOf(GcsAuthError);

    expect(await token()).toBe("imp-recovered");
    expect(attempts).toBe(2);
  });

  it("aborts a hung credentials-file token exchange at timeoutMs and retries on the next call", async () => {
    let attempts = 0;
    const token = credentialsFileToken(
      parseCredentialsFile(JSON.stringify(serviceAccount), "key"),
      {
        timeoutMs: 25,
        fetch: (_input, init) => {
          attempts++;
          if (attempts === 1) {
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
            });
          }
          return Promise.resolve(tokenAnswer("sa-recovered"));
        },
      },
    );
    await expect(token()).rejects.toThrow(GcsAuthError);
    expect(await token()).toBe("sa-recovered");
    expect(attempts).toBe(2);
  });
});
