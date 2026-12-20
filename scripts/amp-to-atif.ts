/** Convert one complete Amp thread. See docs/amp.md for the two input shapes. */
import { parseArgs } from "node:util";
import { ampUpload } from "@seshi/integration-amp/convert";

export { AmpFormatError, ampUpload, isCount } from "@seshi/integration-amp/convert";

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: {
        "thread-id": { type: "string" },
        upload: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      console.log(`usage: bun scripts/amp-to-atif.ts [--thread-id <id>] [--upload]
Read a full Amp export from stdin, or API messages with --thread-id.
Write unredacted ATIF, or a request body with --upload. Sends nothing. See docs/amp.md.`);
      process.exit(0);
    }
    const id = values["thread-id"];
    const input: unknown = await Bun.stdin.json();
    const upload = id === undefined ? ampUpload(input) : ampUpload({ id }, input);
    const output = values.upload ? JSON.stringify(upload) : upload.transcript;
    await Bun.write(Bun.stdout, `${output}\n`);
  } catch (error) {
    console.error("amp-to-atif:", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
