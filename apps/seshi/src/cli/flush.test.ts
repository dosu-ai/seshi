import { describe, expect, it } from "vitest";

const flush = new URL("./flush.ts", import.meta.url).pathname;
const SIZE = 440_000;

/** Runs a process that writes `SIZE` bytes, flushes and exits with 3, its output piped to
 * `reader`: the shell's pipe, since `Bun.spawn` itself reads a child's output as it comes. */
async function piped(reader: string): Promise<{ code: number; out: string }> {
  const script = `const { flushed } = await import(${JSON.stringify(flush)});
process.stdout.write("z".repeat(${SIZE}));
await Promise.all([flushed(process.stdout), flushed(process.stderr)]);
process.exit(3);`;
  const proc = Bun.spawn(
    ["sh", "-c", `"$BUN" -e "$SCRIPT" | ${reader}; echo " $(( \${PIPESTATUS:-0} ))"`],
    { env: { ...process.env, BUN: process.execPath, SCRIPT: script }, stdout: "pipe" },
  );
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { code, out: out.trim() };
}

describe.skipIf(process.platform === "win32")("flushed", () => {
  it("lets every byte of a large output through to a slow reader before the process exits", async () => {
    const { out } = await piped("(sleep 1; wc -c)");
    expect(Number.parseInt(out, 10)).toBe(SIZE);
  });

  it("does not wait on a reader that went away", async () => {
    const started = Date.now();
    const { out } = await piped("head -c 5");
    expect(out.startsWith("zzzzz")).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
