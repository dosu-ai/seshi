/** Resolves once everything written to `stream` so far has reached the other end, so that
 * `process.exit` loses none of it. A pipe or file is ended for that: Bun answers an empty write
 * at once, while earlier writes to a pipe are still queued (only the first 64 to 128 KiB of a
 * large output reached a reader, the rest lost at exit), and it does not keep
 * `writableNeedDrain`; `end` answers once the queue is written. A terminal's stream is left
 * open (nothing more is written after this, but a terminal is not a pipe this was seen on). An
 * error (the reader went away, as `| head` does) resolves too: there is nobody to write to, and
 * so does a stream that is already destroyed, which would answer neither.
 *
 * Once a stream is ended, a later write is dropped: the process is about to exit, and a write
 * after `end` would fail the stream and lose what is still queued. */
export function flushed(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise((resolve) => {
    if (stream.destroyed) return resolve();
    if (stream.isTTY) {
      stream.write("", () => resolve());
      return;
    }
    stream.write = dropWrite;
    stream.on("error", () => resolve());
    stream.end(() => resolve());
  });
}

/** A `write` that keeps nothing: answers its callback, as a write that went through would. */
function dropWrite(
  _chunk: unknown,
  encoding?: BufferEncoding | ((error?: Error | null) => void),
  callback?: (error?: Error | null) => void,
): boolean {
  const done = typeof encoding === "function" ? encoding : callback;
  if (done) queueMicrotask(() => done(null));
  return true;
}
