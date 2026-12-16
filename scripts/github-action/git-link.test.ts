/** The action when git's config cannot be linked into its config folder: it uploads nothing,
 * since seshi would then miss git's rewrites of remote URLs, which repository exclusions match.
 * A file of its own: `symlinkSync` is made to fail for the whole file. */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { main } from "./action";

vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  symlinkSync: () => {
    throw Object.assign(new Error("EPERM: operation not permitted, symlink"), { code: "EPERM" });
  },
}));

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seshi-action-link-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("uploads nothing when git's config cannot be linked", () => {
  mkdirSync(join(dir, "home", ".config", "git"), { recursive: true });
  mkdirSync(join(dir, "tmp"));
  for (const file of ["env", "path", "state"]) writeFileSync(join(dir, file), "");
  const said: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((line: string) => said.push(line));
  try {
    main({
      PATH: "/usr/bin:/bin",
      HOME: join(dir, "home"),
      RUNNER_TEMP: join(dir, "tmp"),
      GITHUB_ENV: join(dir, "env"),
      GITHUB_PATH: join(dir, "path"),
      GITHUB_STATE: join(dir, "state"),
      GITHUB_ACTION_REF: "main",
      INPUT_SERVER: "https://seshi.acme.com",
      INPUT_TOKEN: "seshi_abc_s3cret",
      // Should it go on to install, nothing leaves this machine.
      "INPUT_BASE-URL": `file://${join(dir, "no-releases")}`,
    });
  } finally {
    log.mockRestore();
  }
  expect(
    said.some((l) => l.includes("::warning") && l.includes("git's config could not be linked")),
  ).toBe(true);
  // Nothing installed or signed in: the step that signs out has nothing to do.
  expect(readFileSync(join(dir, "state"), "utf8")).toMatch(/^started=\d+\n$/);
  expect(readFileSync(join(dir, "path"), "utf8")).toBe("");
});
