import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PLUGIN_SCRIPT, syncPluginScript } from "./release-version";

describe("the release the Claude Code plugin installs in a cloud session", () => {
  const script = readFileSync(join(import.meta.dirname, "..", PLUGIN_SCRIPT), "utf8");

  it("is the release's, and the only line a release changes", () => {
    const synced = syncPluginScript(script, "9.8.7");
    const pin = `version="\${DOSU_SESHI_CLOUD_VERSION:-9.8.7}"`;
    expect(synced).toContain(pin);
    const changed = synced.split("\n").filter((line, i) => line !== script.split("\n")[i]);
    expect(changed).toEqual([pin]);
  });

  it("refuses a script with no pin, or more than one", () => {
    expect(() => syncPluginScript("#!/bin/sh\n", "9.8.7")).toThrow(/0 release pins/);
    expect(() => syncPluginScript(`${script}${script}`, "9.8.7")).toThrow(/2 release pins/);
  });
});
