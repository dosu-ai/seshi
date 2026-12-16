import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { foldersOf, isIn } from "./upload";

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

  it("resolves links, so a link in the folder to a folder elsewhere is not in it", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "seshi-in-")));
    try {
      const work = join(root, "work");
      const outside = join(root, "home", "notes");
      mkdirSync(join(work, "src"), { recursive: true });
      mkdirSync(outside, { recursive: true });
      symlinkSync(outside, join(work, "notes"));
      const platform = process.platform;
      expect(isIn({ cwd: join(work, "src") }, [work], platform)).toBe(true);
      expect(isIn({ cwd: join(work, "notes") }, [work], platform)).toBe(false);
      // A folder that is gone is judged through its nearest parent that is there.
      expect(isIn({ cwd: join(work, "gone") }, [work], platform)).toBe(true);
      expect(isIn({ cwd: join(work, "notes", "gone") }, [work], platform)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("takes no session below a broken link or a link loop", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "seshi-in-")));
    try {
      const work = join(root, "work");
      mkdirSync(join(work, "src"), { recursive: true });
      symlinkSync(join(root, "elsewhere", "gone"), join(work, "out"));
      symlinkSync(join("src", "gone"), join(work, "inner"));
      // Its `..` would be read after `in2`, a link to elsewhere: not back in the folder.
      mkdirSync(join(root, "elsewhere", "deep"), { recursive: true });
      symlinkSync(join(root, "elsewhere", "deep"), join(work, "in2"));
      symlinkSync(join("in2", "..", "gone"), join(work, "tricky"));
      symlinkSync(join(work, "b"), join(work, "a"));
      symlinkSync(join(work, "a"), join(work, "b"));
      const platform = process.platform;
      expect(isIn({ cwd: join(work, "out", "sub") }, [work], platform)).toBe(false);
      expect(isIn({ cwd: join(work, "tricky", "sub") }, [work], platform)).toBe(false);
      // Even one that pointed inside: where a broken link led can't be told for sure.
      expect(isIn({ cwd: join(work, "inner", "sub") }, [work], platform)).toBe(false);
      expect(isIn({ cwd: join(work, "a") }, [work], platform)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolves a folder that is gone through a link above it", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "seshi-in-")));
    try {
      mkdirSync(join(root, "real"));
      symlinkSync(join(root, "real"), join(root, "linked"));
      const folder = join(root, "linked", "gone");
      expect(foldersOf(folder, root)).toEqual([folder, join(root, "real", "gone")]);
      const platform = process.platform;
      expect(isIn({ cwd: join(folder, "app") }, foldersOf(folder, root), platform)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
