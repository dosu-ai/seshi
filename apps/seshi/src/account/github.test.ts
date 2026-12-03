import { describe, expect, it } from "vitest";
import { githubDeviceFlow } from "./github";

describe("GitHub's device flow", () => {
  it("waits through GitHub's 200 answers that say pending, and returns the access token", async () => {
    const polls = ["authorization_pending", "slow_down"];
    const seen: string[] = [];
    const slept: number[] = [];
    const tokens = await githubDeviceFlow({
      url: "https://github.com/",
      clientId: "Ov23li",
      scopes: ["read:org"],
      fetch: async (url, init) => {
        seen.push(`${url} ${String(init?.body)}`);
        if (url === "https://github.com/login/device/code") {
          return Response.json({
            device_code: "dc",
            user_code: "WDJB-MJHT",
            verification_uri: "https://github.com/login/device",
            interval: 5,
            expires_in: 900,
          });
        }
        const next = polls.shift();
        return Response.json(next ? { error: next } : { access_token: "gho_x", scope: "read:org" });
      },
      prompt: () => {},
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    expect(tokens).toEqual({ access_token: "gho_x" });
    expect(slept).toEqual([5000, 5000, 10000]);
    expect(seen[0]).toBe("https://github.com/login/device/code client_id=Ov23li&scope=read%3Aorg");
  });

  it("says how to fix an app without the device flow, and refuses a GitHub that is not https", async () => {
    const run = (url: string) =>
      githubDeviceFlow({
        url,
        clientId: "x",
        scopes: [],
        fetch: async () =>
          Response.json(
            {
              error: "device_flow_disabled",
              error_description: "Device Flow must be explicitly enabled for this App",
            },
            { status: 400 },
          ),
        prompt: () => {},
      });
    await expect(run("https://github.com")).rejects.toThrow("Enable Device Flow");
    await expect(run("http://github.acme.internal")).rejects.toThrow("not https");
  });
});
