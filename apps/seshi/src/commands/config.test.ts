import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT } from "../cli/exit";
import { main } from "../main";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seshi-config-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function seshi(argv: string[], env: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    env,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function file(name: string, text: string, mode = 0o600): string {
  const path = join(dir, name);
  writeFileSync(path, text);
  chmodSync(path, mode);
  return path;
}

const VALID = `[store]
url = "s3://acme-sessions/prod"

[auth.tokens]
alice = { env = "ALICE_TOKEN" }

[[sources]]
id = "datadog-prod"
type = "datadog"
api_key = { env = "DD_API_KEY" }
app_key = { file = "${"__DIR__"}/dd-app-key" }
`;

function validConfig(): string {
  file("dd-app-key", "TOPSECRET-VALUE\n");
  return file("seshi.toml", VALID.replace("__DIR__", dir));
}

describe("seshi config check", () => {
  it("says ok, with the file it read", async () => {
    const path = validConfig();
    const { code, out } = await seshi(["config", "check", "--config", path], {
      ALICE_TOKEN: "alice-token-0123456789",
      DD_API_KEY: "dd",
    });
    expect(out).toBe(`ok: ${path}`);
    expect(code).toBe(0);
  });

  it("fails on a secret it cannot read, naming the setting", async () => {
    const path = validConfig();
    const { code, err } = await seshi(["config", "check", "--config", path], {
      ALICE_TOKEN: "alice-token-0123456789",
    });
    expect(code).toBe(3);
    expect(err).toContain(
      "error: sources[datadog-prod].api_key: environment variable DD_API_KEY is not set",
    );
  });

  it("fails on unknown keys and bad values, every one, with where each came from", async () => {
    const path = file("seshi.toml", `[store]\nurl = "s3://b/p"\nregion = 7\nurll = "x"\n`);
    const { code, err } = await seshi(["config", "check", "--config", path], {
      SESHI_FILTER__MIN_CHARS: "lots",
    });
    expect(code).toBe(3);
    expect(err).toContain(`error: store.urll: unknown key (in ${path})`);
    expect(err).toContain(`store.region:`);
    expect(err).toContain("filter.min_chars:");
    expect(err).toContain("(from env SESHI_FILTER__MIN_CHARS)");
  });

  it("runs the server's own checks too", async () => {
    const path = file(
      "seshi.toml",
      `[store]\nurl = "file:///tmp/x"\n[auth.session_keys]\nk1 = "short"\n`,
    );
    const { code, err } = await seshi(["config", "check", "--config", path]);
    expect(code).toBe(3);
    expect(err).toContain("error: auth.session_keys.k1 must be 32+ characters");
  });

  it("loads the redaction packs as serve would, naming what stops one (F2.1)", async () => {
    const good = file(
      "acme.toml",
      'id = "acme"\n[[rules]]\nid = "acme-key"\npattern = "ACME-[0-9]{4}"\n',
    );
    const failing = file(
      "bad.toml",
      'id = "bad"\n[[rules]]\nid = "k"\npattern = "K-[0-9]{4}"\ntests.match = ["K-12"]\n',
    );
    const config = (packs: string[]) =>
      file(
        "seshi.toml",
        `[store]\nurl = "file:///tmp/x"\n[redaction]\npacks = ${JSON.stringify(packs)}\n`,
      );
    expect((await seshi(["config", "check", "--config", config([good])])).code).toBe(0);
    const refused = await seshi(["config", "check", "--config", config([good, failing])]);
    expect(refused.code).toBe(3);
    expect(refused.err).toContain(
      `error: ${failing} (pack bad): k: does not match its test string "K-12"`,
    );
    const missing = await seshi(["config", "check", "--config", config([join(dir, "none.toml")])]);
    expect(missing.code).toBe(3);
    expect(missing.err).toContain("cannot read redaction pack");
  });

  it("prints warnings and notices, and still passes", async () => {
    const path = file(
      "seshi.toml",
      `default_visibility = "owner"
[store]
url = "file:///tmp/x"
[auth.tokens]
alice = "alice-token-0123456789"
[[review.policies]]
id = "default"
decision = { api_key = { env = "TEST_ANTHROPIC_KEY" } }
`,
      0o644,
    );
    const { code, out } = await seshi(["config", "check", "--config", path], {
      TEST_ANTHROPIC_KEY: "sk-test",
    });
    expect(code).toBe(0);
    expect(out).toContain('warning: default_visibility = "owner" is not enforced without an IdP');
    expect(out).toContain(`holds literal secrets (auth.tokens.alice)`);
    expect(out).toContain(
      "note: review policy 'default' sends envelopes to anthropic at https://api.anthropic.com (decision: claude-haiku-5-5)",
    );
    expect(out).toContain(
      "note: review policy 'default' sends envelopes to anthropic at https://api.anthropic.com (redactor: claude-haiku-5-5)",
    );
    expect(out).toContain(`ok: ${path} (2 warnings)`);
  });

  it("refuses a review policy without a provider key (F3.5)", async () => {
    const path = file(
      "seshi.toml",
      `[store]
url = "file:///tmp/x"
[[review.policies]]
id = "default"
decision = { model = "claude-haiku-5-5" }
`,
    );
    const { code, out, err } = await seshi(["config", "check", "--config", path]);
    expect(code).toBe(3);
    expect(out + err).toContain(
      "review.policies[default].decision: anthropic needs an api_key (review is off until a provider key is given)",
    );
  });

  it("answers in JSON", async () => {
    const path = file("seshi.toml", `[store]\nurl = 3\n`);
    const { code, out } = await seshi(["config", "check", "--config", path, "--json"]);
    expect(code).toBe(3);
    expect(JSON.parse(out)).toMatchObject({ ok: false, file: path, warnings: [], notices: [] });
    expect(JSON.parse(out).errors[0]).toContain("store.url:");
  });

  it("checks the CLI's config with --cli", async () => {
    const home = join(dir, "home");
    mkdirSync(join(home, ".config", "seshi"), { recursive: true });
    writeFileSync(join(home, ".config", "seshi", "config.toml"), `theme = "neon"\n`);
    const { code, err } = await seshi(["config", "check", "--cli"], { HOME: home });
    expect(code).toBe(3);
    expect(err).toContain("theme:");
  });

  it("refuses server flags with --cli", async () => {
    const { code, err } = await seshi(["config", "check", "--cli", "--listen", ":1"], {
      HOME: dir,
    });
    expect(code).toBe(3);
    expect(err).toContain("--listen and --roles are server settings");
  });
});

describe("seshi config show", () => {
  it("prints every value, secrets masked and unread", async () => {
    const path = validConfig();
    const { code, out } = await seshi(["config", "show", "--config", path], {
      SESHI_LIMITS__MAX_UPLOAD_BYTES: "128MiB",
    });
    expect(code).toBe(0);
    expect(out).toContain('store.url = "s3://acme-sessions/prod"');
    expect(out).toContain('auth.tokens.alice = "<secret: env ALICE_TOKEN>"');
    expect(out).toContain('sources[datadog-prod].app_key = "<secret: file ');
    expect(out).toContain('limits.max_upload_bytes = "128MiB"');
    expect(out).toContain('records.dropped_retention = "30d"');
    expect(out).not.toContain("TOPSECRET-VALUE");
  });

  it("says where each value came from with --origin", async () => {
    const path = validConfig();
    const { out } = await seshi(
      ["config", "show", "--config", path, "--origin", "--listen", ":9000"],
      { SESHI_FILTER__MIN_CHARS: "500" },
    );
    expect(out).toContain(`# ${path}`);
    expect(out).toContain('server.listen = ":9000"  # flag --listen');
    expect(out).toContain("filter.min_chars = 500  # env SESHI_FILTER__MIN_CHARS");
    expect(out).toContain(`store.url = "s3://acme-sessions/prod"  # file ${path}`);
    expect(out).toContain("filter.require_user = true  # default");
  });

  it("prints JSON: values nested, or a list with origins", async () => {
    const path = validConfig();
    const nested = JSON.parse((await seshi(["config", "show", "--config", path, "--json"])).out);
    expect(nested.store.url).toBe("s3://acme-sessions/prod");
    expect(nested.sources[0].api_key).toBe("<secret: env DD_API_KEY>");
    const listed = JSON.parse(
      (await seshi(["config", "show", "--config", path, "--json", "--origin"])).out,
    );
    expect(listed.file).toBe(path);
    expect(listed.values).toContainEqual({
      path: "store.url",
      value: "s3://acme-sessions/prod",
      origin: { source: "file", path },
    });
  });

  it("shows the CLI's config", async () => {
    const path = file(
      "config.toml",
      `server = "https://seshi.acme.dev"\n[[capture.paths]]\npath = "~/clients/acme"\ncapture = false\n`,
    );
    const { code, out } = await seshi(["config", "show", "--cli", "--config", path, "--origin"], {
      SESHI_THEME: "light",
      SESHI_STORE__URL: "s3://server/setting",
    });
    expect(code).toBe(0);
    expect(out).toContain('server = "https://seshi.acme.dev"');
    expect(out).toContain('theme = "light"  # env SESHI_THEME');
    expect(out).toContain('capture.paths[0].path = "~/clients/acme"');
    expect(out).not.toContain("store.url");
  });

  it("masks a credential written into a URL or a repository, however it is printed", async () => {
    const path = file(
      "config.toml",
      `server = "https://bot:SECRET@seshi.acme.dev"
[capture]
remotes = ["https://bot:SECRET@github.com/acme", "SECRET@github.com/acme/app", "github.com/open/*"]
exclude = ["https://bot:SEC/RET@github.com/acme/payroll"]
redact_tool_calls = ["https://bot:SECRET@github.com/acme/research"]
[labels]
wiki = "https://bot:SECRET@wiki.acme.dev"
contact = "alice@acme.dev"
`,
    );
    const shown = {
      server: "https://***@seshi.acme.dev",
      "capture.remotes": [
        "https://***@github.com/acme",
        "***@github.com/acme/app",
        "github.com/open/*",
      ],
      "capture.exclude": ["https://***@github.com/acme/payroll"],
      "capture.redact_tool_calls": ["https://***@github.com/acme/research"],
      "labels.wiki": "https://***@wiki.acme.dev",
      "labels.contact": "alice@acme.dev",
    };
    for (const flags of [[], ["--origin"], ["--json"], ["--json", "--origin"]]) {
      const { code, out } = await seshi(["config", "show", "--cli", "--config", path, ...flags]);
      expect(code).toBe(0);
      expect(out).not.toMatch(/SEC|RET/);
      if (flags.includes("--json")) continue;
      for (const [name, value] of Object.entries(shown)) {
        expect(out).toContain(`${name} = ${JSON.stringify(value)}`);
      }
    }
    const nested = JSON.parse(
      (await seshi(["config", "show", "--cli", "--config", path, "--json"])).out,
    );
    expect(nested.server).toBe(shown.server);
    expect(nested.capture.remotes).toEqual(shown["capture.remotes"]);
  });
});

describe("seshi config", () => {
  it("prints usage without a subcommand and refuses an unknown one", async () => {
    expect((await seshi(["config"])).code).toBe(2);
    const unknown = await seshi(["config", "edit"]);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain("unknown subcommand 'edit'");
    const help = await seshi(["config", "--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("seshi config show");
  });

  it("refuses unknown flags and --origin on check", async () => {
    expect((await seshi(["config", "show", "--bogus"])).code).toBe(2);
    expect((await seshi(["config", "check", "--origin"])).err).toContain(
      "--origin is for config show",
    );
  });
});

describe("seshi config check --cli", () => {
  it("reports labels out of the limits as errors, the config still loading", async () => {
    const path = file(
      "config.toml",
      `[labels]\nTeam = "x"\nok = "fine"\n[[labels.paths]]\npath = "/w"\nlong = "${"x".repeat(513)}"\n`,
    );
    const { code, err, out } = await seshi(["config", "check", "--cli", "--config", path]);
    expect(code).toBe(EXIT.config);
    expect(err).toContain("error: [labels]: label key 'Team' must be lowercase");
    expect(err).toContain("error: [[labels.paths]] /w: label 'long' is 513 characters long");
    expect(out).toBe("");
    const fine = file("fine.toml", '[labels]\nteam = "platform"\n');
    expect((await seshi(["config", "check", "--cli", "--config", fine])).code).toBe(0);
  });
});
