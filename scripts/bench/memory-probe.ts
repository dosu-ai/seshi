/**
 * Preloaded into the server by `scripts/bench/memory.ts` (`bun --preload`): writes what holds the
 * process's memory to `$MEMPROBE_LOG`, one JSON line every 2 s, so the JS heap is told apart from
 * native memory. `malloc_used` is what native code (LanceDB) holds from glibc's allocator,
 * `malloc_free` what it freed and glibc kept. `$MEMPROBE_CTL` holding `gc` runs a full
 * collection, `trim` a `malloc_trim(0)`. Linux x86-64 with glibc only.
 */
import { dlopen, FFIType, ptr } from "bun:ffi";
import { heapStats } from "bun:jsc";
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";

const log = process.env.MEMPROBE_LOG;
const ctl = process.env.MEMPROBE_CTL;
if (log && ctl) {
  const libc = dlopen("libc.so.6", {
    // Returns a struct of ten size_t, which the x86-64 ABI does through a pointer passed as the
    // first argument (arm64 uses another register, so this would not work there).
    mallinfo2: { args: [FFIType.ptr], returns: FFIType.ptr },
    malloc_trim: { args: [FFIType.u64], returns: FFIType.i32 },
  });
  const info = new BigUint64Array(10);
  const MB = 1024 * 1024;
  const mb = (n: number | bigint) => Math.round(Number(n) / MB);
  const report = (event?: string) => {
    libc.symbols.mallinfo2(ptr(info));
    const m = process.memoryUsage();
    const h = heapStats();
    appendFileSync(
      log,
      `${JSON.stringify({
        at: Date.now(),
        ...(event ? { event } : {}),
        rss: mb(m.rss),
        js_heap: mb(h.heapSize),
        js_capacity: mb(h.heapCapacity),
        js_extra: mb(h.extraMemorySize),
        array_buffers: mb(m.arrayBuffers),
        // arena + hblkhd: what glibc took; uordblks (+ mmapped) in use; fordblks freed and kept.
        malloc_used: mb((info[7] as bigint) + (info[4] as bigint)),
        malloc_free: mb(info[8] as bigint),
      })}\n`,
    );
  };
  setInterval(report, 2000).unref();
  setInterval(() => {
    if (!existsSync(ctl)) return;
    const what = readFileSync(ctl, "utf8").trim();
    if (!what) return;
    rmSync(ctl);
    report(`before ${what}`);
    if (what === "gc") Bun.gc(true);
    if (what === "trim") libc.symbols.malloc_trim(0);
    report(`after ${what}`);
  }, 500).unref();
}
