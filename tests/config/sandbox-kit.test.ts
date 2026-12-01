/** The Docker Sandboxes kit (deploy/sandbox/) read as files: the descriptor installs this
 * repository's version, its token goes only where its network rule lets it, its hooks run a
 * helper the image carries and see the variables they read, it never names a `SESHI_*`
 * variable seshi would refuse, it rejects org-key mode, requires a port in `host`, and pins
 * its frontends, base image, and release binary digests. The example environment files hold no
 * secret. The helper and `demo.sh reset` also run here against stand-in `seshi`, `sbx` and
 * `docker` programs. scripts/sandbox-kit-smoke.sh builds the kit and runs it for real. */

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cliConfigSchema, isSettingName, shapeOf } from "@seshi/config";
import { NOT_SETTINGS_ENV } from "@seshi/config/paths";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..");
const SANDBOX = join(ROOT, "deploy", "sandbox");
const KIT = join(SANDBOX, "seshi-sandbox-kit");
const read = (path: string) => readFileSync(path, "utf8");

type Hook = { command: string | string[]; user?: string; env?: string[]; background?: boolean };
type Capability = { type: string; optional?: boolean; config: Record<string, unknown> };
type Descriptor = {
  schemaVersion: string;
  kind: string;
  args: Record<string, { default?: string; pattern?: string; buildArg?: string }>;
  provides: string[];
  integrates: string[];
  capabilities: Capability[];
};

const descriptorText = read(join(KIT, "seshi-sandbox-kit.yaml"));
const descriptor = Bun.YAML.parse(descriptorText) as Descriptor;
const dockerfile = read(join(KIT, "seshi-sandbox-kit.dockerfile"));
const helper = read(join(KIT, "seshi-sandbox"));
const demo = read(join(SANDBOX, "demo.sh"));
const capability = (type: string) => {
  const found = descriptor.capabilities.filter((c) => c.type === type);
  expect(found, type).toHaveLength(1);
  return found[0] as Capability;
};
const network = capability("com.docker.sandbox/network-policy@1").config as {
  runtime: { allow: string[] };
};
const credential = capability("com.docker.sandbox/credential@1");
const lifecycle = capability("com.docker.sandbox/lifecycle@1").config as {
  install: Hook[];
  startup: Hook[];
};
const examples = ["claude.sbxenv.yaml", "codex.sbxenv.yaml"].map((name) => ({
  name,
  text: read(join(SANDBOX, "examples", name)),
}));

describe("deploy/sandbox/seshi-sandbox-kit", () => {
  it("is a v3 mixin whose build frontends are pinned by digest", () => {
    expect(descriptorText.split("\n")[0]).toMatch(
      /^# syntax=docker\/sandbox-kit:3@sha256:[0-9a-f]{64}$/,
    );
    expect(dockerfile.split("\n")[0]).toMatch(
      /^# syntax=docker\/dockerfile:1@sha256:[0-9a-f]{64}$/,
    );
    expect(descriptor.schemaVersion).toBe("3");
    expect(descriptor.kind).toBe("mixin");
    // Orders its hooks after the stock agents', whose settings it adds to.
    expect(descriptor.integrates).toEqual(["claude", "codex"]);
  });

  it("installs this repository's version, which a release rewrites", () => {
    const model = JSON.parse(read(join(ROOT, "packages/ts/model/package.json")));
    expect(descriptor.args.version?.default).toBe(model.version);
    expect(descriptor.args.version?.buildArg).toBe("SESHI_VERSION");
    expect(dockerfile).toContain("ARG SESHI_VERSION");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: sandbox-kit expression, meant literally
    expect(descriptor.provides).toEqual(["seshi@${{ kit.args.version }}"]);
  });

  it("omits org-key mode (no user arg) and requires a port in host", () => {
    expect(descriptor.args).not.toHaveProperty("user");
    const hostPattern = new RegExp(descriptor.args.host?.pattern ?? "");
    expect(hostPattern.test("localhost:7200")).toBe(true);
    expect(hostPattern.test("seshi.example.com:443")).toBe(true);
    expect(hostPattern.test("seshi.example.com")).toBe(false);
    const startupCmd = [lifecycle.startup[0]?.command].flat();
    expect(startupCmd.some((part) => part.startsWith("--user="))).toBe(false);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: sandbox-kit expression, meant literally
    expect(startupCmd).toContain("--host=${{ kit.args.host }}");
  });

  it("declares every arg it references", () => {
    for (const [, name] of descriptorText.matchAll(/\$\{\{ kit\.args\.(\w+) \}\}/g)) {
      expect(descriptor.args, name).toHaveProperty(name as string);
    }
  });

  it("sends the token only to the server its network rule allows", () => {
    expect(credential.optional).toBe(true);
    const config = credential.config as {
      service: string;
      phase: string;
      apiKey: { name: string; proxyManaged: boolean; inject: { domain: string; format: string }[] };
    };
    expect(config.service).toBe("seshi");
    expect(config.phase).toBe("runtime");
    expect(config.apiKey.proxyManaged).toBe(true);
    expect(config.apiKey.inject.length).toBeGreaterThan(0);
    for (const rule of config.apiKey.inject) {
      expect(network.runtime.allow).toContain(rule.domain);
      expect(rule.format).toBe("Bearer %s");
    }
    // biome-ignore lint/suspicious/noTemplateCurlyInString: sandbox-kit expression, meant literally
    expect(network.runtime.allow).toEqual(["${{ kit.args.host }}"]);
    // The startup hook signs in with it, so it must see the variable.
    expect(lifecycle.startup[0]?.env).toContain(config.apiKey.name);
  });

  it("runs a helper the image carries, as the agent", () => {
    const hooks = [...lifecycle.install, ...lifecycle.startup];
    expect(hooks.length).toBe(2);
    for (const hook of hooks) {
      expect(hook.user).toBe("agent");
      expect([hook.command].flat()[0]).toBe("/usr/local/bin/seshi-sandbox");
    }
    expect([lifecycle.install[0]?.command].flat()[1]).toBe("setup");
    expect([lifecycle.startup[0]?.command].flat()[1]).toBe("start");
    // A boot must not wait on a server that may be down.
    expect(lifecycle.startup[0]?.background).toBe(true);
    expect(dockerfile).toContain("COPY seshi-sandbox /out/usr/local/bin/seshi-sandbox");
    expect(statSync(join(KIT, "seshi-sandbox")).mode & 0o111).not.toBe(0);
    expect(helper.split("\n")[0]).toBe("#!/bin/sh");
    expect(helper).toContain("status)");
    expect(helper).toContain("upload --since 30d --json");
  });

  it("names no SESHI_* variable that seshi would refuse", () => {
    const shape = shapeOf(cliConfigSchema);
    const files = [descriptorText, dockerfile, helper, demo, ...examples.map((e) => e.text)];
    // Build args reach the Dockerfile only, never seshi's runtime environment.
    const buildArgs = new Set<string | undefined>(
      Object.values(descriptor.args).map((arg) => arg.buildArg),
    );
    for (const [, name] of dockerfile.matchAll(/^ARG (SESHI_[A-Z0-9_]+)/gm)) {
      buildArgs.add(name);
    }
    const names = new Set(
      files
        .flatMap((text) => text.match(/\bSESHI_[A-Z0-9_]+/g) ?? [])
        .filter((name) => !buildArgs.has(name)),
    );
    expect(names.size).toBeGreaterThan(0);
    for (const name of names) {
      expect(
        NOT_SETTINGS_ENV.includes(name) || isSettingName(shape, name),
        `${name} is neither a CLI setting nor one seshi passes over`,
      ).toBe(true);
    }
  });

  it("pins its Linux archive digests and base image", () => {
    expect(dockerfile).toMatch(/^ARG SESHI_SHA256_AMD64=[0-9a-f]{64}$/m);
    expect(dockerfile).toMatch(/^ARG SESHI_SHA256_ARM64=[0-9a-f]{64}$/m);
    expect(dockerfile).toContain(
      'printf \'%s  %s\\n\' "$expected" "seshi-linux-$arch.tar.gz" | sha256sum -c -',
    );
    expect(dockerfile).toContain("sha256sum -c -");
    for (const from of dockerfile.match(/^FROM .*$/gm) ?? []) {
      if (/^FROM scratch$/.test(from)) continue;
      expect(from).toMatch(/@sha256:[0-9a-f]{64}/);
    }
  });
});

describe("deploy/sandbox/demo.sh", () => {
  it("is an executable sh script isolated from the default server and checks flush before rm", () => {
    expect(demo.split("\n")[0]).toBe("#!/bin/sh");
    expect(statSync(join(SANDBOX, "demo.sh")).mode & 0o111).not.toBe(0);
    expect(demo).toContain("BOX_PREFIX=seshi-claude-demo");
    // It keeps no token on the host. It never prunes the whole seshi binding (a person's own
    // domains are in it), never runs `sbx exec` to tell whose a sandbox is (that boots a stopped
    // one), and runs Compose only for its own run's project.
    expect(demo).not.toMatch(/sbx secret (set|rm)/);
    expect(demo).not.toMatch(/^\s*sbx env rm/m);
    expect(demo).not.toMatch(/sbx exec "\$target"/);
    expect(demo).toContain('PROJECT="$DEMO_PROJECT-$RUN_ID"');
    expect(demo).toContain('docker compose -p "$PROJECT"');
    expect(demo).not.toMatch(/docker compose -p "\$DEMO_PROJECT"/);
    // Scene 1 showed the plan; without --force a non-TTY run fails and a TTY run hides the prompt.
    expect(demo).toContain('sbx env run --detach --force "$DEMO_ENV_FILE"');
    expect(demo).toContain("seshi-sandbox login --server=");
    expect(demo).toContain('ENV_FILE="$KIT_DIR/examples/claude.sbxenv.yaml"');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX shell parameter expansion, meant literally
    expect(demo).toContain("DEMO_PROJECT=${DEMO_PROJECT:-seshi-demo}");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX shell parameter expansion, meant literally
    expect(demo).toContain("DEMO_PORT=${DEMO_PORT:-17200}");
    expect(demo).toContain('if sbx exec "$BOX" -- seshi-sandbox flush');
    expect(demo).toContain("claude.rc");
  });
});

describe("deploy/sandbox/examples", () => {
  it.each(examples)("$name uses the kit beside it and holds no secret", ({ text }) => {
    const env = Bun.YAML.parse(text) as {
      schemaVersion: string;
      args?: Record<string, { default?: string }>;
      kits: { source: string; args?: Record<string, string> }[];
      secrets?: Record<string, Record<string, unknown>>;
      lifecycle?: { preRemove?: { command: string }[] };
    };
    expect(env.schemaVersion).toBe("1");
    expect(env.args).not.toHaveProperty("user");
    expect(env.kits.map((k) => k.source)).toContain("../seshi-sandbox-kit");
    for (const name of Object.keys(env.kits[0]?.args ?? {})) {
      expect(descriptor.args, name).toHaveProperty(name);
    }
    for (const source of Object.values(env.secrets ?? {})) {
      expect(source).not.toHaveProperty("value");
    }
    // Sessions the uploader has not sent go with the sandbox, so removal flushes first.
    expect(env.lifecycle?.preRemove?.map((c) => c.command).join("\n")).toContain(
      "seshi-sandbox flush",
    );
  });
});

/** A folder of stand-in programs. Each logs its arguments to `calls` and runs `body`. */
function stubs(dir: string, programs: Record<string, string>) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  for (const [name, body] of Object.entries(programs)) {
    const path = join(bin, name);
    writeFileSync(path, `#!/bin/sh\necho "${name} $*" >>"${join(dir, "calls")}"\n${body}\n`);
    chmodSync(path, 0o755);
  }
  return bin;
}
const calls = (dir: string) => (existsSync(join(dir, "calls")) ? read(join(dir, "calls")) : "");

// `seshi whoami --json` as seshi prints it, for a credential of this kind and these scopes.
const whoami = (identity: Record<string, unknown>) =>
  JSON.stringify(
    {
      mode: "server",
      where: "http://seshi:7200",
      identity: { storage: { url: "file:///data" }, ...identity },
      login: { mode: "token", stored_in: "file" },
    },
    null,
    2,
  );
const DEVICE = whoami({
  owner: "dev@example.com",
  kind: "device",
  role: "member",
  scopes: ["sessions:write"],
});
const ADMIN = whoami({
  owner: "admin@example.com",
  kind: "admin",
  role: "admin",
  scopes: ["sessions:write", "sessions:read", "sessions:delete", "search", "tokens:admin"],
});
// A listener that answers 200 to everything: seshi prints what it got, which names no owner.
const OWNERLESS = JSON.stringify(
  { mode: "server", where: "http://fake:7300", identity: {} },
  null,
  2,
);

describe.skipIf(process.platform === "win32")("seshi-sandbox against a stand-in seshi", () => {
  let dir: string;
  // The helper with its seshi swapped for a stand-in: `login` stores a credential file (or
  // exits LOGIN_RC), `whoami --json` prints WHOAMI while the file is there, `logout` removes it.
  function runHelper(args: string[], env: Record<string, string>, input = "") {
    const bin = stubs(dir, {
      seshi: `
case "$1" in
  login) cat >/dev/null; [ "\${LOGIN_RC:-0}" = 0 ] || { echo "refused" >&2; exit "$LOGIN_RC"; }
    printf '%s' "$WHOAMI" >"${dir}/credential" ;;
  whoami) [ -f "${dir}/credential" ] || { echo "not signed in" >&2; exit 4; }; cat "${dir}/credential" ;;
  logout) rm -f "${dir}/credential" ;;
  capture) printf '{"here": {"capture": true, "reason": "on"}, "agents": []}\\n' ;;
esac
exit 0`,
    });
    const script = join(dir, "seshi-sandbox");
    writeFileSync(
      script,
      helper.replace("SESHI=/usr/local/bin/seshi", `SESHI=${join(bin, "seshi")}`),
    );
    const home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    return spawnSync("sh", [script, ...args], {
      input,
      encoding: "utf8",
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, LOGIN_TRIES: "1", ...env },
    });
  }
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "seshi-sandbox-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("keeps a device token typed in", () => {
    const out = runHelper(["login", "--server=http://seshi:7200"], { WHOAMI: DEVICE }, "tok");
    expect(out.status, out.stdout + out.stderr).toBe(0);
    expect(out.stdout).toContain("signed in to http://seshi:7200 as dev@example.com");
    expect(existsSync(join(dir, "credential"))).toBe(true);
    const status = runHelper(["status"], {});
    expect(status.status, status.stdout).toBe(0);
    expect(status.stdout).toContain("sign-in ok: dev@example.com on http://seshi:7200");
  });

  it("refuses an admin token on stdin, signs out and removes it", () => {
    const out = runHelper(["login", "--server=http://seshi:7200"], { WHOAMI: ADMIN }, "tok");
    expect(out.status).toBe(1);
    expect(out.stdout).toContain("the credential is admin, not a device token");
    expect(out.stdout).toContain("removed the stored credential");
    expect(calls(dir)).toContain("seshi logout --server http://seshi:7200");
    expect(existsSync(join(dir, "credential"))).toBe(false);
  });

  it("refuses a device token that carries more than upload and read scopes", () => {
    const wide = whoami({ owner: "d@example.com", kind: "device", scopes: ["sessions:delete"] });
    const out = runHelper(["login", "--server=http://seshi:7200"], { WHOAMI: wide }, "tok");
    expect(out.status).toBe(1);
    expect(out.stdout).toContain("the device token has the sessions:delete scope");
    expect(existsSync(join(dir, "credential"))).toBe(false);
  });

  it("refuses an admin token from SESHI_TOKEN at start, without failing the boot", () => {
    const out = runHelper(["start", "--server=http://seshi:7200", "--host=seshi:7200"], {
      WHOAMI: ADMIN,
      SESHI_TOKEN: "tok",
    });
    expect(out.status).toBe(0);
    expect(out.stdout).toContain("the credential is admin, not a device token");
    expect(existsSync(join(dir, "credential"))).toBe(false);
  });

  it("signs out of an admin token signed in by hand when the sandbox boots", () => {
    writeFileSync(join(dir, "credential"), ADMIN);
    const out = runHelper(["start", "--server=http://seshi:7200", "--host=seshi:7200"], {});
    expect(out.stdout).toContain("the credential is admin, not a device token");
    expect(existsSync(join(dir, "credential"))).toBe(false);
  });

  it("status fails for an ownerless 200 and for an admin token signed in by hand", () => {
    writeFileSync(join(dir, "credential"), OWNERLESS);
    let out = runHelper(["status"], {});
    expect(out.status).toBe(1);
    expect(out.stdout).toContain("names no owner");
    expect(out.stdout).not.toContain("sign-in ok");
    expect(out.stdout).not.toContain("undefined");
    writeFileSync(join(dir, "credential"), ADMIN);
    out = runHelper(["status"], {});
    expect(out.status).toBe(1);
    expect(out.stdout).toContain("sign-in REFUSED");
    expect(out.stdout).not.toContain("sign-in ok");
  });

  it("explains a refusal by where the token came from", () => {
    const typed = runHelper(["login", "--server=http://seshi:7200"], { LOGIN_RC: "5" }, "bad");
    expect(typed.status).toBe(1);
    expect(typed.stdout).toContain("refused the device token on stdin");
    expect(typed.stdout).not.toContain("placeholder");
    const proxied = runHelper(["start", "--server=http://seshi:7200", "--host=seshi:7200"], {
      LOGIN_RC: "5",
      SESHI_TOKEN: "proxy-managed",
    });
    expect(proxied.stdout).toContain("refused the token in SESHI_TOKEN");
    expect(proxied.stdout).toContain("placeholder");
  });
});

describe.skipIf(process.platform === "win32")("demo.sh reset", () => {
  let dir: string;
  let state: string;
  let home: string;
  // sbx lists SBX_LS; docker lists DOCKER_PS as the project's containers, started from DOCKER_WD.
  function reset(env: Record<string, string> = {}) {
    const bin = stubs(dir, {
      sbx: `[ "$1 $2" = "ls --json" ] && printf '%s' "\${SBX_LS:-[]}"; exit 0`,
      docker: `
case "$1" in
  ps) printf '%s\\n' "\${DOCKER_PS:-}" | sed '/^$/d' ;;
  inspect) printf '%s\\n' "\${DOCKER_WD:-}" ;;
esac
exit 0`,
      seshi: "exit 0",
    });
    return spawnSync("sh", [join(SANDBOX, "demo.sh"), "reset"], {
      encoding: "utf8",
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, DEMO_STATE: state, ...env },
    });
  }
  const record = (lines: string) => {
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "run.env"), lines);
  };
  const credentials = () => join(home, ".config", "sbx", "credentials.yaml");

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "seshi-demo-"));
    state = join(dir, "state");
    home = join(dir, "home");
    mkdirSync(join(home, ".config", "sbx"), { recursive: true });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("with no run record, touches nothing", () => {
    const out = reset({ SBX_LS: '[{"name":"seshi-claude-demo-0a0b0c0d","id":"x"}]' });
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toContain("nothing to remove");
    // Not even a look: no sbx, no docker, no compose.
    expect(calls(dir)).toBe("");
  });

  it("removes only its own binding domain and leaves the rest of credentials.yaml", () => {
    writeFileSync(
      credentials(),
      [
        "bindings:",
        "    seshi:",
        "        apiKey:",
        "            domains:",
        "                - localhost:17431",
        "                - seshi.example.com:443",
        "",
      ].join("\n"),
    );
    record("run_id=0a0b0c0d\nport=17431\nproject=seshi-demo-0a0b0c0d\nbinding=localhost:17431\n");
    const out = reset();
    expect(out.status, out.stdout + out.stderr).toBe(0);
    const left = read(credentials());
    expect(left).not.toContain("localhost:17431");
    expect(left).toContain("- seshi.example.com:443");
    expect(existsSync(join(state, "run.env"))).toBe(false);
    expect(calls(dir)).not.toContain("docker compose");
  });

  it("leaves a sandbox whose id is not the one it recorded", () => {
    record(
      "run_id=0a0b0c0d\nport=17431\nproject=seshi-demo-0a0b0c0d\nsandbox=seshi-claude-demo-0a0b0c0d\nsandbox_id=mine\n",
    );
    const out = reset({ SBX_LS: '[{"name":"seshi-claude-demo-0a0b0c0d","id":"theirs"}]' });
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("is not the one this run made");
    expect(calls(dir)).not.toContain("sbx rm");
    expect(calls(dir)).not.toContain("sbx exec");
    expect(existsSync(join(state, "run.env"))).toBe(true);
  });

  it("leaves a Compose project started from somewhere else", () => {
    record("run_id=0a0b0c0d\nport=17431\nproject=seshi-demo-0a0b0c0d\n");
    const out = reset({ DOCKER_PS: "c0ffee", DOCKER_WD: "/somewhere/else" });
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("left the project alone");
    expect(calls(dir)).not.toContain("down");
  });

  it("refuses a record it did not write", () => {
    record("run_id=0a0b0c0d\nport=17431\nproject=seshi-demo\n");
    const out = reset({ DOCKER_PS: "c0ffee" });
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("which demo.sh did not write");
    expect(calls(dir)).not.toContain("down");
  });
});
