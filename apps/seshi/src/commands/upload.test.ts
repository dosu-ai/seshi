import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { foldersOf, isIn } from "@seshi/capture";
import { describe, expect, it } from "vitest";

/** Folders as recorded, none resolved: the path rules alone, the same on any machine. */
const asRecorded = (folder: string) => folder;

/** A directory link that needs no admin rights on Windows (a junction there). */
function dirLink(target: string, link: string): void {
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
}

function inTempFolder(test: (root: string) => void): void {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "seshi-in-")));
  try {
    test(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("upload --in", () => {
  it.skipIf(process.platform === "win32")(
    "does not broaden a literal backslash root to its sibling",
    () => {
      inTempFolder((root) => {
        const plain = join(root, "repo");
        mkdirSync(plain);
        mkdirSync(`${plain}\\`);
        const roots = foldersOf(`${plain}\\`, root);
        expect(roots).toEqual([]);
        expect(isIn({ cwd: join(plain, "outside") }, roots, process.platform)).toBe(false);
      });
    },
  );

  it("never resolves transcript folders relative to the uploader", () => {
    const roots = foldersOf(".", process.cwd());
    for (const cwd of [".", "app", "unknown/folder", "C:\\work\\other"]) {
      expect(isIn({ cwd }, roots, "linux", asRecorded)).toBe(false);
    }
    expect(
      isIn({ cwd: process.cwd(), folders: ["relative"] }, roots, process.platform, asRecorded),
    ).toBe(false);
    expect(isIn({ cwd: "/work/repo" }, ["C:\\work"], "win32", asRecorded)).toBe(false);
    expect(isIn({ cwd: process.cwd() }, roots, process.platform)).toBe(true);
  });

  it("takes a session only when every folder it was in is inside the folder", () => {
    const takes = (session: { cwd?: string; folders?: string[] }) =>
      isIn(session, ["/repo"], "linux", asRecorded);
    expect(takes({ cwd: "/repo/app" })).toBe(true);
    expect(takes({ cwd: "/repo/app", folders: ["/repo/lib"] })).toBe(true);
    // It ended in /repo, but it also worked in /home/alice/notes.
    expect(takes({ cwd: "/repo/app", folders: ["/home/alice/notes"] })).toBe(false);
    expect(takes({ cwd: "/home/alice", folders: ["/repo/app"] })).toBe(false);
    expect(takes({})).toBe(false);
  });

  it("takes no folder with a `..` after a name, and matches whole folder names", () => {
    expect(isIn({ cwd: "/repo/app/../../other" }, ["/repo"], "linux", asRecorded)).toBe(false);
    // Tidied, this is /repo/lib; if /repo/app is a link, it is somewhere else.
    expect(isIn({ cwd: "/repo/app/../lib" }, ["/repo"], "linux", asRecorded)).toBe(false);
    expect(isIn({ cwd: "/repo/./app/" }, ["/repo"], "linux", asRecorded)).toBe(true);
    expect(isIn({ cwd: "/repository" }, ["/repo"], "linux", asRecorded)).toBe(false);
    // On Linux and macOS, `repo\` is a folder beside /repo, not /repo.
    expect(isIn({ cwd: "/repo\\" }, ["/repo"], "linux", asRecorded)).toBe(false);
    expect(isIn({ cwd: "/repo\\/" }, ["/repo"], "linux", asRecorded)).toBe(false);
    expect(isIn({ cwd: "/repo/app\\" }, ["/repo"], "linux", asRecorded)).toBe(true);
    expect(isIn({ cwd: "/other" }, ["/repo", "/other"], "linux", asRecorded)).toBe(true);
  });

  it("compares Windows folders as Windows does", () => {
    const takes = (cwd: string) => isIn({ cwd }, ["C:\\work\\Repo"], "win32", asRecorded);
    expect(takes("c:\\work\\repo\\app")).toBe(true);
    expect(takes("C:/work/Repo/app")).toBe(true);
    expect(takes("C:\\work\\Repo\\app\\..\\..\\other")).toBe(false);
    expect(takes("C:\\work\\Repo\\app\\..\\lib")).toBe(false);
    expect(takes("C:\\work\\Repository")).toBe(false);
  });

  it("resolves links, so a link in the folder to a folder elsewhere is not in it", () => {
    inTempFolder((root) => {
      const work = join(root, "work");
      const outside = join(root, "home", "notes");
      mkdirSync(join(work, "src"), { recursive: true });
      mkdirSync(outside, { recursive: true });
      dirLink(outside, join(work, "notes"));
      const platform = process.platform;
      expect(isIn({ cwd: join(work, "src") }, [work], platform)).toBe(true);
      expect(isIn({ cwd: join(work, "notes") }, [work], platform)).toBe(false);
      // A folder that is gone is judged through its nearest parent that is there.
      expect(isIn({ cwd: join(work, "gone") }, [work], platform)).toBe(true);
      expect(isIn({ cwd: join(work, "notes", "gone") }, [work], platform)).toBe(false);
    });
  });

  // Not on Windows, where a folder's mode doesn't stop it being read.
  it.skipIf(process.platform === "win32")("takes no session below a folder it can't read", () => {
    inTempFolder((root) => {
      const work = join(root, "work");
      const outside = join(root, "elsewhere");
      mkdirSync(join(work, "locked"), { recursive: true });
      mkdirSync(outside);
      symlinkSync(outside, join(work, "locked", "link"));
      chmodSync(join(work, "locked"), 0o000);
      try {
        // Through the link it is elsewhere; unread, it would pass as inside.
        const cwd = join(work, "locked", "link", "sub");
        expect(isIn({ cwd }, [work], process.platform)).toBe(false);
      } finally {
        chmodSync(join(work, "locked"), 0o755);
      }
    });
  });

  it("resolves a folder that is gone through a link above it", () => {
    inTempFolder((root) => {
      mkdirSync(join(root, "real"));
      dirLink(join(root, "real"), join(root, "linked"));
      const folder = join(root, "linked", "gone");
      expect(foldersOf(folder, root)).toEqual([folder, join(root, "real", "gone")]);
      const platform = process.platform;
      expect(isIn({ cwd: join(folder, "app") }, foldersOf(folder, root), platform)).toBe(true);
    });
  });

  // Not on Windows: a junction can't point somewhere relative, and a symbolic link there takes
  // admin rights.
  it.skipIf(process.platform === "win32")(
    "takes no session below a broken link or a link loop",
    () => {
      inTempFolder((root) => {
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
      });
    },
  );
});
