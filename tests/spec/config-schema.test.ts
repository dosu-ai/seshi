/** The published config schema (`spec/config.schema.json`, `bun run schema`) takes what the
 * server takes: an editor or CI check that validates against it must not pass a value the
 * server then refuses. */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverConfigSchema } from "@seshi/config";
import { Ajv2020 } from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";

const schema = JSON.parse(
  readFileSync(join(import.meta.dirname, "../../spec/config.schema.json"), "utf8"),
);
const ajv = new Ajv2020({ strict: false, allowUnionTypes: true });
addFormats(ajv);
const validate = ajv.compile(schema);

describe("spec/config.schema.json", () => {
  it("bounds search.ready_wait at a minute, as the server does", () => {
    for (const ready_wait of [
      0,
      "0s",
      "0ms",
      "30s",
      60_000,
      "1m",
      "60s",
      60_001,
      "61s",
      "2m",
      "1h",
    ]) {
      const config = { store: { url: "file:///unused" }, search: { ready_wait } };
      const server = serverConfigSchema.safeParse(config).success;
      expect(validate(config), `ready_wait = ${JSON.stringify(ready_wait)}`).toBe(server);
    }
    const accepted = (ready_wait: unknown) =>
      serverConfigSchema.safeParse({ store: { url: "file:///unused" }, search: { ready_wait } })
        .success;
    expect(accepted("1m")).toBe(true);
    expect(accepted("61s")).toBe(false);
  });
});
