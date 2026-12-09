import { describe, expect, it } from "vitest";
import { gitConfig } from "./git-config";

/** Each setting as `git config --list` prints it. */
const list = (text: string) =>
  gitConfig(text).map(
    (e) =>
      `${e.section}${e.subsection === undefined ? "" : `.${e.subsection}`}.${e.key}=${e.value}`,
  );

describe("gitConfig", () => {
  // Expected values are what git 2.52 reads from the same text.
  it("drops comments, but not inside quotes", () => {
    expect(list("[core]\n\tworktree = ../../sub # sub checkout\n\tbare = false;x\n")).toEqual([
      "core.worktree=../../sub",
      "core.bare=false",
    ]);
    expect(list('[core]\n\tworktree = "/srv/a # b"   ; c\n')).toEqual(["core.worktree=/srv/a # b"]);
    expect(list("# top\n; also\n[core] # c\n\tbare = true\n")).toEqual(["core.bare=true"]);
  });

  it("reads quotes, escapes and continued lines", () => {
    expect(list('[remote "o"]\n\turl = C:\\\\repos\\\\app\n\turl = "a\\"b"\n')).toEqual([
      "remote.o.url=C:\\repos\\app",
      'remote.o.url=a"b',
    ]);
    expect(list('[remote "o"]\n\turl = https://github.com/acme/\\\napp.git\n')).toEqual([
      "remote.o.url=https://github.com/acme/app.git",
    ]);
    expect(list('[core]\n\tx = a  b  \n\ty =   "  q  "  \n\tz =\n')).toEqual([
      "core.x=a  b",
      "core.y=  q  ",
      "core.z=",
    ]);
  });

  it("lowercases sections and keys but not subsections", () => {
    expect(
      list('[Core]\n\tWorkTree = x\n[remote "Origin"]\n\tURL = y\n[core ""]\n\tbare = true\n'),
    ).toEqual(["core.worktree=x", "remote.Origin.url=y", "core..bare=true"]);
    expect(list('[remote "a\\"b"]\n\turl = z\n')).toEqual(['remote.a"b.url=z']);
  });

  it("reads a setting on its section's line, CRLF lines and a byte order mark", () => {
    expect(list("[core] bare = true\n")).toEqual(["core.bare=true"]);
    expect(list("\uFEFF[core]\r\n\tbare = true\r\n\tworktree = ../a\r\n")).toEqual([
      "core.bare=true",
      "core.worktree=../a",
    ]);
  });

  it("skips a line git would refuse and reads the rest", () => {
    expect(list('[core]\n\tx = "open\n\ty = 1\n\tz = a\\q\n\tw = 2\n')).toEqual([
      "core.y=1",
      "core.w=2",
    ]);
    expect(list("[ core ]\n\ty = 1\n[core]\n\tz = 1\n")).toEqual(["core.z=1"]);
  });
});
