import { describe, expect, it } from "vitest";
import { checkServerConfig } from "./check";
import { loadConfig } from "./load";
import { serverConfigSchema } from "./server/index";
import { configEntries, displayTree } from "./show";

const load = (env: Record<string, string>) =>
  loadConfig(serverConfigSchema, {
    env: { SESHI_STORE__URL: "file:///data", ...env },
    resolveSecrets: false,
  });

describe("configEntries", () => {
  it("lists every value with its origin, durations and sizes in units, secrets masked", () => {
    const loaded = load({
      SESHI_AUTH__TOKENS__ALICE: "alice-token-0123456789",
      SESHI_AUTH__SESSION_KEYS__K1__ENV: "SHARED",
      SESHI_RECORDS__FAILED_RETENTION: "7d",
    });
    const byName = Object.fromEntries(configEntries(loaded).map((e) => [e.name, e]));
    expect(byName["store.url"]).toMatchObject({ value: "file:///data", origin: { source: "env" } });
    expect(byName["auth.tokens.alice"]?.value).toBe("<secret>");
    expect(byName["auth.session_keys.k1"]?.value).toBe("<secret: env SHARED>");
    expect(byName["records.failed_retention"]?.value).toBe("7d");
    expect(byName["records.dropped_retention"]).toMatchObject({
      value: "30d",
      origin: { source: "default" },
    });
    expect(byName["limits.max_records_bytes"]?.value).toBe("32MiB");
    expect(byName.sources?.value).toEqual([]);
    expect(byName["auth.owner_aliases"]?.value).toEqual({});
    expect(JSON.stringify(configEntries(loaded))).not.toContain("alice-token");
  });

  it("masks the credential in a URL or a repository, wherever the value is", () => {
    const loaded = loadConfig(serverConfigSchema, {
      env: {
        SESHI_STORE__URL: "file:///data",
        SESHI_STORE__ENDPOINT: "https://bot:SEC/RET@minio.acme.dev",
        SESHI_SERVER__PUBLIC_URL: "https://bot:SECRET@seshi.acme.dev",
        SESHI_CAPTURE__EXCLUDE: "https://bot:SEC/RET@github.com/acme/a,SECRET@github.com/acme/b",
        SESHI_CAPTURE__REDACT_TOOL_CALLS: "SECRET@github.com/acme/c,acme/d",
      },
      resolveSecrets: false,
    });
    const byName = Object.fromEntries(configEntries(loaded).map((e) => [e.name, e.value]));
    expect(byName["store.endpoint"]).toBe("https://***@minio.acme.dev");
    expect(byName["server.public_url"]).toBe("https://***@seshi.acme.dev");
    expect(byName["capture.exclude"]).toEqual([
      "https://***@github.com/acme/a",
      "***@github.com/acme/b",
    ]);
    expect(byName["capture.redact_tool_calls"]).toEqual(["***@github.com/acme/c", "acme/d"]);
    expect(JSON.stringify(displayTree(loaded))).not.toMatch(/SEC|RET/);
    // Only what is shown: the config still holds what was written.
    expect(loaded.config.store.endpoint).toBe("https://bot:SEC/RET@minio.acme.dev");
  });
});

describe("checkServerConfig", () => {
  const config = (env: Record<string, string>, toml?: Record<string, unknown>) =>
    serverConfigSchema.parse({ store: { url: "file:///data" }, ...toml, ...env });

  it("warns when GitHub sign-in cannot check the token's app", () => {
    const github = (extra: Record<string, unknown>) =>
      checkServerConfig(
        config(
          {},
          {
            auth: {
              github: { client_id: "c", orgs: ["acme"], ...extra },
              session_keys: { k1: "k".repeat(32) },
            },
          },
        ),
      ).warnings;
    expect(github({})).toEqual([expect.stringContaining("auth.github has no client_secret")]);
    expect(github({ client_secret: "s" })).toEqual([]);
  });

  it("warns of a credential in a repository list, without showing it", () => {
    const { warnings } = checkServerConfig(
      config(
        {},
        {
          capture: {
            exclude: ["acme/app", "https://bot:SEC/RET@github.com/acme/payroll?token=QSECRET"],
            redact_tool_calls: ["SECRET@github.com/acme/research", "git@github.com:acme/ml.git"],
          },
        },
      ),
    );
    expect(warnings).toEqual([
      expect.stringContaining("capture.exclude[1] has a user or a credential before its host:"),
      expect.stringContaining(
        "capture.redact_tool_calls[0] has a user or a credential before its host:",
      ),
    ]);
    expect(warnings.join("\n")).not.toMatch(/SEC|RET|QSECRET/);
  });

  it("warns that owner visibility is not enforced without an IdP (X5.10)", () => {
    const report = checkServerConfig(
      config(
        {},
        { default_visibility: "owner", sources: [{ id: "o", type: "otlp", visibility: "owner" }] },
      ),
    );
    expect(report.warnings).toEqual([
      'default_visibility, sources[o].visibility = "owner" is not enforced without an IdP: the org key reads every session (X5.10)',
    ]);
    const withIdp = checkServerConfig(
      config(
        {},
        {
          default_visibility: "owner",
          auth: {
            oidc: { issuer: "https://idp.acme.com", client_id: "c" },
            session_keys: { k1: "k".repeat(32) },
          },
        },
      ),
    );
    // Mixed with an IdP, org-key holders can still state anyone's username (X5.12).
    expect(withIdp.warnings).toEqual([
      'default_visibility = "owner" is not enforced against org-key holders: they can state any username; set auth.org_key.enabled = false once everyone signs in (X5.10, X5.12)',
    ]);
    const idpOnly = checkServerConfig(
      config(
        {},
        {
          default_visibility: "owner",
          auth: {
            oidc: { issuer: "https://idp.acme.com", client_id: "c" },
            session_keys: { k1: "k".repeat(32) },
            org_key: { enabled: false },
          },
        },
      ),
    );
    expect(idpOnly.warnings).toEqual([]);
  });

  it("names every provider review sends data to (F3.5)", () => {
    const report = checkServerConfig(
      config(
        {},
        {
          review: {
            policies: [
              {
                id: "p",
                decision: { provider: "anthropic", api_key: "sk-test" },
                redactor: {
                  provider: "openai-compatible",
                  model: "r",
                  base_url: "http://gpu:8000/v1",
                },
              },
              { id: "q", decision: { api_key: "sk-test" } },
            ],
          },
        },
      ),
    );
    expect(report.notices).toEqual([
      "review policy 'p' sends envelopes to anthropic at https://api.anthropic.com (decision: claude-haiku-5-5)",
      "review policy 'p' sends envelopes to openai-compatible at http://gpu:8000/v1 (redactor: r)",
      // The redactor defaults to the decision step's provider and model (F3.5).
      "review policy 'q' sends envelopes to anthropic at https://api.anthropic.com (decision: claude-haiku-5-5)",
      "review policy 'q' sends envelopes to anthropic at https://api.anthropic.com (redactor: claude-haiku-5-5)",
    ]);
    expect(report.warnings).toEqual([]);
  });

  it("warns when a review step sends its key over plain http to another host", () => {
    const step = (base_url: string) =>
      checkServerConfig(
        config(
          {},
          {
            review: {
              policies: [
                {
                  id: "p",
                  decision: { provider: "anthropic", api_key: "sk-test" },
                  redactor: {
                    provider: "openai-compatible",
                    model: "r",
                    api_key: "sk-local",
                    base_url,
                  },
                },
              ],
            },
          },
        ),
      ).warnings;
    expect(step("http://gpu:8000/v1")).toEqual([
      "review policy 'p' redactor sends its api_key and session records unencrypted to http://gpu:8000/v1: use https://, or a model on this machine",
    ]);
    expect(step("http://gpu:8000/v1").join("")).not.toContain("sk-local");
    expect(step("http://bot:SECRET@gpu:8000/v1")).toEqual([
      expect.stringContaining("unencrypted to http://***@gpu:8000/v1: use"),
    ]);
    for (const local of [
      "http://localhost:11434/v1",
      "http://127.0.0.1:8000/v1",
      "http://[::1]:8000/v1",
      "http://ollama.localhost/v1",
      "https://gpu:8000/v1",
    ]) {
      expect(step(local)).toEqual([]);
    }
  });

  it("does not warn about plain http without a key", () => {
    // The notice test above sends to http://gpu:8000/v1 with no redactor key.
    const report = checkServerConfig(
      config(
        {},
        {
          review: {
            policies: [
              {
                id: "p",
                decision: { provider: "anthropic", api_key: "sk-test" },
                redactor: { provider: "openai-compatible", model: "r", base_url: "http://gpu/v1" },
              },
            ],
          },
        },
      ),
    );
    expect(report.warnings).toEqual([]);
  });

  it("warns that openrouter-decisions is untested with a model other than raven-1", () => {
    const report = (model?: string) =>
      checkServerConfig(
        config(
          {},
          {
            review: {
              policies: [
                {
                  id: "p",
                  decision: {
                    provider: "openrouter-decisions",
                    api_key: "or-key",
                    ...(model ? { model } : {}),
                  },
                  redactor: { provider: "anthropic", api_key: "sk-test" },
                },
              ],
            },
          },
        ),
      ).warnings;
    expect(report()).toEqual([]);
    expect(report("langchain/raven-1")).toEqual([]);
    expect(report("typesafe/jev-router")).toEqual([
      "review policy 'p' uses openrouter-decisions with typesafe/jev-router, which seshi has not evaluated: its default thresholds were tuned for langchain/raven-1, and its parts default to 100000 characters unless max_input_chars is set",
    ]);
  });

  it("warns that server.public_url does nothing", () => {
    expect(
      checkServerConfig(config({}, { server: { public_url: "https://seshi.acme.com" } })).warnings,
    ).toEqual([
      "server.public_url has no effect: nothing in seshi reads it (sign-in goes from the CLI to the IdP directly)",
    ]);
    expect(checkServerConfig(config({})).warnings).toEqual([]);
  });

  it("warns that relaxing require_user or require_reply does nothing yet", () => {
    expect(
      checkServerConfig(
        config(
          {},
          {
            filter: { require_reply: false },
            sources: [{ id: "o", type: "otlp", filter: { require_user: false } }],
          },
        ),
      ).warnings,
    ).toEqual([
      "filter.require_reply, sources[o].filter.require_user = false has no effect yet: a session without a user record or a reply cannot be stored as a trace",
    ]);
  });

  it("notes disabled sources", () => {
    expect(
      checkServerConfig(config({}, { sources: [{ id: "o", type: "otlp", enabled: false }] }))
        .notices,
    ).toEqual(["source 'o' is disabled"]);
  });
});
