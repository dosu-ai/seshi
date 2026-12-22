/** Static checks of deploy/sandbox/ plus stand-in runs of the helper and `demo.sh`;
 * scripts/sandbox-kit-smoke.sh builds the kit and runs it for real. */

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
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
    // The Dockerfile pins this release's archive digests, so no other version is offered.
    const pattern = new RegExp(descriptor.args.version?.pattern ?? "");
    expect(pattern.test(model.version)).toBe(true);
    for (const other of ["0.0.0", `${model.version}0`, `9${model.version}`, "1.2.3"]) {
      expect(pattern.test(other), other).toBe(false);
    }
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
    // Every transcript the agents wrote, however old: not only the last 30 days.
    expect(helper).toContain('upload --since "$FLUSH_SINCE" --json');
    expect(helper).toMatch(/^FLUSH_SINCE=\$\{FLUSH_SINCE:-36500d\}$/m);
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
const whoamiOn = (where: string, identity: Record<string, unknown>) =>
  JSON.stringify(
    {
      mode: "server",
      where,
      identity: { storage: { url: "file:///data" }, ...identity },
      login: { mode: "token", stored_in: "file" },
    },
    null,
    2,
  );
const whoami = (identity: Record<string, unknown>) => whoamiOn("http://seshi:7200", identity);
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
  const SERVER = "http://seshi:7200";
  const OTHER = "http://other:7300";
  // The stand-in keeps one credential per server, as seshi does: `login --server S` stores
  // WHOAMI for S (or exits LOGIN_RC) and makes S the default in config.toml, `whoami [--server
  // S]` prints what is stored for S, and `logout [--server S]` removes S's (unless LOGOUT_FAIL).
  // Without --server, S is SESHI_SERVER, else config.toml's `server`, as in seshi, and without
  // its trailing slashes. WHOAMI_FILE, when set, is read in place of WHOAMI. `upload` and
  // `daemon` write the server they would send to in `targets`. Each run starts by writing
  // logins.json, seshi's list of its sign-ins, from the servers in `known` that have a credential
  // (credFile adds its server there).
  const credFile = (server: string) => {
    const known = join(dir, "known");
    if (!(existsSync(known) && read(known).split("\n").includes(server))) {
      writeFileSync(known, `${server}\n`, { flag: "a" });
    }
    return join(dir, `cred-${server.replace(/[^A-Za-z0-9]/g, "_")}`);
  };
  const loginsFile = () => join(dir, "home", ".config", "seshi", "logins.json");
  const profileFile = () => join(dir, "home", ".local", "state", "seshi", "sandbox-profile");
  const moved = () => /^moved=(.*)$/m.exec(read(profileFile()))?.[1] ?? "";
  const configFile = () => join(dir, "home", ".config", "seshi", "config.toml");
  const defaultServer = () =>
    existsSync(configFile()) ? /^server = "(.*)"$/m.exec(read(configFile()))?.[1] : undefined;
  // `seshi login --server <server>` typed by hand: its credential, and the default moved to it.
  const signInByHand = (server: string, who: string) => {
    writeFileSync(credFile(server), who);
    mkdirSync(join(dir, "home", ".config", "seshi"), { recursive: true });
    const rest = existsSync(configFile())
      ? read(configFile()).replace(/^server = .*\n/m, "")
      : "keychain = false\n";
    writeFileSync(configFile(), `server = "${server}"\n${rest}`);
  };
  const targets = () => (existsSync(join(dir, "targets")) ? read(join(dir, "targets")) : "");
  function runHelper(args: string[], env: Record<string, string>, input = "") {
    const bin = stubs(dir, {
      seshi: `
cfg_dir="\${XDG_CONFIG_HOME:-$HOME/.config}/seshi"
config="$cfg_dir/config.toml"
default=$(sed -n 's/^server = "\\(.*\\)"$/\\1/p' "$config" 2>/dev/null | head -n 1)
server=\${SESHI_SERVER:-$default}
prev=""
for a in "$@"; do
  [ "$prev" = --server ] && server=$a
  prev=$a
done
while [ "\${server%/}" != "$server" ]; do server=\${server%/}; done
cred_root="${dir}"
[ "$cfg_dir" = "$HOME/.config/seshi" ] || cred_root="$cfg_dir"
cred_of() { printf '%s/cred-%s' "$cred_root" "$(printf '%s' "$1" | tr -c 'A-Za-z0-9' '_')"; }
cred=$(cred_of "$server")
logins() {
  entries=""
  [ -f "$cred_root/known" ] && for s in $(awk '!seen[$0]++' "$cred_root/known"); do
    [ -f "$(cred_of "$s")" ] && entries="$entries\${entries:+, }\\"$s\\": {\\"server\\": \\"$s\\", \\"mode\\": \\"token\\"}"
  done
  mkdir -p "$cfg_dir"
  printf '{"schema": "seshi/logins/1", "logins": {%s}}\n' "$entries" >"$cfg_dir/logins.json"
}
[ -n "\${KEEP_LOGINS:-}" ] || logins
case "$1" in
  login) cat >/dev/null; [ "\${LOGIN_RC:-0}" = 0 ] || { echo "refused" >&2; exit "$LOGIN_RC"; }
    mkdir -p "$cred_root"
    echo "$server" >>"$cred_root/known"
    if [ -n "\${WHOAMI_FILE:-}" ]; then cp "$WHOAMI_FILE" "$cred"; else printf '%s' "$WHOAMI" >"$cred"; fi
    if [ "\${SESHI_SERVER:-$default}" != "$server" ]; then
      mkdir -p "$(dirname "$config")"; touch "$config"
      { echo "server = \\"$server\\""; grep -v '^server = ' "$config"; } >"$config.new"; mv "$config.new" "$config"
    fi
    logins ;;
  whoami)
    [ -z "\${WHOAMI_WARN:-}" ] || printf '%s\n' "$WHOAMI_WARN" >&2
    if [ -n "\${SESHI_TOKEN:-}" ] && [ "\${SESHI_SERVER:-}" = "$server" ]; then
      printf '%s' "\${LOOPBACK_WHOAMI:-$WHOAMI}"
      exit 0
    fi
    [ -n "$server" ] && [ -f "$cred" ] || {
      printf '{"error":{"code":"not_signed_in","message":"not signed in to %s"}}\\n' "$server" >&2; exit 5; }
    cat "$cred" ;;
  logout) [ -z "\${LOGOUT_FAIL:-}" ] || exit 1; rm -f "$cred"; logins ;;
  capture) printf '{"here": {"capture": true, "reason": "on"}, "agents": []}\\n' ;;
  upload) echo "upload $server" >>"${dir}/targets"
    printf 'upload server=%s token=%s user=%s claude=%s codex=%s\n' "$server" "\${SESHI_TOKEN:-}" "\${SESHI_USER:-}" "\${CLAUDE_CONFIG_DIR:-}" "\${CODEX_HOME:-}" >>"${dir}/drain-env"
    n=$(($(cat "${dir}/uploads" 2>/dev/null || echo 0) + 1)); echo "$n" >"${dir}/uploads"
    if [ "$n" = 1 ]; then printf '%s\\n' "\${UPLOAD_1:-}"; else printf '%s\\n' "\${UPLOAD_2:-}"; exit "\${UPLOAD_2_RC:-0}"; fi ;;
  daemon) echo "daemon $server" >>"${dir}/targets"
    printf 'daemon server=%s token=%s user=%s claude=%s codex=%s\n' "$server" "\${SESHI_TOKEN:-}" "\${SESHI_USER:-}" "\${CLAUDE_CONFIG_DIR:-}" "\${CODEX_HOME:-}" >>"${dir}/drain-env"
    printf '{"started": true, "queued": 0, "failed": 0}\\n' ;;
esac
exit 0`,
      // flush and the uploader check read owners with GNU stat; the files here are this user's,
      // but a stand-in /proc/<pid> with a .uid file is that uid's.
      stat: `[ -e "$3" ] || exit 1; if [ -f "$3/.uid" ]; then cat "$3/.uid"; else id -u; fi`,
    });
    const script = join(dir, "seshi-sandbox");
    writeFileSync(
      script,
      helper.replace(
        "SESHI=/usr/local/bin/seshi",
        `SESHI='${join(bin, "seshi").replaceAll("'", "'\\''")}'`,
      ),
    );
    const home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    return spawnSync("sh", [script, ...args], {
      input,
      encoding: "utf8",
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        HOME: home,
        LOGIN_TRIES: "1",
        PROC_ROOT: join(dir, "proc"),
        ...env,
      },
    });
  }
  // What the helper records once it has signed in to `server`: its profile, and the server as
  // seshi's default in config.toml.
  const profile = (server: string) => {
    const state = join(dir, "home", ".local", "state", "seshi");
    mkdirSync(state, { recursive: true });
    writeFileSync(
      join(state, "sandbox-profile"),
      `home=${join(dir, "home")}\nstate_dir=${state}\nconfig_dir=${join(dir, "home", ".config", "seshi")}\nserver=${server}\nowner=dev@example.com\n`,
    );
    mkdirSync(join(dir, "home", ".config", "seshi"), { recursive: true });
    writeFileSync(configFile(), `keychain = false\nserver = "${server}"\n`);
  };
  const login = (who: string, env: Record<string, string> = {}) =>
    runHelper(["login", `--server=${SERVER}`], { WHOAMI: who, ...env }, "tok");
  // A space in the folder's name, as a TMPDIR may have: the helper's paths must stay quoted.
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "seshi sandbox-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it.each([
    ["a folder with a space in its name", "seshi sandbox-"],
    ["a plain folder", "seshi-sandbox-"],
  ])("keeps a device token typed in, run from %s", (_name, prefix) => {
    rmSync(dir, { recursive: true, force: true });
    dir = mkdtempSync(join(tmpdir(), prefix));
    const out = login(DEVICE);
    expect(out.status, out.stdout + out.stderr).toBe(0);
    expect(out.stdout).toContain("signed in to http://seshi:7200 as dev@example.com");
    expect(existsSync(credFile(SERVER))).toBe(true);
    const status = runHelper(["status"], {});
    expect(status.status, status.stdout).toBe(0);
    expect(status.stdout).toContain("sign-in ok: dev@example.com on http://seshi:7200");
  });

  it("refuses an admin token on stdin without touching existing credentials or config", () => {
    const out = login(ADMIN);
    expect(out.status).toBe(1);
    expect(out.stdout).toContain("the credential is admin, not a device token");
    expect(out.stdout).toContain("did not store the refused credential");
    expect(existsSync(credFile(SERVER))).toBe(false);
  });

  it("ignores stderr warnings from seshi whoami without dropping a valid device token", () => {
    profile(SERVER);
    writeFileSync(credFile(SERVER), DEVICE);
    const warn = { WHOAMI_WARN: "seshi: warning: managed config overrides keychain" };
    const status = runHelper(["status"], warn);
    expect(status.status, status.stdout + status.stderr).toBe(0);
    expect(status.stdout).toContain("sign-in ok: dev@example.com on http://seshi:7200");
    const started = runHelper(["start", `--server=${SERVER}`, "--host=seshi:7200"], warn);
    expect(started.status, started.stdout).toBe(0);
    expect(started.stdout).toContain("signed in to http://seshi:7200 as dev@example.com");
    expect(existsSync(credFile(SERVER))).toBe(true);
    expect(calls(dir)).not.toContain("seshi logout");
  });

  it("refuses a device token that carries more than upload and read scopes", () => {
    const wide = whoami({
      owner: "d@example.com",
      kind: "device",
      role: "member",
      scopes: ["sessions:delete"],
    });
    const out = login(wide);
    expect(out.status).toBe(1);
    expect(out.stdout).toContain("the device token has the sessions:delete scope");
    expect(existsSync(credFile(SERVER))).toBe(false);
  });

  it("refuses an admin token from SESHI_TOKEN at start, without failing the boot", () => {
    const out = runHelper(["start", `--server=${SERVER}`, "--host=seshi:7200"], {
      WHOAMI: ADMIN,
      SESHI_TOKEN: "tok",
    });
    expect(out.status).toBe(0);
    expect(out.stdout).toContain("the credential is admin, not a device token");
    expect(existsSync(credFile(SERVER))).toBe(false);
  });

  it("signs out of an admin token signed in by hand when the sandbox boots", () => {
    writeFileSync(credFile(SERVER), ADMIN);
    const out = runHelper(["start", `--server=${SERVER}`, "--host=seshi:7200"], {});
    expect(out.stdout).toContain("the credential is admin, not a device token");
    expect(existsSync(credFile(SERVER))).toBe(false);
  });

  it("status fails for an ownerless 200 and for an admin token signed in by hand", () => {
    profile(SERVER);
    writeFileSync(credFile(SERVER), OWNERLESS);
    let out = runHelper(["status"], {});
    expect(out.status).toBe(1);
    expect(out.stdout).toContain("names no owner");
    expect(out.stdout).not.toContain("sign-in ok");
    expect(out.stdout).not.toContain("undefined");
    writeFileSync(credFile(SERVER), ADMIN);
    out = runHelper(["status"], {});
    expect(out.status).toBe(1);
    expect(out.stdout).toContain("sign-in REFUSED");
    expect(out.stdout).not.toContain("sign-in ok");
  });

  it("status fails before the helper has signed in anywhere", () => {
    writeFileSync(credFile(SERVER), DEVICE);
    const out = runHelper(["status"], { SESHI_SERVER: SERVER });
    expect(out.status).toBe(1);
    expect(out.stdout).toContain("has not signed in to a server here yet");
    expect(calls(dir)).not.toContain("seshi whoami");
  });

  it("explains a refusal by where the token came from", () => {
    const typed = login("", { LOGIN_RC: "5" });
    expect(typed.status).toBe(1);
    expect(typed.stdout).toContain("refused the device token on stdin");
    expect(typed.stdout).not.toContain("placeholder");
    const proxied = runHelper(["start", `--server=${SERVER}`, "--host=seshi:7200"], {
      LOGIN_RC: "5",
      SESHI_TOKEN: "proxy-managed",
    });
    expect(proxied.stdout).toContain("refused the token in SESHI_TOKEN");
    expect(proxied.stdout).toContain("placeholder");
  });

  describe("flush", () => {
    const uploaded = (result: string, reason?: string) =>
      JSON.stringify(
        {
          sessions: [
            {
              path: "/home/agent/s.jsonl",
              key: "claude-code/s1",
              result,
              ...(reason !== undefined ? { reason } : {}),
            },
          ],
        },
        null,
        2,
      );
    const flush = (first: string, second: string) => {
      profile(SERVER);
      writeFileSync(credFile(SERVER), DEVICE);
      return runHelper(["flush"], { UPLOAD_1: first, UPLOAD_2: second });
    };

    it("lets a session the uploader's pass sent stop blocking removal", () => {
      const out = flush(uploaded("waiting"), uploaded("uploaded"));
      expect(out.status, out.stdout + out.stderr).toBe(0);
      expect(out.stdout).toContain(`every session the agents here wrote is on ${SERVER}`);
      expect(calls(dir).match(/seshi upload --since 36500d --json/g)).toHaveLength(2);
    });

    it.each(["waiting", "retrying", "resending", "too short yet", "future unknown status"])(
      "still blocks removal for a session %s after the pass",
      (result) => {
        const out = flush(uploaded(result), uploaded(result));
        expect(out.status).toBe(1);
        expect(out.stdout).toContain("sessions held locally and not on the server");
        expect(out.stdout).toContain(`claude-code/s1  (${result})`);
      },
    );

    it("blocks removal on unreadable skipped transcripts, but allows intentional capture-rule skips", () => {
      const unreadable = flush(
        uploaded("skipped", "could not be read; try again"),
        uploaded("skipped", "could not be read; try again"),
      );
      expect(unreadable.status).toBe(1);
      expect(unreadable.stdout).toContain("skipped: could not be read; try again");

      const excluded = flush(
        uploaded("skipped", "the repo turns capture off (.seshi/config.toml)"),
        uploaded("skipped", "the repo turns capture off (.seshi/config.toml)"),
      );
      expect(excluded.status, excluded.stdout + excluded.stderr).toBe(0);

      const subagentExcluded = flush(
        uploaded(
          "skipped",
          "a subagent's session is its parent's tool call, and the org redacts tool calls in acme/app (workspace)",
        ),
        uploaded(
          "skipped",
          "a subagent's session is its parent's tool call, and the org redacts tool calls in acme/app (workspace)",
        ),
      );
      expect(subagentExcluded.status, subagentExcluded.stdout + subagentExcluded.stderr).toBe(0);
    });

    it("blocks removal when the upload after the pass fails", () => {
      profile(SERVER);
      writeFileSync(credFile(SERVER), DEVICE);
      const out = runHelper(["flush"], {
        UPLOAD_1: uploaded("waiting"),
        UPLOAD_2: uploaded("uploaded"),
        UPLOAD_2_RC: "69",
      });
      expect(out.status).toBe(1);
      expect(out.stdout).toContain("upload failed after the uploader's pass (exit 69)");
    });
  });

  describe("pins every upload to the server it checked", () => {
    // The same server under another URL is another sign-in to seshi.
    const SAME_BY_IP = "http://10.0.0.5:7200";
    const otherDevice = whoamiOn(OTHER, {
      owner: "other@example.com",
      kind: "device",
      role: "member",
      scopes: ["sessions:write"],
    });
    const adminOn = (where: string) =>
      whoamiOn(where, {
        owner: "root@example.com",
        kind: "admin",
        role: "admin",
        scopes: ["tokens:admin"],
      });
    const uploaded = JSON.stringify(
      { sessions: [{ path: "/home/agent/s.jsonl", key: "claude-code/s1", result: "uploaded" }] },
      null,
      2,
    );

    it("makes the server it signed in to seshi's default, for the capture hooks", () => {
      const out = login(DEVICE);
      expect(out.status, out.stdout + out.stderr).toBe(0);
      expect(defaultServer()).toBe(SERVER);
      expect(targets()).toBe(`daemon ${SERVER}\n`);
      const status = runHelper(["status"], {});
      expect(status.status, status.stdout).toBe(0);
      expect(status.stdout).toContain("the server the capture hooks upload to");
      expect(calls(dir)).toContain("seshi whoami --json");
    });

    it.each([
      ["another server", OTHER],
      ["the same server under another URL", SAME_BY_IP],
    ])(
      "an admin signed in by hand to %s fails status and flush, and start drops it",
      (_name, by) => {
        expect(login(DEVICE).status).toBe(0);
        signInByHand(by, adminOn(by));
        let out = runHelper(["status"], {});
        expect(out.status, out.stdout).toBe(1);
        expect(out.stdout).toContain(
          `sign-in FAILED: dev@example.com on ${SERVER} has a device token`,
        );
        expect(out.stdout).toContain(`on ${by}, not ${SERVER}`);
        expect(out.stdout).not.toContain("sign-in ok");
        rmSync(join(dir, "targets"), { force: true });
        out = runHelper(["flush"], { UPLOAD_1: uploaded, UPLOAD_2: uploaded });
        expect(out.status, out.stdout).toBe(1);
        expect(out.stdout).toContain("refusing to flush");
        expect(out.stdout).toContain(`on ${by}, not ${SERVER}`);
        expect(out.stdout).not.toContain("every session the agents here wrote");
        expect(targets()).toBe("");
        // The next boot signs out of the admin token and makes its own server the default again.
        out = runHelper(["start", `--server=${SERVER}`, "--host=seshi:7200"], {});
        expect(out.status).toBe(0);
        expect(out.stdout).toContain(`refused to keep the sign-in to ${by} as root@example.com`);
        expect(out.stdout).toContain("signed out again and removed the stored credential");
        expect(out.stdout).not.toContain("Sessions from now on are uploaded to");
        expect(existsSync(credFile(by))).toBe(false);
        expect(defaultServer()).toBe(SERVER);
        expect(targets()).toBe(`daemon ${SERVER}\n`);
        out = runHelper(["status"], {});
        expect(out.status, out.stdout).toBe(0);
      },
    );

    it("flush sends to the server it checked, whatever SESHI_SERVER and config.toml name", () => {
      profile(SERVER);
      writeFileSync(credFile(SERVER), DEVICE);
      // A default that says it is the checked server: the helper still names the server itself.
      signInByHand(OTHER, DEVICE);
      // seshi itself would list a sign-in to OTHER, which fails flush; this checks only where
      // flush's own calls go.
      writeFileSync(join(dir, "known"), `${SERVER}\n`);
      const out = runHelper(["flush"], {
        SESHI_SERVER: OTHER,
        UPLOAD_1: uploaded,
        UPLOAD_2: uploaded,
      });
      expect(out.status, out.stdout + out.stderr).toBe(0);
      expect(out.stdout).toContain(`every session the agents here wrote is on ${SERVER}`);
      expect(targets()).toBe(`upload ${SERVER}\ndaemon ${SERVER}\nupload ${SERVER}\n`);
    });

    it("flush sends nothing while the hooks' default is another server", () => {
      profile(SERVER);
      writeFileSync(credFile(SERVER), DEVICE);
      signInByHand(OTHER, otherDevice);
      const out = runHelper(["flush"], { SESHI_SERVER: OTHER, UPLOAD_1: uploaded });
      expect(out.status).toBe(1);
      expect(out.stdout).toContain(`(SESHI_SERVER=${OTHER}) is other@example.com on ${OTHER}`);
      expect(targets()).toBe("");
    });

    it("status fails when SESHI_SERVER or config.toml names another server", () => {
      profile(SERVER);
      writeFileSync(credFile(SERVER), DEVICE);
      writeFileSync(credFile(OTHER), otherDevice);
      let out = runHelper(["status"], { SESHI_SERVER: OTHER });
      expect(out.status, out.stdout).toBe(1);
      expect(out.stdout).toContain(`(SESHI_SERVER=${OTHER}) is other@example.com on ${OTHER}`);
      // SESHI_SERVER may be the server, while config.toml, which a hook without it reads, is not.
      signInByHand(OTHER, otherDevice);
      out = runHelper(["status"], { SESHI_SERVER: SERVER });
      expect(out.status, out.stdout).toBe(1);
      expect(out.stdout).toContain("(server in ");
      expect(out.stdout).toContain(`on ${OTHER}, not ${SERVER}`);
      // A trailing slash is the same server.
      rmSync(credFile(OTHER));
      profile(`${SERVER}/`);
      out = runHelper(["status"], {});
      expect(out.status, out.stdout).toBe(0);
    });

    it("start drops an admin sign-in SESHI_SERVER names, and warns that the hooks use it", () => {
      writeFileSync(credFile(OTHER), adminOn(OTHER));
      writeFileSync(credFile(SERVER), DEVICE);
      const out = runHelper(["start", `--server=${SERVER}`, "--host=seshi:7200"], {
        SESHI_SERVER: OTHER,
      });
      expect(out.stdout).toContain("signed in to http://seshi:7200 as dev@example.com");
      expect(out.stdout).toContain(`refused to keep the sign-in to ${OTHER} as root@example.com`);
      expect(existsSync(credFile(OTHER))).toBe(false);
      expect(out.stdout).toContain("Unset SESHI_SERVER, or set it to http://seshi:7200");
      // Its own pass goes to its server all the same.
      expect(targets()).toBe(`daemon ${SERVER}\n`);
      expect(defaultServer()).toBe(SERVER);
      const status = runHelper(["status"], { SESHI_SERVER: OTHER });
      expect(status.status, status.stdout).toBe(1);
    });

    it("checks the server it signed in to, not the one SESHI_SERVER names", () => {
      writeFileSync(credFile(OTHER), otherDevice);
      const out = login(DEVICE, { SESHI_SERVER: OTHER });
      expect(out.status, out.stdout + out.stderr).toBe(0);
      expect(out.stdout).toContain("signed in to http://seshi:7200 as dev@example.com");
      expect(calls(dir)).toContain(`seshi whoami --server ${SERVER} --json`);
      // A sandbox keeps one sign-in: a hook run with SESHI_SERVER=OTHER would upload there.
      expect(calls(dir)).toContain(`seshi logout --server ${OTHER}`);
      expect(existsSync(credFile(OTHER))).toBe(false);
      expect(moved()).toBe(OTHER);
      expect(targets()).toBe(`daemon ${SERVER}\n`);
    });

    it("refuses an admin token for its server without altering existing sign-in or default", () => {
      signInByHand(OTHER, otherDevice);
      const out = login(ADMIN);
      expect(out.status).toBe(1);
      expect(out.stdout).toContain("the credential is admin, not a device token");
      expect(existsSync(credFile(SERVER))).toBe(false);
      expect(read(credFile(OTHER))).toBe(otherDevice);
      expect(calls(dir)).not.toContain(`logout --server ${OTHER}`);
      expect(defaultServer()).toBe(OTHER);
      expect(targets()).toBe("");
    });

    it("preserves an existing valid sign-in and config.toml (even keychain = true) on a refused login", () => {
      expect(login(DEVICE).status).toBe(0);
      writeFileSync(configFile(), `keychain = true\nserver = "${SERVER}"\n`);
      const out = login(ADMIN, {
        SESHI_SERVER: SERVER,
        SESHI_TOKEN: "ambient-device-tok",
        LOOPBACK_WHOAMI: DEVICE,
      });
      expect(out.status).toBe(1);
      expect(out.stdout).toContain("the credential is admin, not a device token");
      expect(out.stdout).toContain("did not store the refused credential");
      expect(read(credFile(SERVER))).toBe(DEVICE);
      expect(read(configFile())).toBe(`keychain = true\nserver = "${SERVER}"\n`);
      expect(runHelper(["status"], {}).status).toBe(0);
    });

    it("after refusing a token, clears a default it set and status fails", () => {
      expect(login(DEVICE).status).toBe(0);
      signInByHand(OTHER, otherDevice);
      rmSync(credFile(OTHER));
      const out = runHelper(["status"], {});
      expect(out.status, out.stdout).toBe(1);
      expect(out.stdout).toContain("is not signed in");
      rmSync(configFile());
      const refused = runHelper(["login", `--server=${OTHER}`], { WHOAMI: adminOn(OTHER) }, "tok");
      expect(refused.status).toBe(1);
      expect(defaultServer()).toBeUndefined();
    });

    it("says so when it cannot sign out a hand-signed-in admin token", () => {
      writeFileSync(credFile(SERVER), ADMIN);
      const out = runHelper(["start", `--server=${SERVER}`, "--host=seshi:7200"], {
        LOGOUT_FAIL: "1",
      });
      expect(out.stdout).toContain("could not sign out");
      expect(out.stdout).toContain("could NOT remove the stored credential");
      expect(out.stdout).not.toContain("removed the stored credential;");
      expect(out.stdout).not.toContain("signed out again");
      expect(existsSync(credFile(SERVER))).toBe(true);
    });
  });

  describe("repairs a sign-in the capture hooks used before it", () => {
    const otherDevice = whoamiOn(OTHER, {
      owner: "other@example.com",
      kind: "device",
      role: "member",
      scopes: ["sessions:write"],
    });
    const adminOn = (where: string) =>
      whoamiOn(where, {
        owner: "root@example.com",
        kind: "admin",
        role: "admin",
        scopes: ["tokens:admin"],
      });
    const uploaded = JSON.stringify(
      { sessions: [{ path: "/home/agent/s.jsonl", key: "claude-code/s1", result: "uploaded" }] },
      null,
      2,
    );
    const procs: ChildProcess[] = [];
    afterEach(() => {
      for (const child of procs.splice(0)) child.kill("SIGKILL");
    });
    // A live process with a stand-in /proc/<pid> (PROC_ROOT): its command line, the program its
    // exe link names, its environment, and, with `uid`, another owner. The hook's uploader
    // (`uploader`) removes its entry when it stops, as the kernel would.
    const fakeProc = (
      opts: { args?: string[]; exe?: string; home?: string; uid?: number; uploader?: boolean } = {},
    ) => {
      const root = join(dir, "proc");
      mkdirSync(root, { recursive: true });
      const child = opts.uploader
        ? spawn(
            "sh",
            ["-c", `trap 'rm -rf "$0/$$"; exit 0' TERM; while :; do sleep 0.2; done`, root],
            {
              stdio: "ignore",
            },
          )
        : spawn("sleep", ["60"], { stdio: "ignore" });
      procs.push(child);
      const entry = join(root, String(child.pid));
      mkdirSync(entry);
      const seshi = join(dir, "bin", "seshi");
      writeFileSync(
        join(entry, "cmdline"),
        `${[seshi, ...(opts.args ?? ["daemon"])].join("\0")}\0`,
      );
      symlinkSync(opts.exe ?? join(realpathSync(dir), "bin", "seshi"), join(entry, "exe"));
      writeFileSync(
        join(entry, "environ"),
        `PATH=/usr/bin\0HOME=${opts.home ?? join(dir, "home")}\0`,
      );
      if (opts.uid !== undefined) writeFileSync(join(entry, ".uid"), `${opts.uid}\n`);
      return entry;
    };

    it("login drops a stray at the old default before signing in, and stops only the hooks' uploader", () => {
      signInByHand(OTHER, adminOn(OTHER));
      const uploader = fakeProc({ uploader: true });
      const otherUid = typeof process.getuid === "function" && process.getuid() === 0 ? 65534 : 0;
      const others = [
        fakeProc({ args: ["daemon", "--keep-alive"] }),
        fakeProc({ exe: "/usr/bin/true" }),
        fakeProc({ home: join(dir, "other-home") }),
        fakeProc({ uid: otherUid }),
      ];
      const out = login(DEVICE);
      expect(out.status, out.stdout + out.stderr).toBe(0);
      expect(out.stdout).toContain(
        `refused to keep the sign-in to ${OTHER} as root@example.com at seshi's default server`,
      );
      expect(existsSync(credFile(OTHER))).toBe(false);
      expect(defaultServer()).toBe(SERVER);
      expect(out.stdout).toContain("stopped the uploader started before this sign-in");
      expect(out.stdout).not.toContain("still running");
      expect(existsSync(uploader)).toBe(false);
      for (const entry of others) expect(existsSync(entry), entry).toBe(true);
      expect(moved()).toBe(OTHER);
      // The uploader last sent there, and nothing new has gone to SERVER since: that is the move
      // flush reports, not a reason to refuse.
      writeFileSync(
        join(dir, "home", ".local", "state", "seshi", "state.json"),
        JSON.stringify({ uploader: { target: OTHER } }, null, 2),
      );
      // flush names the server the hooks used before, and fails until that is known.
      let flush = runHelper(["flush"], { UPLOAD_1: uploaded, UPLOAD_2: uploaded });
      expect(flush.status, flush.stdout).toBe(1);
      expect(flush.stdout).toContain(`  ${OTHER}\n`);
      expect(flush.stdout).toContain("seshi-sandbox flush --moved-ok");
      flush = runHelper(["flush", "--moved-ok"], { UPLOAD_1: uploaded, UPLOAD_2: uploaded });
      expect(flush.status, flush.stdout).toBe(0);
      expect(moved()).toBe("");
      expect(read(profileFile())).toContain(`moved_known=${OTHER}\n`);
      flush = runHelper(["flush"], { UPLOAD_1: uploaded, UPLOAD_2: uploaded });
      expect(flush.status, flush.stdout).toBe(0);
      // A target no repair named still stops it.
      writeFileSync(
        join(dir, "home", ".local", "state", "seshi", "state.json"),
        JSON.stringify({ uploader: { target: "http://third:7400" } }, null, 2),
      );
      flush = runHelper(["flush"], { UPLOAD_1: uploaded, UPLOAD_2: uploaded });
      expect(flush.status, flush.stdout).toBe(1);
      expect(flush.stdout).toContain("capture state targets http://third:7400");
    });

    it("start signs out of the device token at the old default and stops its uploader", () => {
      signInByHand(OTHER, otherDevice);
      const uploader = fakeProc({ uploader: true });
      const out = runHelper(["start", `--server=${SERVER}`, "--host=seshi:7200"], {
        WHOAMI: DEVICE,
        SESHI_TOKEN: "tok",
      });
      expect(out.stdout).toContain("signed in to http://seshi:7200 as dev@example.com");
      expect(out.stdout).toContain(`signed out of ${OTHER}`);
      expect(existsSync(credFile(OTHER))).toBe(false);
      expect(existsSync(uploader)).toBe(false);
      expect(defaultServer()).toBe(SERVER);
      expect(moved()).toBe(OTHER);
      const status = runHelper(["status"], {});
      expect(status.status, status.stdout).toBe(0);
      expect(status.stdout).toContain(`sessions may have gone to ${OTHER}`);
    });

    it("status and flush fail while seshi keeps a sign-in config.toml never names, and start drops it", () => {
      profile(SERVER);
      writeFileSync(credFile(SERVER), DEVICE);
      // `SESHI_SERVER=OTHER seshi login --token -`: a credential, and config.toml as it was.
      writeFileSync(credFile(OTHER), otherDevice);
      let out = runHelper(["status"], {});
      expect(out.status, out.stdout).toBe(1);
      expect(out.stdout).toContain(`seshi is also signed in to ${OTHER}`);
      out = runHelper(["flush"], { UPLOAD_1: uploaded, UPLOAD_2: uploaded });
      expect(out.status, out.stdout).toBe(1);
      expect(out.stdout).toContain(`refusing to flush: seshi is also signed in to ${OTHER}`);
      expect(targets()).toBe("");
      out = runHelper(["start", `--server=${SERVER}`, "--host=seshi:7200"], {});
      expect(out.stdout).toContain(`signed out of ${OTHER}`);
      expect(existsSync(credFile(OTHER))).toBe(false);
      expect(moved()).toBe(OTHER);
      out = runHelper(["status"], {});
      expect(out.status, out.stdout).toBe(0);
    });

    it("status fails when it cannot read logins.json", () => {
      profile(SERVER);
      writeFileSync(credFile(SERVER), DEVICE);
      writeFileSync(loginsFile(), `{"logins": {"${SERVER}": {}, "${SERVER}": {}}}\n`);
      const out = runHelper(["status"], { KEEP_LOGINS: "1" });
      expect(out.status, out.stdout).toBe(1);
      expect(out.stdout).toContain("logins.json cannot be read");
    });

    it("refuses to overwrite a recorded owner on start, status, or login unless --replace-owner is given", () => {
      const ownerB = whoami({
        owner: "other@example.com",
        kind: "device",
        role: "member",
        scopes: ["sessions:write"],
      });
      profile(SERVER);
      signInByHand(SERVER, ownerB);
      const uploader = fakeProc({ uploader: true });

      let out = runHelper(["status"], {});
      expect(out.status, out.stdout).toBe(1);
      expect(out.stdout).toContain("sandbox profile is for owner dev@example.com");
      expect(out.stdout).toContain("signed in to http://seshi:7200 as other@example.com");

      out = runHelper(["start", `--server=${SERVER}`, "--host=seshi:7200"], {});
      expect(out.status, out.stdout).toBe(0);
      expect(out.stdout).toContain(
        "refused to keep the sign-in to http://seshi:7200 as other@example.com",
      );
      expect(out.stdout).toContain("sandbox profile is for owner dev@example.com");
      expect(existsSync(credFile(SERVER))).toBe(false);
      expect(existsSync(uploader)).toBe(false);
      expect(read(profileFile())).toContain("owner=dev@example.com\n");
      expect(targets()).toBe("");

      out = login(ownerB);
      expect(out.status, out.stdout).toBe(1);
      expect(out.stdout).toContain(
        "refused to switch sandbox owner from dev@example.com to other@example.com",
      );
      expect(existsSync(credFile(SERVER))).toBe(false);
      expect(read(profileFile())).toContain("owner=dev@example.com\n");
      expect(targets()).toBe("");

      out = runHelper(
        ["login", `--server=${SERVER}`, "--replace-owner"],
        { WHOAMI: ownerB },
        "tok\n",
      );
      expect(out.status, out.stdout + out.stderr).toBe(0);
      expect(out.stdout).toContain(
        "replacing recorded sandbox owner dev@example.com with other@example.com",
      );
      expect(read(profileFile())).toContain("owner=other@example.com\n");
      expect(targets()).toBe(`daemon ${SERVER}\n`);
    });
  });

  describe("config.toml", () => {
    it.each([
      ["a double-quoted", '"server"'],
      ["a single-quoted", "'server'"],
    ])("pins the default over %s server key, leaving one, and every other byte", (_name, key) => {
      writeFileSync(credFile(SERVER), DEVICE);
      mkdirSync(join(dir, "home", ".config", "seshi"), { recursive: true });
      // No newline at the end, a comment, a table, and keychain on.
      writeFileSync(
        configFile(),
        `# mine\n${key} = "${OTHER}" # was\nkeychain = true\n\n[capture]\nx = "\\t"`,
      );
      const out = runHelper(["start", `--server=${SERVER}`, "--host=seshi:7200"], {});
      expect(out.stdout).toContain("signed in to http://seshi:7200 as dev@example.com");
      const text = read(configFile());
      expect(text).toBe(`# mine\nserver = "${SERVER}"\nkeychain = false\n\n[capture]\nx = "\\t"`);
      expect(Bun.TOML.parse(text)).toEqual({
        server: SERVER,
        keychain: false,
        capture: { x: "\t" },
      });
    });

    it.each([
      ["multiline basic", `server = """\n${OTHER}\n"""`],
      ["multiline literal", `server = '''\n${OTHER}\n'''`],
    ])(
      "replaces a complete %s TOML server string on pin and restores it on rollback",
      (_name, entry) => {
        mkdirSync(join(dir, "home", ".config", "seshi"), { recursive: true });
        const before = `# mine\n${entry}\nkeychain = false\n`;
        writeFileSync(configFile(), before);
        const refused = login(ADMIN);
        expect(refused.status).toBe(1);
        expect(read(configFile())).toBe(before);

        writeFileSync(credFile(SERVER), DEVICE);
        const started = runHelper(["start", `--server=${SERVER}`, "--host=seshi:7200"], {});
        expect(started.status, started.stdout + started.stderr).toBe(0);
        const text = read(configFile());
        expect(text).toBe(`# mine\nserver = "${SERVER}"\nkeychain = false\n`);
        expect(Bun.TOML.parse(text)).toEqual({ server: SERVER, keychain: false });
      },
    );

    it("leaves config.toml untouched on unterminated multiline TOML syntax", () => {
      mkdirSync(join(dir, "home", ".config", "seshi"), { recursive: true });
      const broken = `server = """\n${OTHER}\n`;
      writeFileSync(configFile(), broken);
      const out = runHelper(["setup"], {});
      expect(out.status).toBe(0);
      expect(read(configFile())).toBe(broken);
    });

    it("refuses escaped TOML key spellings instead of appending a duplicate key", () => {
      mkdirSync(join(dir, "home", ".config", "seshi"), { recursive: true });
      const escapedKeychain = '"keych\\u0061in" = true\n';
      writeFileSync(configFile(), escapedKeychain);
      const out = runHelper(["setup"], {});
      expect(out.status).toBe(0);
      expect(read(configFile())).toBe(escapedKeychain);

      const escapedServer = `"serv\\u0065r" = "${OTHER}"\nkeychain = false\n`;
      writeFileSync(configFile(), escapedServer);
      writeFileSync(credFile(SERVER), DEVICE);
      runHelper(["start", `--server=${SERVER}`, "--host=seshi:7200"], {});
      expect(read(configFile())).toBe(escapedServer);
    });

    it.skipIf(typeof process.getuid === "function" && process.getuid() === 0)(
      "does not overwrite an unreadable config.toml",
      () => {
        mkdirSync(join(dir, "home", ".config", "seshi"), { recursive: true });
        const original = `server = "${OTHER}"\nkeychain = true\n`;
        writeFileSync(configFile(), original);
        chmodSync(configFile(), 0o000);
        try {
          const out = runHelper(["setup"], {});
          expect(out.status).toBe(0);
          expect(out.stdout).toContain("cannot read");
          chmodSync(configFile(), 0o600);
          expect(read(configFile())).toBe(original);
        } finally {
          chmodSync(configFile(), 0o600);
        }
      },
    );

    it("writes through a config.toml that is a symlink", () => {
      writeFileSync(credFile(SERVER), DEVICE);
      const real = join(dir, "dotfiles", "seshi.toml");
      mkdirSync(join(dir, "dotfiles"), { recursive: true });
      writeFileSync(real, `server = "${OTHER}"\n`);
      mkdirSync(join(dir, "home", ".config", "seshi"), { recursive: true });
      symlinkSync(real, configFile());
      runHelper(["start", `--server=${SERVER}`, "--host=seshi:7200"], {});
      expect(lstatSync(configFile()).isSymbolicLink()).toBe(true);
      expect(read(real)).toBe(`server = "${SERVER}"\nkeychain = false\n`);
    });

    it("puts a refused sign-in's default back byte for byte, escapes and all", () => {
      mkdirSync(join(dir, "home", ".config", "seshi"), { recursive: true });
      const before = "server = 'http://old:7300/a\\tb'\nkeychain = false\n";
      writeFileSync(configFile(), before);
      const out = login(ADMIN);
      expect(out.status).toBe(1);
      expect(read(configFile())).toBe(before);
    });
  });

  describe("reads whoami by the place of each field", () => {
    // Each is what a server could put in its answer to /v1/me, which seshi prints as it got it.
    const crafted: [string, string, string][] = [
      [
        "a device kind outside identity",
        JSON.stringify({
          where: SERVER,
          kind: "device",
          role: "member",
          scopes: [],
          identity: { owner: "a@example.com", kind: "admin", role: "admin", scopes: [] },
        }),
        "the credential is admin, not a device token",
      ],
      [
        "fields only outside identity",
        JSON.stringify({
          where: SERVER,
          kind: "device",
          role: "member",
          scopes: ["search"],
          identity: { owner: "a@example.com" },
        }),
        "the credential is of no kind the server names",
      ],
      [
        "a nested decoy inside identity",
        JSON.stringify({
          where: SERVER,
          identity: {
            owner: "a@example.com",
            decoy: { kind: "device", role: "member", scopes: ["search"] },
            kind: "admin",
            role: "admin",
            scopes: ["tokens:admin"],
          },
        }),
        "the credential is admin, not a device token",
      ],
      [
        "missing scopes",
        whoami({ owner: "a@example.com", kind: "device", role: "member" }),
        "the server lists no scopes for the device token",
      ],
      [
        "scopes that are not a list",
        whoami({ owner: "a@example.com", kind: "device", role: "member", scopes: "tokens:admin" }),
        "could not be read (identity.scopes is not a list)",
      ],
      [
        "a scope that is not a string",
        whoami({ owner: "a@example.com", kind: "device", role: "member", scopes: [["x"]] }),
        "identity.scopes holds something other than a string",
      ],
      [
        "a missing role",
        whoami({ owner: "a@example.com", kind: "device", scopes: [] }),
        "the server names no role for the device token",
      ],
      [
        "a kind there twice",
        `{"where": "${SERVER}", "identity": {"owner": "a@example.com", "kind": "admin", "kind": "device", "role": "member", "scopes": []}}`,
        "identity.kind is there twice",
      ],
      [
        "an escaped kind",
        `{"where": "${SERVER}", "identity": {"owner": "a@example.com", "kind": "dev\\u0069ce", "role": "member", "scopes": []}}`,
        "identity.kind holds an escape",
      ],
      [
        "a scope smuggling a line",
        `{"where": "${SERVER}", "identity": {"owner": "a@example.com", "kind": "device", "role": "member", "scopes": ["search\\nscope=x"]}}`,
        "a scope holds an escape",
      ],
      [
        "an identity that is a list",
        `{"where": "${SERVER}", "identity": [{"owner": "a@example.com", "kind": "device"}]}`,
        "identity is not an object",
      ],
      [
        "JSON cut short",
        `{"where": "${SERVER}", "identity": {"owner": "a@example.com", "kind": "device", "role": "member", "scopes": []`,
        "the JSON ends early",
      ],
      [
        "a second JSON value",
        `${DEVICE}\n{"identity": {"kind": "admin"}}`,
        "more than one JSON value",
      ],
      // Top-level keys that only look like paths into identity.
      [
        "every field as a dotted top-level key",
        JSON.stringify({
          where: SERVER,
          "identity.owner": "a@example.com",
          "identity.kind": "device",
          "identity.role": "member",
          "identity.scopes": ["sessions:write"],
        }),
        "names no owner",
      ],
      [
        "dotted top-level keys with admin scopes",
        JSON.stringify({
          where: SERVER,
          "identity.owner": "a@example.com",
          "identity.kind": "device",
          "identity.role": "member",
          "identity.scopes": ["admin", "tokens:write"],
        }),
        "names no owner",
      ],
      [
        "dotted top-level keys beside an empty identity",
        JSON.stringify({
          where: SERVER,
          "identity.owner": "a@example.com",
          "identity.kind": "device",
          "identity.role": "member",
          "identity.scopes": ["admin", "tokens:write"],
          identity: {},
        }),
        "names no owner",
      ],
      [
        "dotted role and scopes beside an identity with only owner and kind",
        JSON.stringify({
          where: SERVER,
          identity: { owner: "a@example.com", kind: "device" },
          "identity.role": "member",
          "identity.scopes": ["sessions:write"],
        }),
        "the server names no role for the device token",
      ],
    ];
    it.each(crafted)("refuses %s without storing the credential", (_name, answer, why) => {
      const out = login(answer);
      expect(out.status, out.stdout).toBe(1);
      expect(out.stdout).toContain(why);
      expect(out.stdout).toContain("did not store the refused credential");
      expect(existsSync(credFile(SERVER))).toBe(false);
      writeFileSync(credFile(SERVER), answer);
      profile(SERVER);
      const status = runHelper(["status"], {});
      expect(status.status).toBe(1);
      expect(status.stdout).not.toContain("sign-in ok");
    });

    it("keeps a device token whatever the layout and key order", () => {
      const compact = `{"login":{"mode":"token","kind":"admin"},"identity":{"scopes":["search","sessions:read"],"role":"member","kind":"device","owner":"c@example.com","expires_at":null,"n":-1.5e3,"ok":true},"where":"${SERVER}"}`;
      const out = login(compact);
      expect(out.status, out.stdout).toBe(0);
      expect(out.stdout).toContain("signed in to http://seshi:7200 as c@example.com");
    });

    it("refuses an answer over 64 KiB unread, and quickly", () => {
      const padding = "x".repeat(1024 * 1024);
      const huge = whoami({
        owner: "a@example.com",
        kind: "device",
        role: "member",
        scopes: ["sessions:write"],
        padding,
      });
      const file = join(dir, "huge.json");
      writeFileSync(file, huge);
      const started = Date.now();
      const out = login("", { WHOAMI_FILE: file });
      expect(Date.now() - started).toBeLessThan(5000);
      expect(out.status, out.stdout).toBe(1);
      expect(out.stdout).toContain("more than the 65536 it reads");
      expect(out.stdout).toContain("did not store the refused credential");
      expect(out.stdout).not.toContain(padding.slice(0, 100));
      expect(existsSync(credFile(SERVER))).toBe(false);
      writeFileSync(credFile(SERVER), huge);
      profile(SERVER);
      const status = runHelper(["status"], {});
      expect(status.status).toBe(1);
      expect(status.stdout).toContain("more than the 65536 it reads");
    });
  });

  it("clears ambient SESHI_TOKEN and SESHI_USER during flush whoami and drain on loopback servers", () => {
    const loopback = "http://127.0.0.1:7200";
    const ownerA = whoamiOn(loopback, {
      owner: "dev@example.com",
      kind: "device",
      role: "member",
      scopes: ["sessions:write"],
    });
    const ownerB = whoamiOn(loopback, {
      owner: "other@example.com",
      kind: "device",
      role: "member",
      scopes: ["sessions:write"],
    });
    writeFileSync(credFile(loopback), ownerA);
    profile(loopback);
    const out = runHelper(["flush"], {
      SESHI_TOKEN: "ambient-owner-b-token",
      SESHI_USER: "other@example.com",
      LOOPBACK_WHOAMI: ownerB,
    });
    expect(out.status, out.stdout + out.stderr).toBe(0);
    const drainEnv = read(join(dir, "drain-env")).trim().split("\n");
    expect(drainEnv).toHaveLength(3);
    for (const line of drainEnv) {
      expect(line).toContain(`server=${loopback} token= user=`);
      expect(line).not.toContain("ambient-owner-b-token");
      expect(line).not.toContain("other@example.com");
    }
  });

  it("records custom agent roots from setup and uses them during flush, refusing mismatched roots", () => {
    const customClaude = join(dir, "custom-claude");
    const customCodex = join(dir, "custom-codex");
    mkdirSync(customClaude, { recursive: true });
    mkdirSync(customCodex, { recursive: true });

    const setupOut = runHelper(["setup"], {
      CLAUDE_CONFIG_DIR: customClaude,
      CODEX_HOME: customCodex,
    });
    expect(setupOut.status, setupOut.stdout + setupOut.stderr).toBe(0);

    const loginOut = runHelper(["login", `--server=${SERVER}`], { WHOAMI: DEVICE }, "tok");
    expect(loginOut.status, loginOut.stdout + loginOut.stderr).toBe(0);

    const prof = read(join(dir, "home", ".local", "state", "seshi", "sandbox-profile"));
    expect(prof).toContain(`claude_dir=${customClaude}`);
    expect(prof).toContain(`codex_dir=${customCodex}`);

    const flushOut = runHelper(["flush"], {});
    expect(flushOut.status, flushOut.stdout + flushOut.stderr).toBe(0);
    const drainLines = read(join(dir, "drain-env"))
      .trim()
      .split("\n")
      .filter((l) => l.startsWith("upload "));
    expect(drainLines.length).toBeGreaterThanOrEqual(2);
    for (const line of drainLines) {
      expect(line).toContain(`claude=${customClaude} codex=${customCodex}`);
    }

    const wrongRoot = runHelper(["flush"], { CLAUDE_CONFIG_DIR: join(dir, "other-claude") });
    expect(wrongRoot.status).toBe(1);
    expect(wrongRoot.stdout).toContain("does not match recorded profile root");
  });

  it("serializes owner checks with the per-profile lock during login", () => {
    const state = join(dir, "home", ".local", "state", "seshi");
    const lock = join(state, "sandbox-profile.lock");
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "pid"), `${process.pid}\n`);

    const blocked = login(DEVICE, { PROFILE_LOCK_WAIT: "1" });
    expect(blocked.status).toBe(1);
    expect(blocked.stdout).toContain("could not acquire profile lock");
    expect(existsSync(credFile(SERVER))).toBe(false);

    writeFileSync(join(lock, "pid"), "999999\n");
    const recovered = login(DEVICE, { PROFILE_LOCK_WAIT: "1" });
    expect(recovered.status, recovered.stdout + recovered.stderr).toBe(0);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(credFile(SERVER))).toBe(true);
  });

  it.skipIf(typeof process.getuid === "function" && process.getuid() === 0)(
    "returns nonzero when flush --moved-ok drains but cannot save the acknowledgment",
    () => {
      writeFileSync(credFile(SERVER), DEVICE);
      profile(SERVER);
      const state = join(dir, "home", ".local", "state", "seshi");
      const profilePath = join(state, "sandbox-profile");
      writeFileSync(profilePath, `${read(profilePath)}moved=${OTHER}\n`);
      chmodSync(state, 0o555);
      try {
        const out = runHelper(["flush", "--moved-ok"], {});
        expect(out.status).toBe(1);
        expect(out.stdout).toContain(`every session the agents here wrote is on ${SERVER}`);
        expect(out.stdout).toContain("could not save the --moved-ok acknowledgment");
      } finally {
        chmodSync(state, 0o755);
      }
    },
  );
});

describe.skipIf(process.platform === "win32")("demo.sh reset", () => {
  let dir: string;
  let state: string;
  let home: string;
  const RUN = "0a0b0c0d";
  const PROJECT = `seshi-demo-${RUN}`;
  const MINE = `com.docker.compose.project=${PROJECT},dev.seshi.demo.run=${RUN}`;
  const THEIRS = `com.docker.compose.project=${PROJECT}`;
  // sbx lists SBX_LS; SBX_FAIL makes it fail. docker keeps its containers, volumes and networks
  // in `things`, one `<kind> <name> <label>,<label>` per line, lists them by --filter label=...,
  // all filters applying, and removes them by name. DOCKER_FAIL makes every docker call fail,
  // DOCKER_RM_FAIL every removal.
  function reset(env: Record<string, string> = {}) {
    const bin = stubs(dir, {
      sbx: `[ -z "\${SBX_FAIL:-}" ] || exit 1
[ "$1 $2" = "ls --json" ] && printf '%s' "\${SBX_LS-[]}"
[ "$1 $2 $3" = "template ls --json" ] && printf '%s' "\${SBX_TPL-[]}"
exit 0`,
      docker: `
[ -z "\${DOCKER_FAIL:-}" ] || exit 1
things="${dir}/things"
touch "$things"
list() {
  kind=$1
  shift
  want=""
  while [ $# -gt 0 ]; do
    [ "$1" = --filter ] && want="$want \${2#label=}" && shift
    shift
  done
  awk -v kind="$kind" -v want="$want" '$1 == kind {
    n = split(want, w, " "); split($3, l, ","); for (k in l) have[l[k]] = 1
    ok = 1; for (i = 1; i <= n; i++) if (!(w[i] in have)) ok = 0
    if (ok) print $2
    delete have
  }' "$things"
}
drop() {
  kind=$1
  shift
  for name in "$@"; do
    awk -v kind="$kind" -v name="$name" '!($1 == kind && $2 == name)' "$things" >"$things.tmp"
    mv "$things.tmp" "$things"
  done
}
case "$1" in
  ps) shift; list container "$@" ;;
  volume|network)
    kind=$1; verb=$2; shift 2
    case "$verb" in ls) list "$kind" "$@" ;; rm) [ -z "\${DOCKER_RM_FAIL:-}" ] || exit 1; drop "$kind" "$@" ;; esac ;;
  rm) [ -z "\${DOCKER_RM_FAIL:-}" ] || exit 1; shift; [ "$1" = -f ] && shift; drop container "$@" ;;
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
  const things = (lines: string[]) => writeFileSync(join(dir, "things"), `${lines.join("\n")}\n`);
  const left = () => read(join(dir, "things"));
  const runEnv = () => read(join(state, "run.env"));
  const credentials = () => join(home, ".config", "sbx", "credentials.yaml");
  const BASE = `run_id=${RUN}\nport=17431\n`;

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
    record(`${BASE}project=${PROJECT}\nbinding=localhost:17431\n`);
    const out = reset();
    expect(out.status, out.stdout + out.stderr).toBe(0);
    const remaining = read(credentials());
    expect(remaining).not.toContain("localhost:17431");
    expect(remaining).toContain("- seshi.example.com:443");
    expect(existsSync(join(state, "run.env"))).toBe(false);
    expect(calls(dir)).not.toContain("docker compose");
  });

  it("edits the credentials.yaml sbx reads when XDG_CONFIG_HOME is set", () => {
    const xdg = join(dir, "xdg");
    mkdirSync(join(xdg, "sbx"), { recursive: true });
    const yaml = (domains: string[]) =>
      [
        "bindings:",
        "  seshi:",
        "    apiKey:",
        "      domains:",
        ...domains.map((d) => `        - ${d}`),
        "",
      ].join("\n");
    writeFileSync(join(xdg, "sbx", "credentials.yaml"), yaml(["localhost:17431", "other:443"]));
    // The file sbx does not read with XDG_CONFIG_HOME set stays as it is.
    writeFileSync(credentials(), yaml(["localhost:17431"]));
    record(`${BASE}binding=localhost:17431\n`);
    const out = reset({ XDG_CONFIG_HOME: xdg });
    expect(out.status, out.stdout + out.stderr).toBe(0);
    expect(out.stdout).toContain(`removed the seshi binding for localhost:17431`);
    expect(read(join(xdg, "sbx", "credentials.yaml"))).toBe(yaml(["other:443"]));
    expect(read(credentials())).toBe(yaml(["localhost:17431"]));
    expect(existsSync(join(state, "run.env"))).toBe(false);
  });

  it.each([
    ["fails", { SBX_FAIL: "1" }],
    ["prints nothing", { SBX_LS: "" }],
    ["prints something other than a list", { SBX_LS: '{"error": "daemon down"}' }],
  ])("keeps the sandbox on the record when sbx ls %s", (_name, env) => {
    record(`${BASE}sandbox=seshi-claude-demo-${RUN}\nsandbox_id=mine\n`);
    const out = reset(env);
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("sbx could not list its sandboxes");
    expect(out.stdout).not.toContain("already gone");
    expect(calls(dir)).not.toContain("sbx rm");
    expect(runEnv()).toContain(`sandbox=seshi-claude-demo-${RUN}`);
    expect(runEnv()).toContain("sandbox_id=mine");
  });

  it("keeps the project on the record when docker cannot remove what it lists", () => {
    things([`container c0ffee ${MINE}`, `volume ${PROJECT}_data ${MINE}`]);
    record(`${BASE}project=${PROJECT}\n`);
    const out = reset({ DOCKER_RM_FAIL: "1" });
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("could not remove all of the demo server");
    expect(left()).toContain("c0ffee");
    expect(runEnv()).toContain(`project=${PROJECT}`);
  });

  it("leaves a sandbox whose id is not the one it recorded", () => {
    record(`${BASE}project=${PROJECT}\nsandbox=seshi-claude-demo-${RUN}\nsandbox_id=mine\n`);
    const out = reset({ SBX_LS: '[{"name":"seshi-claude-demo-0a0b0c0d","id":"theirs"}]' });
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("is not the one this run made");
    expect(calls(dir)).not.toContain("sbx rm");
    expect(calls(dir)).not.toContain("sbx exec");
    expect(existsSync(join(state, "run.env"))).toBe(true);
  });

  it("removes the run's labelled containers, volumes and network, by name, and nothing else", () => {
    things([
      `container c0ffee ${MINE}`,
      `volume ${PROJECT}_data ${MINE}`,
      `network n1 ${MINE}`,
      `volume ${PROJECT}_other ${THEIRS}`,
      "volume unrelated com.docker.compose.project=seshi",
    ]);
    record(`${BASE}project=${PROJECT}\n`);
    const out = reset();
    expect(out.status, out.stdout + out.stderr).toBe(0);
    expect(left()).toBe(
      `volume ${PROJECT}_other ${THEIRS}\nvolume unrelated com.docker.compose.project=seshi\n`,
    );
    expect(out.stdout).toContain("1 container(s), 1 volume(s), 1 network(s)");
    expect(out.stderr).toContain(`also has volume ${PROJECT}_other`);
    expect(calls(dir)).not.toContain("docker compose");
    expect(existsSync(join(state, "run.env"))).toBe(false);
  });

  it("leaves a volume-only project of the same name that carries no run label", () => {
    // The decoy: no container, so nothing to check a folder against, and a volume of its own.
    things([`volume ${PROJECT}_data ${THEIRS}`]);
    record(`${BASE}project=${PROJECT}\n`);
    const out = reset();
    expect(out.status, out.stdout + out.stderr).toBe(0);
    expect(left()).toBe(`volume ${PROJECT}_data ${THEIRS}\n`);
    expect(out.stdout).toContain("removed nothing");
    expect(out.stderr).toContain("left them alone");
    expect(calls(dir)).not.toMatch(/docker (volume |network )?rm|docker compose/);
  });

  it("leaves a volume with another run's label", () => {
    things([`volume ${PROJECT}_data ${THEIRS},dev.seshi.demo.run=ffffffff`]);
    record(`${BASE}project=${PROJECT}\n`);
    const out = reset();
    expect(out.status).toBe(0);
    expect(left()).toContain(`${PROJECT}_data`);
    expect(calls(dir)).not.toMatch(/docker volume rm/);
  });

  it("keeps the project on the record when docker cannot list it", () => {
    record(`${BASE}project=${PROJECT}\n`);
    const out = reset({ DOCKER_FAIL: "1" });
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("docker could not list");
    expect(runEnv()).toContain(`project=${PROJECT}`);
  });

  it("after a partial reset, a second takes up what is left, and the last clears the record", () => {
    things([`container c0ffee ${MINE}`, `volume ${PROJECT}_data ${MINE}`]);
    record(`${BASE}project=${PROJECT}\nsandbox=seshi-claude-demo-${RUN}\nsandbox_id=mine\n`);
    const theirs = { SBX_LS: '[{"name":"seshi-claude-demo-0a0b0c0d","id":"theirs"}]' };
    let out = reset(theirs);
    // The server went, and left the record; the sandbox stays on it.
    expect(out.status).toBe(1);
    expect(left()).toBe("");
    expect(runEnv()).not.toContain("project=");
    expect(runEnv()).toContain("sandbox_id=mine");
    expect(out.stderr).toContain("(sandbox sandbox_id)");
    // Again, with the sandbox still not the run's: the record without a project is the run's.
    out = reset(theirs);
    expect(out.status).toBe(1);
    expect(out.stderr).not.toContain("did not write");
    expect(out.stderr).toContain("is not the one this run made");
    // Once that sandbox is gone, nothing is left on the record, and it goes.
    out = reset({ SBX_LS: "[]" });
    expect(out.status, out.stdout + out.stderr).toBe(0);
    expect(out.stdout).toContain("is cleared");
    expect(existsSync(join(state, "run.env"))).toBe(false);
  });

  describe("template tags", () => {
    const id = (c: string) => `sha256:${c.repeat(64)}`;
    const tag = (repo: string, name: string) => `docker.io/library/${repo}:${name}`;
    const ASSEMBLED = tag("sandbox-kit-assembled", "1054b9592f115157");
    const KIT0 = tag("sandbox-kit-assembled", "1054b9592f115157-kit-0");
    const SRC = tag("sbx-kit-src", "seshi-sandbox-kit-03ba1576c7bf");
    const listed = (items: [string, string][]) =>
      JSON.stringify(
        items.map(([t, i]) => ({
          repository: t.slice(0, t.lastIndexOf(":")),
          tag: t.slice(t.lastIndexOf(":") + 1),
          id: i,
        })),
      );
    const RECORD = `${BASE}templates=${ASSEMBLED}@${id("a")} ${KIT0}@${id("b")} ${SRC}@${id("c")}\n`;
    // What the run saw `sbx env run` add, as it writes it beside its other files.
    const observed = (tags: string[]) => {
      mkdirSync(join(state, `run-${RUN}`), { recursive: true });
      writeFileSync(join(state, `run-${RUN}`, "templates.added"), `${tags.join("\n")}\n`);
    };
    const OBSERVED = [`${ASSEMBLED}@${id("a")}`, `${KIT0}@${id("b")}`, `${SRC}@${id("c")}`];

    it("removes the tags its run added once the sandbox is gone, and none that changed", () => {
      record(RECORD);
      observed(OBSERVED);
      // KIT0 was rebuilt by something else since; SRC is gone already.
      const out = reset({
        SBX_TPL: listed([
          [ASSEMBLED, id("a")],
          [KIT0, id("d")],
        ]),
      });
      expect(out.status, out.stdout + out.stderr).toBe(0);
      expect(calls(dir)).toContain(`sbx template rm --force ${ASSEMBLED}`);
      expect(calls(dir)).not.toContain(`rm --force ${KIT0}`);
      expect(calls(dir)).not.toContain(`rm --force ${SRC}`);
      expect(out.stderr).toContain(`sbx template ${KIT0} names another image now`);
      expect(out.stdout).toContain("removed the 1 sbx template tag(s)");
      expect(existsSync(join(state, "run.env"))).toBe(false);
    });

    it("keeps them while the sandbox they made is still on the record", () => {
      record(`${RECORD}sandbox=seshi-claude-demo-${RUN}\nsandbox_id=mine\n`);
      observed(OBSERVED);
      const out = reset({
        SBX_LS: '[{"name":"seshi-claude-demo-0a0b0c0d","id":"theirs"}]',
        SBX_TPL: listed([[ASSEMBLED, id("a")]]),
      });
      expect(out.status).toBe(1);
      expect(calls(dir)).not.toContain("sbx template rm");
      expect(out.stderr).toContain("left the sbx template tags it was built from");
      expect(runEnv()).toContain(`templates=${ASSEMBLED}@${id("a")}`);
    });

    it("keeps them on the record when sbx cannot list its templates", () => {
      record(RECORD);
      observed(OBSERVED);
      const out = reset({ SBX_TPL: '{"error": "down"}' });
      expect(out.status).toBe(1);
      expect(calls(dir)).not.toContain("sbx template rm");
      expect(runEnv()).toContain("templates=");
    });

    it("refuses a recorded tag the run never saw sbx env run add", () => {
      // The record edited by hand: a kit's tag, in the right shape, but not one this run added.
      record(RECORD);
      observed([`${ASSEMBLED}@${id("a")}`]);
      const out = reset({ SBX_TPL: listed([[KIT0, id("b")]]) });
      expect(out.status).toBe(1);
      expect(out.stderr).toContain(`${KIT0}@${id("b")} is not a tag this run saw sbx env run add`);
      expect(calls(dir)).not.toContain("sbx template rm");
      expect(runEnv()).toContain("templates=");
    });

    it("refuses a template that is not a kit's", () => {
      record(`${BASE}templates=docker.io/library/mine:latest@${id("a")}\n`);
      const out = reset();
      expect(out.status).toBe(1);
      expect(out.stderr).toContain("which demo.sh did not write");
      expect(calls(dir)).toBe("");
    });

    it("records the tags sbx env run adds, and only those", () => {
      expect(demo).toContain('kit_templates >"$RUN_DIR/templates.before"');
      expect(demo).toMatch(/^\s+remove_templates \|\| true$/m);
    });
  });

  it("takes its domain out of the seshi binding only, when another binding lists it too", () => {
    writeFileSync(
      credentials(),
      [
        "bindings:",
        "  other:",
        "    apiKey:",
        "      domains:",
        "        - localhost:17431",
        "  seshi:",
        "    apiKey:",
        "      domains:",
        "        - localhost:17431",
        "        - seshi.example.com:443",
        "",
      ].join("\n"),
    );
    record(`${BASE}binding=localhost:17431\n`);
    const out = reset();
    expect(out.status, out.stdout + out.stderr).toBe(0);
    expect(read(credentials())).toBe(
      [
        "bindings:",
        "  other:",
        "    apiKey:",
        "      domains:",
        "        - localhost:17431",
        "  seshi:",
        "    apiKey:",
        "      domains:",
        "        - seshi.example.com:443",
        "",
      ].join("\n"),
    );
    expect(existsSync(join(state, "run.env"))).toBe(false);
  });

  it("waits for no other demo.sh: one holding the lock stops it, a dead one's is taken over", () => {
    record(BASE);
    mkdirSync(join(state, ".lock"));
    // This test's own process holds it.
    writeFileSync(join(state, ".lock", "pid"), `${process.pid}\n`);
    let out = reset();
    expect(out.status).toBe(1);
    expect(out.stderr).toContain(`another demo.sh (pid ${process.pid}) is changing`);
    expect(existsSync(join(state, "run.env"))).toBe(true);
    expect(read(join(state, ".lock", "pid"))).toBe(`${process.pid}\n`);
    // A process that has exited left it.
    const gone = spawnSync("sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout.trim();
    writeFileSync(join(state, ".lock", "pid"), `${gone}\n`);
    out = reset();
    expect(out.status, out.stdout + out.stderr).toBe(0);
    expect(existsSync(join(state, "run.env"))).toBe(false);
    // The lock goes with the run, and the state folder with it once empty.
    expect(existsSync(state)).toBe(false);
  });

  it("clears a record with nothing left on it", () => {
    record(BASE);
    const out = reset();
    expect(out.status, out.stdout + out.stderr).toBe(0);
    expect(existsSync(join(state, "run.env"))).toBe(false);
    expect(calls(dir)).toBe("");
  });

  it("refuses a record it did not write", () => {
    record(`${BASE}project=seshi-demo\n`);
    let out = reset();
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("which demo.sh did not write");
    record(`${BASE}sandbox_id=mine\n`);
    out = reset();
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("which demo.sh did not write");
    expect(calls(dir)).toBe("");
  });

  it("labels what its Compose project makes and never runs compose down", () => {
    expect(demo).not.toMatch(/^[^#\n]*compose[^#\n]*\bdown\b/m);
    expect(demo).toContain('-f "$DEMO_DOCKER_DIR/compose.demo.yaml"');
    expect(demo).toContain("LABEL=dev.seshi.demo.run");
    expect(demo).toMatch(/^\s+write_labels \|\| fail/m);
  });

  describe("within", () => {
    // spawnSync returns once nothing holds the script's stdout, so a watchdog left running shows
    // up as the timeout.
    const within = (script: string) =>
      spawnSync("sh", ["-c", `${/^within\(\) \{\n[\s\S]*?^\}\n/m.exec(demo)?.[0]}\n${script}`], {
        encoding: "utf8",
        timeout: 20_000,
      });

    it("leaves no watchdog behind a command that ends at once", () => {
      const out = within(
        "i=0; while [ $i -lt 40 ]; do within 60 true || exit 1; i=$((i + 1)); done",
      );
      expect(out.error).toBeUndefined();
      expect(out.status, out.stderr).toBe(0);
    });

    it("stops a command that outlives its time, and passes on its status otherwise", () => {
      const out = within("within 1 sleep 60; echo $?; within 60 sh -c 'exit 3'; echo $?");
      expect(out.error).toBeUndefined();
      expect(out.stdout).toBe("143\n3\n");
    });
  });

  it("pins s() away from inherited credentials, quotes & kit paths, and handles \\t in DEMO_STATE", () => {
    const repoCopy = join(dir, "a&b", "deploy");
    const sandboxCopy = join(repoCopy, "sandbox");
    const composeCopy = join(repoCopy, "compose");
    mkdirSync(join(sandboxCopy, "examples"), { recursive: true });
    mkdirSync(join(sandboxCopy, "seshi-sandbox-kit"), { recursive: true });
    mkdirSync(composeCopy, { recursive: true });
    writeFileSync(join(sandboxCopy, "demo.sh"), demo, { mode: 0o755 });
    writeFileSync(
      join(sandboxCopy, "examples", "claude.sbxenv.yaml"),
      read(join(SANDBOX, "examples", "claude.sbxenv.yaml")),
    );
    writeFileSync(
      join(composeCopy, "compose.yaml"),
      "services:\n  seshi:\n    image: seshi:test\nvolumes:\n  data:\n",
    );
    writeFileSync(join(composeCopy, ".env.example"), "KIT_HOST_PORT=7200\n");

    const demoStateWithTab = join(dir, "st\\tab");
    const envLog = join(dir, "seshi-env.log");
    const createdFlag = join(dir, "sbx-created");
    const bin = stubs(dir, {
      curl: "exit 7",
      docker: `
case "$1" in
  compose)
    shift
    while [ "$#" -gt 0 ]; do
      case "$1" in
        config)
          shift
          case "$1" in
            --services) echo "seshi"; exit 0 ;;
            --volumes) echo "data"; exit 0 ;;
          esac ;;
        up) exit 0 ;;
        exec) printf '{"admin":{"token":"adm-tok"}}\\n'; exit 0 ;;
      esac
      shift
    done ;;
esac
exit 0`,
      sbx: `
case "$1 $2" in
  "ls --json")
    if [ -f "${createdFlag}" ]; then
      printf '[{"name":"%s","id":"box-id-1"}]\\n' "$(cat "${createdFlag}")"
    else
      printf '[]\\n'
    fi ;;
  "template ls")
    if [ -f "${createdFlag}" ]; then
      printf '[{"repository":"docker.io/library/sbx-kit-src","tag":"existing","id":"sha256:${"a".repeat(64)}"},{"repository":"docker.io/library/sbx-kit-src","tag":"added","id":"sha256:${"b".repeat(64)}"}]\\n'
    else
      printf '[{"repository":"docker.io/library/sbx-kit-src","tag":"existing","id":"sha256:${"a".repeat(64)}"}]\\n'
    fi ;;
  "env plan") exit 0 ;;
  "env run")
    envfile="$5"
    awk '/^name: /{print $2; exit}' "$envfile" >"${createdFlag}"
    exit 0 ;;
  "exec "*) exit 0 ;;
esac
exit 0`,
      seshi: `
printf 'SERVER=%s TOKEN=%s USER=%s ARGS=%s\\n' "\${SESHI_SERVER:-}" "\${SESHI_TOKEN:-}" "\${SESHI_USER:-}" "$*" >>"${envLog}"
case "$1" in
  login) cat >/dev/null; exit 0 ;;
  tokens) printf '{"token":"dev-tok"}\\n'; exit 0 ;;
esac
exit 0`,
    });

    const out = spawnSync("sh", [join(sandboxCopy, "demo.sh")], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: home,
        DEMO_AUTO: "1",
        DEMO_STOP_AFTER: "2",
        DEMO_PORT: "17431",
        DEMO_STATE: demoStateWithTab,
        SESHI_SERVER: "https://real.example.com",
        SESHI_TOKEN: "leaked-loopback-token",
        SESHI_USER: "leaked-user",
      },
    });
    expect(out.status, out.stdout + out.stderr).toBe(0);

    const runId = /^run_id=(.*)$/m.exec(read(join(demoStateWithTab, "run.env")))?.[1];
    expect(runId).toMatch(/^[0-9a-f]{8}$/);
    const generatedEnv = read(join(demoStateWithTab, `run-${runId}`, "claude.sbxenv.yaml"));
    const parsed = Bun.YAML.parse(generatedEnv) as { name: string; kits: { source: string }[] };
    expect(parsed.name).toBe(`seshi-claude-demo-${runId}`);
    expect(parsed.kits[0]?.source).toBe(join(sandboxCopy, "seshi-sandbox-kit"));

    const seshiCalls = read(envLog);
    expect(seshiCalls).toContain(
      "SERVER=http://127.0.0.1:17431 TOKEN= USER= ARGS=tokens create device",
    );
    expect(seshiCalls).not.toContain("leaked-loopback-token");
    expect(seshiCalls).not.toContain("leaked-user");
    expect(seshiCalls).not.toContain("real.example.com");

    const added = read(join(demoStateWithTab, `run-${runId}`, "templates.added")).trim();
    expect(added).toBe(`docker.io/library/sbx-kit-src:added@sha256:${"b".repeat(64)}`);
  });

  it("writes through a symlinked credentials.yaml during binding removal", () => {
    const realCreds = join(dir, "real-credentials.yaml");
    writeFileSync(
      realCreds,
      "bindings:\n  seshi:\n    apiKey:\n      domains:\n        - localhost:17431\n        - keep.example.com:443\n",
      { mode: 0o600 },
    );
    symlinkSync(realCreds, credentials());
    record(`${BASE}binding=localhost:17431\n`);
    const out = reset();
    expect(out.status, out.stdout + out.stderr).toBe(0);
    expect(lstatSync(credentials()).isSymbolicLink()).toBe(true);
    expect(read(realCreds)).not.toContain("localhost:17431");
    expect(read(realCreds)).toContain("keep.example.com:443");
  });

  it("refuses to edit a different credentials.yaml when XDG_CONFIG_HOME changed between run and reset", () => {
    const xdgA = join(dir, "xdg-a");
    const xdgB = join(dir, "xdg-b");
    mkdirSync(join(xdgA, "sbx"), { recursive: true });
    mkdirSync(join(xdgB, "sbx"), { recursive: true });
    const credsA = join(xdgA, "sbx", "credentials.yaml");
    const credsB = join(xdgB, "sbx", "credentials.yaml");
    const yaml = "bindings:\n  seshi:\n    apiKey:\n      domains:\n        - localhost:17431\n";
    writeFileSync(credsA, yaml);
    writeFileSync(credsB, yaml);
    record(`${BASE}binding=localhost:17431\nbinding_file=${credsA}\n`);

    const wrong = reset({ XDG_CONFIG_HOME: xdgB });
    expect(wrong.status).toBe(1);
    expect(wrong.stderr).toContain("was recorded in");
    expect(wrong.stderr).toContain(`XDG_CONFIG_HOME=${xdgA}`);
    expect(read(credsB)).toBe(yaml);
    expect(read(credsA)).toBe(yaml);
    expect(runEnv()).toContain("binding=localhost:17431");
    expect(runEnv()).toContain(`binding_file=${credsA}`);

    const right = reset({ XDG_CONFIG_HOME: xdgA });
    expect(right.status, right.stdout + right.stderr).toBe(0);
    expect(read(credsA)).not.toContain("localhost:17431");
    expect(read(credsB)).toBe(yaml);
  });

  it.skipIf(typeof process.getuid === "function" && process.getuid() === 0)(
    "keeps the binding record when credentials.yaml cannot be read during reset",
    () => {
      writeFileSync(
        credentials(),
        "bindings:\n  seshi:\n    apiKey:\n      domains:\n        - localhost:17431\n",
      );
      record(`${BASE}binding=localhost:17431\n`);
      chmodSync(credentials(), 0o000);
      try {
        const out = reset();
        expect(out.status).toBe(1);
        expect(out.stderr).toContain("could not read");
        expect(runEnv()).toContain("binding=localhost:17431");
      } finally {
        chmodSync(credentials(), 0o600);
      }
    },
  );
});
