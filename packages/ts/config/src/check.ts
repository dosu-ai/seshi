import { maskedEntry, maskedUrls } from "@seshi/model/exclude";
import { insecureRemoteUrl } from "./server/common";
import {
  DEFAULT_MAX_INPUT_CHARS,
  RAVEN_MODEL,
  resolveSteps,
  type ServerConfig,
} from "./server/index";

export interface CheckReport {
  warnings: string[];
  notices: string[];
}

export function checkServerConfig(config: ServerConfig): CheckReport {
  const warnings: string[] = [];
  const notices: string[] = [];

  if (config.auth.org_key.enabled) {
    const owners = [
      ...(config.default_visibility === "owner" ? ["default_visibility"] : []),
      ...config.sources
        .filter((s) => s.visibility === "owner")
        .map((s) => `sources[${s.id}].visibility`),
    ];
    if (owners.length > 0) {
      warnings.push(
        config.auth.oidc === undefined && config.auth.github === undefined
          ? `${owners.join(", ")} = "owner" is not enforced without an IdP: the org key reads every session (X5.10)`
          : `${owners.join(", ")} = "owner" is not enforced against org-key holders: they can state any username; set auth.org_key.enabled = false once everyone signs in (X5.10, X5.12)`,
      );
    }
  }

  if (config.auth.github !== undefined && config.auth.github.client_secret === undefined) {
    warnings.push(
      "auth.github has no client_secret: any GitHub token of a member that can read their org memberships signs in as them, not only one issued to this app",
    );
  }

  const relaxed = [
    ...(["require_user", "require_reply"] as const)
      .filter((rule) => config.filter[rule] === false)
      .map((rule) => `filter.${rule}`),
    ...config.sources.flatMap((s) =>
      (["require_user", "require_reply"] as const)
        .filter((rule) => s.filter?.[rule] === false)
        .map((rule) => `sources[${s.id}].filter.${rule}`),
    ),
  ];
  if (relaxed.length > 0) {
    warnings.push(
      `${relaxed.join(", ")} = false has no effect yet: a session without a user record or a reply cannot be stored as a trace`,
    );
  }

  if (config.server.public_url !== undefined) {
    warnings.push(
      "server.public_url has no effect: nothing in seshi reads it (sign-in goes from the CLI to the IdP directly)",
    );
  }

  if (config.search.backend === "lance" && config.search.path !== undefined) {
    warnings.push(
      'search.path is not read with search.backend = "lance": the index is in object storage (search.lance.uri)',
    );
  }

  for (const list of ["exclude", "redact_tool_calls"] as const) {
    config.capture[list].forEach((entry, i) => {
      const masked = maskedEntry(entry);
      if (masked === entry.trim()) return;
      warnings.push(
        `capture.${list}[${i}]: ${JSON.stringify(masked)} has a user or a credential before its host: write host/owner/name, and change the credential if it was one`,
      );
    });
  }

  for (const policy of config.review.policies) {
    const steps = resolveSteps(policy);
    if (
      steps.decision.provider === "openrouter-decisions" &&
      steps.decision.model !== RAVEN_MODEL
    ) {
      warnings.push(
        `review policy '${policy.id}' uses openrouter-decisions with ${steps.decision.model}, which seshi has not evaluated: its default thresholds were tuned for ${RAVEN_MODEL}, and its parts default to ${DEFAULT_MAX_INPUT_CHARS} characters unless max_input_chars is set`,
      );
    }
    for (const step of ["decision", "redactor"] as const) {
      const model = steps[step];
      const url = maskedUrls(model.base_url ?? "");
      const where = url ? ` at ${url}` : "";
      if (model.api_key !== undefined && model.base_url && insecureRemoteUrl(model.base_url)) {
        warnings.push(
          `review policy '${policy.id}' ${step} sends its api_key and session records unencrypted to ${url}: use https://, or a model on this machine`,
        );
      }
      notices.push(
        `review policy '${policy.id}' sends envelopes to ${model.provider}${where} (${step}: ${model.model})`,
      );
    }
  }

  for (const source of config.sources) {
    if (!source.enabled) notices.push(`source '${source.id}' is disabled`);
  }
  return { warnings, notices };
}
