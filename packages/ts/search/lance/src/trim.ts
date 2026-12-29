import { dlopen, FFIType } from "bun:ffi";

/** glibc's `malloc_trim`, or `undefined` where there is none: macOS, Windows, musl. */
export function loadMallocTrim(library = "libc.so.6"): ((pad: number) => number) | undefined {
  try {
    return dlopen(library, {
      malloc_trim: { args: [FFIType.u64], returns: FFIType.i32 },
    }).symbols.malloc_trim;
  } catch {
    return undefined;
  }
}

let mallocTrim: ReturnType<typeof loadMallocTrim> | null = null;

/** Give the memory native code has freed back to the system. A compaction allocates gigabytes
 * from many threads and frees them, and glibc keeps most of that in the process until it is
 * asked for it: a server that had indexed a 1 GB session stayed at 10 GB while idle. Blocks the
 * event loop while it runs, for about 0.1 s for each GB given back. */
export function releaseFreedMemory(): void {
  if (mallocTrim === null) mallocTrim = loadMallocTrim();
  mallocTrim?.(0);
}
