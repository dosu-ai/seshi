import { FormatRegistry } from "@seshi/formats";
import { describe, expect, it } from "vitest";
import { CLAUDE_CODE_FORMAT } from "./index";
import { claudeCodePullRequests } from "./pr-links";

const ts = "2026-12-08T19:51:33.000Z";
const row = (value: Record<string, unknown>) => `${JSON.stringify(value)}\n`;
const prLink = (n: number, url = `https://github.com/acme/app/pull/${n}`) =>
  row({
    type: "pr-link",
    sessionId: "s1",
    prNumber: n,
    prUrl: url,
    prRepository: "acme/app",
    timestamp: ts,
  });
const message = (type: "user" | "assistant", uuid: string, content: string) =>
  row({
    type,
    uuid,
    parentUuid: null,
    sessionId: "s1",
    timestamp: ts,
    message: { role: type, content: type === "user" ? content : [{ type: "text", text: content }] },
  });

describe("claudeCodePullRequests", () => {
  it("reads a host with a port, and stores only an http(s) URL", () => {
    const at = (prUrl: string) =>
      claudeCodePullRequests(
        row({ type: "pr-link", prNumber: 5, prUrl, prRepository: "acme/app", timestamp: ts }),
      ).map((l) => [l.repo, l.url]);
    expect(at("https://git.acme.com:8443/acme/app/pulls?id=5")).toEqual([
      ["git.acme.com/acme/app", "https://git.acme.com:8443/acme/app/pulls?id=5"],
    ]);
    expect(at("javascript:alert(1)//https://github.com/acme/app/pull/5")).toEqual([
      ["github.com/acme/app", "https://github.com/acme/app/pull/5"],
    ]);
    expect(at("javascript:alert(1)")).toEqual([]);
  });

  it("reads the PRs Claude Code linked the session to", () => {
    expect(
      claudeCodePullRequests(
        prLink(412) + prLink(9, "https://gitlab.com/acme/app/-/merge_requests/9"),
      ),
    ).toEqual([
      {
        repo: "github.com/acme/app",
        number: 412,
        url: "https://github.com/acme/app/pull/412",
        relation: "created",
        source: "agent",
        at: ts,
      },
      {
        repo: "gitlab.com/acme/app",
        number: 9,
        url: "https://gitlab.com/acme/app/-/merge_requests/9",
        relation: "created",
        source: "agent",
        at: ts,
      },
    ]);
  });

  it("skips other rows, a cut line and a row without a usable URL", () => {
    const text = `${message("user", "u1", "open a pr")}{"type":"pr-link","prNumber":4\n${row({ type: "pr-link", prNumber: 5, prUrl: "not a url", prRepository: "acme/app" })}`;
    expect(claudeCodePullRequests(text)).toEqual([]);
  });

  it("comes out of the format's normalize with the records", () => {
    const transcript =
      message("user", "u1", "open a pr") + message("assistant", "a1", "opened #412") + prLink(412);
    const outcome = new FormatRegistry([CLAUDE_CODE_FORMAT]).normalize({
      source: "claude-code",
      transcript,
    });
    expect(outcome.empty).toBeFalsy();
    expect(outcome.empty ? [] : outcome.pull_requests?.map((l) => l.number)).toEqual([412]);
  });
});
