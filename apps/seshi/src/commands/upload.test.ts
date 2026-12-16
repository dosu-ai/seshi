import { describe, expect, it } from "vitest";
import { isIn } from "./upload";

describe("upload --in", () => {
  it("takes a session only when every folder it was in is inside the folder", () => {
    const repo = ["/repo"];
    expect(isIn({ cwd: "/repo/app" }, repo, "linux")).toBe(true);
    expect(isIn({ cwd: "/repo/app", folders: ["/repo/lib"] }, repo, "linux")).toBe(true);
    // It ended in /repo, but it also worked in /home/alice/notes.
    expect(isIn({ cwd: "/repo/app", folders: ["/home/alice/notes"] }, repo, "linux")).toBe(false);
    expect(isIn({ cwd: "/home/alice", folders: ["/repo/app"] }, repo, "linux")).toBe(false);
    expect(isIn({}, repo, "linux")).toBe(false);
  });

  it("normalizes each folder, and matches whole folder names", () => {
    expect(isIn({ cwd: "/repo/app/../../other" }, ["/repo"], "linux")).toBe(false);
    expect(isIn({ cwd: "/repository" }, ["/repo"], "linux")).toBe(false);
    expect(isIn({ cwd: "/other" }, ["/repo", "/other"], "linux")).toBe(true);
  });
});
