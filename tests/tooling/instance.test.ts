import { describe, expect, it } from "vitest";
import { serverConfig } from "./instance";

describe("serverConfig", () => {
  it("refuses at once while the index builds unless the test's TOML or env sets ready_wait", () => {
    expect(serverConfig().search.ready_wait).toBe(0);
    expect(serverConfig('[search]\nready_wait = "10s"\n').search.ready_wait).toBe(10_000);
    // A quoted key is the same setting, as is an inline table.
    expect(serverConfig('[search]\n"ready_wait" = "10s"\n').search.ready_wait).toBe(10_000);
    const inline = 'search = { ready_wait = "5s" }\n[store]\nurl = "file:///unused"\n';
    expect(serverConfig(inline).search.ready_wait).toBe(5_000);
    expect(
      serverConfig('[search]\nready_wait = "10s"\n', { env: { SESHI_SEARCH__READY_WAIT: "2s" } })
        .search.ready_wait,
    ).toBe(2_000);
    expect(serverConfig("", { env: { SESHI_SEARCH__READY_WAIT: "3s" } }).search.ready_wait).toBe(
      3_000,
    );
  });
});
