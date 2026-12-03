import { describe, expect, it } from "vitest";
import { chainShell } from "./statusline";

describe("a status line seshi's runs first", () => {
  it("runs in the shell its agent ran it in", () => {
    expect(chainShell("my-line", "darwin", "cmd", {}).argv).toEqual(["/bin/sh", "-c", "my-line"]);
    expect(chainShell("my-line", "win32", undefined, {}).argv).toEqual(["bash", "-c", "my-line"]);
    expect(chainShell("echo %X%", "win32", "cmd", { ComSpec: "C:\\cmd.exe" })).toEqual({
      argv: ["C:\\cmd.exe", "/d", "/s", "/c", '"echo %X%"'],
      verbatim: true,
    });
  });

  it.runIf(process.platform === "win32")("keeps cmd.exe's variables and quoting", async () => {
    const shell = chainShell('echo %SESHI_PROBE% "a b"', "win32", "cmd", process.env);
    const proc = Bun.spawn(shell.argv, {
      windowsVerbatimArguments: shell.verbatim,
      env: { ...process.env, SESHI_PROBE: "seen" },
      stdout: "pipe",
    });
    expect((await new Response(proc.stdout).text()).trim()).toBe('seen "a b"');
  });
});
