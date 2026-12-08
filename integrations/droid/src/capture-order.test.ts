/** The order install writes in: the person's status line is saved before seshi's takes its
 * place, so an install cut short between two writes loses nothing. Each test makes one write
 * fail and checks what is on disk. */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InstallContext } from "@seshi/kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fail = vi.hoisted(() => ({ path: undefined as string | undefined }));

vi.mock("@seshi/kit", async (importOriginal) => {
  const kit = await importOriginal<typeof import("@seshi/kit")>();
  const failing =
    <A extends unknown[]>(write: (path: string, ...rest: A) => boolean) =>
    (path: string, ...rest: A) => {
      if (path === fail.path) throw new Error(`cannot write ${path}`);
      return write(path, ...rest);
    };
  return {
    ...kit,
    writeJsonConfig: failing(kit.writeJsonConfig),
    writeJsoncConfig: failing(kit.writeJsoncConfig),
  };
});

const { droidInstaller, hooksPath, settingsPath } = await import("./capture");

describe("Droid's install, cut short", () => {
  let home: string;
  let context: InstallContext;
  const chain = () => join(home, ".factory", "seshi-statusline.json");
  const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
  const mine = { command: "my-line" };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "seshi-droid-order-"));
    mkdirSync(join(home, ".factory"));
    context = { env: {}, home, platform: "darwin", command: ["/opt/seshi/bin/seshi"] };
  });
  afterEach(() => {
    fail.path = undefined;
    rmSync(home, { recursive: true, force: true });
  });

  it("saves the person's status line before putting seshi's in settings.json", async () => {
    writeFileSync(settingsPath(context), JSON.stringify({ statusLine: mine }));
    fail.path = settingsPath(context);
    await expect(droidInstaller.install(context)).rejects.toThrow();
    expect(json(chain()).statusLine).toEqual(mine);
  });

  it("puts settings.json's line back, and saves the local one, before seshi's moves there", async () => {
    writeFileSync(settingsPath(context), JSON.stringify({ statusLine: mine }));
    await droidInstaller.install(context);
    const local = json(hooksPath(context));
    writeFileSync(
      hooksPath(context),
      JSON.stringify({ ...local, statusLine: { command: "local-line" } }),
    );
    // The saved line cannot be written: neither line of the person's is lost.
    fail.path = chain();
    await expect(droidInstaller.install(context)).rejects.toThrow();
    expect(json(settingsPath(context)).statusLine).toEqual(mine);
    expect(json(hooksPath(context)).statusLine).toEqual({ command: "local-line" });
  });
});
