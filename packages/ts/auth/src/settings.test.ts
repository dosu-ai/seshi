import { loadConfig, serverConfigSchema } from "@seshi/config";
import { describe, expect, it } from "vitest";
import { AuthSettingsError, authSettings } from "./settings";

const config = (env: Record<string, string>) =>
  loadConfig(serverConfigSchema, { env: { SESHI_STORE__URL: "file:///tmp/x", ...env } }).config;

describe("authSettings", () => {
  it("reveals and checks [auth]", () => {
    const settings = authSettings(
      config({
        SESHI_AUTH__TOKENS__ALICE: " alice-token-0123456789 ",
        SESHI_AUTH__ORG_KEY__ENABLED: "false",
        SESHI_AUTH__OIDC__ISSUER: "https://acme.okta.com",
        SESHI_AUTH__OIDC__CLIENT_ID: "cli",
        SESHI_AUTH__OIDC__ADMIN_GROUP: "admins",
        SESHI_AUTH__SESSION_KEYS__K1: "k".repeat(32),
        SESHI_AUTH__ADMINS: "Ops@Acme.com",
        SESHI_AUTH__OWNER_ALIASES__ALICE: "alice@acme.com",
      }),
    );
    expect(settings).toEqual({
      staticTokens: [{ token: "alice-token-0123456789", owner: "alice" }],
      orgKey: false,
      oidc: {
        issuer: "https://acme.okta.com",
        client_id: "cli",
        audience: "cli",
        owner_claim: "sub",
        admin_group: "admins",
        groups_claim: "groups",
        hosted_domains: [],
        issuers: ["https://acme.okta.com"],
      },
      admins: ["ops@acme.com"],
      aliases: { alice: "alice@acme.com" },
      sessionKeys: { k1: "k".repeat(32) },
      signingKeyId: "k1",
      memberSql: false,
    });
  });

  it("takes Google with its Workspace domains, and its issuer without the scheme", () => {
    const google = authSettings(
      config({
        SESHI_AUTH__OIDC__ISSUER: "https://accounts.google.com/",
        SESHI_AUTH__OIDC__CLIENT_ID: "123.apps.googleusercontent.com",
        SESHI_AUTH__OIDC__CLIENT_SECRET: "GOCSPX-installed",
        SESHI_AUTH__OIDC__HOSTED_DOMAINS: "Acme.com",
        SESHI_AUTH__SESSION_KEYS__K1: "k".repeat(32),
      }),
    ).oidc;
    expect(google).toMatchObject({
      issuer: "https://accounts.google.com",
      client_secret: "GOCSPX-installed",
      hosted_domains: ["acme.com"],
      issuers: ["https://accounts.google.com", "accounts.google.com"],
    });
  });

  it("reads [auth.github]", () => {
    const github = authSettings(
      config({
        SESHI_AUTH__GITHUB__CLIENT_ID: "Ov23li",
        SESHI_AUTH__GITHUB__CLIENT_SECRET: "app-secret",
        SESHI_AUTH__GITHUB__ORGS: "Acme",
        SESHI_AUTH__GITHUB__ADMIN_TEAM: "Acme/Seshi-Admins",
        SESHI_AUTH__SESSION_KEYS__K1: "k".repeat(32),
      }),
    ).github;
    expect(github).toEqual({
      client_id: "Ov23li",
      client_secret: "app-secret",
      orgs: ["acme"],
      admin_team: "acme/seshi-admins",
      owner: "login",
      url: "https://github.com",
      api_url: "https://api.github.com",
    });
    expect(
      authSettings(
        config({
          SESHI_AUTH__GITHUB__CLIENT_ID: "x",
          SESHI_AUTH__GITHUB__ORGS: "acme",
          SESHI_AUTH__GITHUB__URL: "https://github.acme.internal/",
          SESHI_AUTH__SESSION_KEYS__K1: "k".repeat(32),
        }),
      ).github?.api_url,
    ).toBe("https://github.acme.internal/api/v3");
  });

  it("gives members sql from [search.sql] members on a LanceDB index", () => {
    const lance = {
      SESHI_STORE__URL: "s3://seshi/prod",
      SESHI_SEARCH__BACKEND: "lance",
      SESHI_SEARCH__SQL__STORAGE__ACCESS_KEY_ID: "reader",
      SESHI_SEARCH__SQL__STORAGE__SECRET_ACCESS_KEY: "reader-secret",
    };
    expect(authSettings(config(lance)).memberSql).toBe(false);
    expect(authSettings(config({ ...lance, SESHI_SEARCH__SQL__MEMBERS: "true" })).memberSql).toBe(
      true,
    );
  });

  it("names the setting that cannot work", () => {
    const fails = (env: Record<string, string>, message: string) => {
      expect(() => authSettings(config(env))).toThrow(AuthSettingsError);
      expect(() => authSettings(config(env))).toThrow(message);
    };
    fails({ SESHI_AUTH__TOKENS__ALICE: "short" }, "auth.tokens.alice must be 16+");
    fails(
      { SESHI_AUTH__TOKENS__ALICE: "replace-with-openssl-rand-hex-24" },
      "auth.tokens.alice is still the placeholder from .env.example",
    );
    fails(
      {
        SESHI_AUTH__TOKENS__A: "same-token-0123456789",
        SESHI_AUTH__TOKENS__B: "same-token-0123456789",
      },
      "the same token",
    );
    fails({ SESHI_AUTH__SESSION_KEYS__K1: "short" }, "auth.session_keys.k1 must be 32+");
    fails({ SESHI_AUTH__OWNER_ALIASES__A: "b", SESHI_AUTH__OWNER_ALIASES__B: "a" }, "circle");
  });
});
