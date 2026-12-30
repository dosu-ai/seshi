import { dlopen, FFIType, type Pointer } from "bun:ffi";
import { describe, expect, it } from "vitest";
import { loadMallocTrim, releaseFreedMemory } from "./trim";

describe("releaseFreedMemory", () => {
  it("has nothing to call without glibc", () => {
    expect(loadMallocTrim("libnot-here.so.6")).toBeUndefined();
  });

  it.skipIf(process.platform !== "linux")("gives back what native code freed", () => {
    const libc = dlopen("libc.so.6", {
      malloc: { args: [FFIType.u64], returns: FFIType.ptr },
      memset: { args: [FFIType.ptr, FFIType.i32, FFIType.u64], returns: FFIType.ptr },
      free: { args: [FFIType.ptr], returns: FFIType.void },
    }).symbols;
    const MB = 1024 * 1024;
    const size = 64 * 1024;
    const blocks: Pointer[] = [];
    for (let i = 0; i < (256 * MB) / size; i++) {
      const block = libc.malloc(size) as Pointer;
      libc.memset(block, 1, size);
      blocks.push(block);
    }
    // The last block stays, so glibc cannot shorten its heap by itself.
    const last = blocks.pop() as Pointer;
    for (const block of blocks) libc.free(block);
    const kept = process.memoryUsage().rss;
    releaseFreedMemory();
    expect(kept - process.memoryUsage().rss).toBeGreaterThan(200 * MB);
    libc.free(last);
  });
});
