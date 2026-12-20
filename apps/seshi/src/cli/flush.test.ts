import { describe, expect, it } from "vitest";

const flush = new URL("./flush.ts", import.meta.url).pathname;
const SIZE = 440_000;

/** Runs a process that writes `SIZE` bytes, runs `then` (the flush, by default) and exits
 * with 3, its output piped to `reader`: the shell's pipe, since `Bun.spawn` itself reads a
 * child's output as it comes. The writer's exit code comes back on stderr. */
async function piped(
  reader: string,
  then = "await Promise.all([flushed(process.stdout), flushed(process.stderr)]);",
): Promise<{ code: number; out: string }> {
  const script = `const { flushed } = await import(${JSON.stringify(flush)});
process.stdout.write("z".repeat(${SIZE}));
${then}
process.exit(3);`;
  const proc = Bun.spawn(["sh", "-c", `{ "$BUN" -e "$SCRIPT"; echo "exit=$?" >&2; } | ${reader}`], {
    env: { ...process.env, BUN: process.execPath, SCRIPT: script },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code: Number(/exit=(\d+)/.exec(err)?.[1]), out: out.trim() };
}

describe.skipIf(process.platform === "win32")("flushed", () => {
  it("lets every byte of a large output through to a slow reader before the process exits", async () => {
    const { code, out } = await piped("(sleep 1; wc -c)");
    expect(Number.parseInt(out, 10)).toBe(SIZE);
    expect(code).toBe(3);
  });

  it("does not wait on a reader that went away", async () => {
    const started = Date.now();
    const { code, out } = await piped("head -c 5");
    expect(out.startsWith("zzzzz")).toBe(true);
    expect(code).toBe(3);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("drops a write that comes after the flush began, and keeps what came before", async () => {
    const { code, out } = await piped(
      "(sleep 1; wc -c)",
      `const done = Promise.all([flushed(process.stdout), flushed(process.stderr)]);
process.stdout.write("late");
setTimeout(() => process.stdout.write("later"), 0);
await done;`,
    );
    expect(Number.parseInt(out, 10)).toBe(SIZE);
    expect(code).toBe(3);
  });
});
