import { describe, expect, it } from "vitest";
import {
  MAX_PULL_REQUESTS,
  mergePullRequests,
  type PullRequestLink,
  pullRequestsInRecords,
  pullRequestUrls,
} from "./pull-requests";
import type { NormalizedRecord } from "./schemas/trajectory";

const ts = "2026-12-08T19:51:33Z";

describe("pullRequestUrls", () => {
  it("names a www. host's PR as the host's", () => {
    expect(
      pullRequestUrls(
        "https://www.github.com/acme/app/pull/7 https://github.com/acme/app/pull/7",
      ).map((r) => [r.repo, r.number]),
    ).toEqual([["github.com/acme/app", 7]]);
    // Another host's www. is its own, as a session's repo keeps it.
    expect(pullRequestUrls("https://www.git.example/acme/app/pull/7")[0]?.repo).toBe(
      "www.git.example/acme/app",
    );
  });

  it("reads GitHub, GitLab and Bitbucket URLs, on any host", () => {
    const text = [
      "https://github.com/Acme/App/pull/412",
      "see https://ghe.acme.com/eng/api/pull/9/files.",
      "https://gitlab.com/acme/team/app/-/merge_requests/7#note_1",
      "https://gitlab.acme.com:8443/infra/tools/-/merge_requests/3",
      "https://bitbucket.org/acme/app/pull-requests/5",
      "https://git.acme.com/projects/ENG/repos/app/pull-requests/6/overview",
    ].join("\n");
    expect(pullRequestUrls(text).map((r) => [r.repo, r.number])).toEqual([
      ["github.com/acme/app", 412],
      ["ghe.acme.com/eng/api", 9],
      ["gitlab.com/acme/team/app", 7],
      ["gitlab.acme.com/infra/tools", 3],
      ["bitbucket.org/acme/app", 5],
      ["git.acme.com/scm/eng/app", 6],
    ]);
  });

  it("leaves out what is not one PR's page", () => {
    const text = [
      "https://github.com/acme/app/pull/new/feat-x",
      "https://api.github.com/repos/acme/app/pulls/412",
      "https://github.com/acme/app/pulls",
      "https://github.com/acme/app/issues/3",
      "github.com/acme/app/pull/4",
      "https://github.com/acme/app/pull/0",
    ].join("\n");
    expect(pullRequestUrls(text)).toEqual([]);
  });

  it("names each PR once, as the URL first wrote it", () => {
    const refs = pullRequestUrls(
      "https://github.com/acme/app/pull/1 and https://github.com/ACME/app/pull/1/commits",
    );
    expect(refs).toEqual([
      { repo: "github.com/acme/app", number: 1, url: "https://github.com/acme/app/pull/1" },
    ]);
  });
});

const call = (id: string, name: string, args: unknown): NormalizedRecord =>
  ({
    role: "assistant",
    content: null,
    tool_calls: [{ id, name, args: JSON.stringify(args) }],
    timestamp: ts,
  }) as NormalizedRecord;
const result = (id: string, content: string, ok?: boolean): NormalizedRecord =>
  ({
    role: "tool",
    tool_call_id: id,
    content,
    timestamp: ts,
    ...(ok === undefined ? {} : { ok }),
  }) as NormalizedRecord;

describe("pullRequestsInRecords", () => {
  const url = "https://github.com/acme/app/pull/412";
  const relations = (records: NormalizedRecord[]) =>
    pullRequestsInRecords(records).map((l) => l.relation);

  it("counts what a create command or tool prints as created", () => {
    expect(
      relations([
        call("c1", "Bash", { command: "git push && gh pr create --fill" }),
        result("c1", url),
      ]),
    ).toEqual(["created"]);
    expect(
      relations([call("c1", "shell", { command: ["glab", "mr", "create"] }), result("c1", url)]),
    ).toEqual(["created"]);
    expect(
      relations([
        call("c1", "mcp__github__create_pull_request", { title: "x" }),
        result("c1", `{"html_url":"${url}"}`),
      ]),
    ).toEqual(["created"]);
  });

  it("counts any other result, a failed create, or a PR that already existed as referenced", () => {
    expect(relations([call("c1", "Bash", { command: "gh pr view" }), result("c1", url)])).toEqual([
      "referenced",
    ]);
    expect(
      relations([
        call("c1", "Bash", { command: "gh pr create" }),
        result("c1", `a pull request for branch "feat-x" already exists:\n${url}`),
      ]),
    ).toEqual(["referenced"]);
    expect(
      relations([call("c1", "Bash", { command: "gh pr create" }), result("c1", url, false)]),
    ).toEqual(["referenced"]);
    // A URL in the prompt or a reply is not a tool's output.
    expect(
      pullRequestsInRecords([
        { role: "user", content: url, timestamp: ts } as NormalizedRecord,
        { role: "assistant", content: url, timestamp: ts } as NormalizedRecord,
      ]),
    ).toEqual([]);
  });

  it("looks for a create command only where a shell takes its command", () => {
    expect(relations([call("c1", "Grep", { pattern: "gh pr create" }), result("c1", url)])).toEqual(
      ["referenced"],
    );
    expect(
      relations([
        call("c1", "shell", { command: ["bash", "-lc", "gh pr create -f"] }),
        result("c1", url),
      ]),
    ).toEqual(["created"]);
    expect(
      relations([call("c1", "exec_command", { cmd: "gh pr create -f" }), result("c1", url)]),
    ).toEqual(["created"]);
    // A freeform tool's input (a patch) is not a command.
    const patch = {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "c1", name: "apply_patch", args: "+ run gh pr create -f" }],
      timestamp: ts,
    } as NormalizedRecord;
    expect(relations([patch, result("c1", url)])).toEqual(["referenced"]);
  });

  it("counts only the PR a create call made as created", () => {
    const links = (records: NormalizedRecord[]) =>
      pullRequestsInRecords(records).map((l) => [l.number, l.relation]);
    expect(
      links([
        call("c1", "mcp__github__create_pull_request", { title: "x" }),
        result(
          "c1",
          JSON.stringify({
            body: "Follow-up to https://github.com/acme/app/pull/3",
            html_url: "https://github.com/acme/app/pull/9",
          }),
        ),
      ]),
    ).toEqual([
      [3, "referenced"],
      [9, "created"],
    ]);
    expect(
      links([
        call("c1", "Bash", { command: "gh pr create --body 'see #3'" }),
        result(
          "c1",
          "Base: https://github.com/acme/app/pull/3\nhttps://github.com/acme/app/pull/9\n",
        ),
      ]),
    ).toEqual([
      [3, "referenced"],
      [9, "created"],
    ]);
  });

  it("counts a create tool's answer as created, whatever its PR's body says", () => {
    expect(
      relations([
        call("c1", "mcp__github__create_pull_request", { title: "x" }),
        result(
          "c1",
          JSON.stringify({
            body: "A pull request for this feature already exists",
            html_url: "https://github.com/acme/app/pull/9",
          }),
        ),
      ]),
    ).toEqual(["created"]);
  });

  it("takes the PR printed last as the one a create command made", () => {
    expect(
      pullRequestsInRecords([
        call("c1", "Bash", { command: "gh pr create" }),
        result(
          "c1",
          "https://github.com/acme/app/pull/9 replaces https://github.com/acme/app/pull/3\nhttps://github.com/acme/app/pull/9",
        ),
      ]).map((l) => [l.number, l.relation]),
    ).toEqual([
      [9, "created"],
      [3, "referenced"],
    ]);
    const made = (output: string) =>
      pullRequestsInRecords([call("c1", "Bash", { command: "gh pr create" }), result("c1", output)])
        .filter((l) => l.relation === "created")
        .map((l) => l.number);
    // Spelled differently the last time, and a number that starts with another.
    expect(
      made(
        "https://github.com/acme/app/pull/9 https://github.com/acme/app/pull/3 https://github.com/ACME/app/pull/9",
      ),
    ).toEqual([9]);
    expect(made("https://github.com/acme/app/pull/9\nhttps://github.com/acme/app/pull/90")).toEqual(
      [90],
    );
  });

  it("names the call that showed it and when", () => {
    expect(
      pullRequestsInRecords([call("c1", "Bash", { command: "gh pr create" }), result("c1", url)]),
    ).toEqual([
      {
        repo: "github.com/acme/app",
        number: 412,
        url,
        relation: "created",
        source: "tool_output",
        tool_call_id: "c1",
        at: ts,
      },
    ]);
  });
});

describe("mergePullRequests", () => {
  const link = (over: Partial<PullRequestLink>): PullRequestLink => ({
    repo: "github.com/acme/app",
    number: 412,
    url: "https://github.com/acme/app/pull/412",
    relation: "referenced",
    source: "tool_output",
    ...over,
  });

  it("keeps one link per PR: the strongest, the earliest time, a call id where one had it", () => {
    const merged = mergePullRequests(
      [link({ source: "agent", relation: "created", at: "2026-12-08T20:00:00Z" })],
      [link({ tool_call_id: "c1", at: "2026-12-08T19:00:00Z" }), link({ number: 7 })],
    );
    expect(merged).toEqual([
      link({
        source: "agent",
        relation: "created",
        at: "2026-12-08T19:00:00Z",
        tool_call_id: "c1",
      }),
      link({ number: 7 }),
    ]);
  });

  it("compares times as instants, not as text", () => {
    const merged = mergePullRequests([
      link({ at: "2026-12-08T19:00:00.100Z" }),
      link({ at: "2026-12-08T19:00:00Z" }),
      link({ at: "2026-12-08T20:00:00+02:00" }),
    ]);
    expect(merged[0]?.at).toBe("2026-12-08T20:00:00+02:00");
  });

  it(`keeps at most ${MAX_PULL_REQUESTS}, created ones first`, () => {
    const many = Array.from({ length: MAX_PULL_REQUESTS + 5 }, (_, i) => link({ number: i + 1 }));
    const created = link({ number: 1000, relation: "created" });
    const merged = mergePullRequests([...many, created]);
    expect(merged).toHaveLength(MAX_PULL_REQUESTS);
    expect(merged).toContainEqual(created);
  });
});
