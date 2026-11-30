import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CAPTURE_COMMAND,
  captureCommandPrompt,
  captureSkill,
  installSkill,
  removeSkill,
  SKILL_MARKER,
  skillFile,
  skillStatus,
} from "./index";

describe("the session-capture command", () => {
  it("is generic, not seshi's name", () => {
    expect(CAPTURE_COMMAND).toBe("session-capture");
    expect(captureSkill(["seshi"])).toMatch(/^---\nname: session-capture\n/);
  });

  it("shares and unshares this session with the command it was installed with", () => {
    const skill = captureSkill(["/opt/seshi/bin/seshi"]);
    expect(skill).toContain("run `/opt/seshi/bin/seshi share --session --agent <agent>`");
    expect(skill).toContain("run `/opt/seshi/bin/seshi unshare --session --agent <agent>`");
    expect(skill).toMatch(/^description: .*share it with the team/m);
  });

  it("reads /session-capture and $session-capture (and the old name) alone in the prompt", () => {
    expect(captureCommandPrompt("/session-capture off")).toBe("off");
    expect(captureCommandPrompt("$session-capture On!")).toBe("on");
    expect(captureCommandPrompt("/session-capture")).toBe("status");
    expect(captureCommandPrompt("/session-capture capture off")).toBe("off");
    expect(captureCommandPrompt("/seshi off")).toBe("off");
    expect(captureCommandPrompt("/session-capture pause")).toBeUndefined();
    expect(captureCommandPrompt("/session-capture share")).toBe("share");
    expect(captureCommandPrompt("$session-capture Unshare.")).toBe("unshare");
    // `capture` goes only with off, on and status, as in `seshi capture off`.
    expect(captureCommandPrompt("/session-capture capture share")).toBeUndefined();
    expect(captureCommandPrompt("/session-capture share it with bob")).toBeUndefined();
  });
});

describe("the skill on disk", () => {
  let dir: string;
  const old = () => join(dir, "seshi", "SKILL.md");
  const writeOld = (text: string) => {
    mkdirSync(join(dir, "seshi"), { recursive: true });
    writeFileSync(old(), text);
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "seshi-skill-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("replaces seshi's skill under its old name with the new one", () => {
    writeOld(`---\nname: seshi\n---\n${SKILL_MARKER}\n`);
    const report = installSkill(dir, ["seshi"]);
    expect(report.changed).toEqual([skillFile(dir)]);
    expect(report.notes).toEqual([`removed ${old()}, the skill's old name`]);
    expect(existsSync(join(dir, "seshi"))).toBe(false);
    expect(readFileSync(join(dir, "session-capture", "SKILL.md"), "utf8")).toBe(
      captureSkill(["seshi"]),
    );
  });

  it("leaves someone else's skill under either name", () => {
    writeOld("my own seshi skill\n");
    mkdirSync(join(dir, "session-capture"));
    writeFileSync(skillFile(dir), "my own\n");
    const report = installSkill(dir, ["seshi"]);
    expect(report.changed).toEqual([]);
    expect(report.notes).toHaveLength(1);
    expect(removeSkill(dir)).toEqual({ changed: [], notes: [] });
    expect(readFileSync(old(), "utf8")).toBe("my own seshi skill\n");
    expect(readFileSync(skillFile(dir), "utf8")).toBe("my own\n");

    // Its own old skill stays too while the new name is someone else's: no command is lost.
    writeOld(`${SKILL_MARKER}\n`);
    installSkill(dir, ["seshi"]);
    expect(existsSync(old())).toBe(true);
  });

  // A folder seshi may not change, as a read-only mount (Docker Sandboxes' shared skills store)
  // is. root reads and writes through any mode, so these need an ordinary user.
  describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "in a folder seshi cannot change",
    () => {
      /** Run `body` with each folder at `mode`, then give them back to their owner. */
      const locked = <T>(mode: number, folders: string[], body: () => T): T => {
        for (const folder of folders) chmodSync(folder, mode);
        try {
          return body();
        } finally {
          for (const folder of folders.toReversed()) chmodSync(folder, 0o755);
        }
      };
      const skipped = (folder: string) =>
        `${folder} cannot be written (EACCES), so the session-capture skill was not added there; capture works without it`;

      it("goes on without the skill when the skills folder cannot be written", () => {
        const report = locked(0o555, [dir], () => installSkill(dir, ["seshi"]));
        expect(report).toEqual({ changed: [], notes: [skipped(dir)] });
        expect(existsSync(skillFile(dir))).toBe(false);
      });

      it("goes on without the skill when the skills folder is missing and cannot be made", () => {
        const skills = join(dir, "skills");
        const report = locked(0o555, [dir], () => installSkill(skills, ["seshi"]));
        expect(report).toEqual({ changed: [], notes: [skipped(skills)] });
        expect(existsSync(skills)).toBe(false);
      });

      it("goes on without the skill when the skills folder cannot be searched", () => {
        const report = locked(0o000, [dir], () => installSkill(dir, ["seshi"]));
        expect(report).toEqual({ changed: [], notes: [skipped(dir)] });
      });

      it("keeps the new skill when the one under its old name cannot be removed", () => {
        writeOld(`${SKILL_MARKER}\n`);
        const report = locked(0o555, [join(dir, "seshi")], () => installSkill(dir, ["seshi"]));
        expect(report).toEqual({
          changed: [skillFile(dir)],
          notes: [`${old()}, the skill's old name, cannot be removed (EACCES)`],
        });
        expect(readFileSync(skillFile(dir), "utf8")).toBe(captureSkill(["seshi"]));
        expect(existsSync(old())).toBe(true);
      });

      it("leaves its skill on uninstall, with a note", () => {
        installSkill(dir, ["seshi"]);
        const folder = join(dir, "session-capture");
        expect(locked(0o555, [dir, folder], () => removeSkill(dir))).toEqual({
          changed: [],
          notes: [`${folder} cannot be changed (EACCES), so seshi's skill there, if any, was left`],
        });
        expect(locked(0o000, [dir], () => removeSkill(dir)).notes).toEqual([
          `${folder} cannot be changed (EACCES), so seshi's skill there, if any, was left`,
          `${join(dir, "seshi")} cannot be changed (EACCES), so seshi's skill there, if any, was left`,
        ]);
        expect(existsSync(skillFile(dir))).toBe(true);
      });

      it("says the skill went when only its empty folder is left", () => {
        installSkill(dir, ["seshi"]);
        const folder = join(dir, "session-capture");
        expect(locked(0o555, [dir], () => removeSkill(dir))).toEqual({
          changed: [skillFile(dir)],
          notes: [`${folder} cannot be removed (EACCES), so it was left, without the skill`],
        });
        expect(existsSync(folder)).toBe(true);
        expect(existsSync(skillFile(dir))).toBe(false);
      });

      it("still removes the skill under its old name when the new one cannot be removed", () => {
        installSkill(dir, ["seshi"]);
        writeOld(`${SKILL_MARKER}\n`);
        const folder = join(dir, "session-capture");
        expect(locked(0o555, [folder], () => removeSkill(dir))).toEqual({
          changed: [old()],
          notes: [`${folder} cannot be changed (EACCES), so seshi's skill there, if any, was left`],
        });
        expect(existsSync(join(dir, "seshi"))).toBe(false);
        expect(existsSync(skillFile(dir))).toBe(true);
      });

      it("reports the skill as unknown when the skills folder cannot be read", () => {
        installSkill(dir, ["seshi"]);
        expect(skillStatus(dir)).toEqual({
          file: { path: skillFile(dir), present: true, ours: true },
          notes: [],
        });
        expect(locked(0o000, [dir], () => skillStatus(dir))).toEqual({
          file: { path: skillFile(dir), present: false, ours: false },
          notes: [
            `${dir} cannot be read (EACCES), so whether the session-capture skill is there is not known`,
          ],
        });
      });

      it("still fails on any other fault", () => {
        const file = join(dir, "not-a-folder");
        writeFileSync(file, "");
        expect(() => installSkill(file, ["seshi"])).toThrow(/ENOTDIR/);
        expect(() => removeSkill(file)).toThrow(/ENOTDIR/);
      });

      it("removes neither name when the old one fails on any other fault", () => {
        const skills = join(dir, "skills");
        installSkill(skills, ["seshi"]);
        writeFileSync(join(skills, "seshi"), "a file where the old skill's folder was");
        expect(() => removeSkill(skills)).toThrow(/ENOTDIR/);
        expect(existsSync(join(skills, "session-capture", "SKILL.md"))).toBe(true);
      });
    },
  );

  // A skills folder that is a link (to a shared store, say) goes as a link: what it points to stays.
  it.skipIf(process.platform === "win32")(
    "removes a linked skill folder, not what it links to",
    () => {
      const store = mkdtempSync(join(tmpdir(), "seshi-store-"));
      try {
        for (const name of ["new", "old"]) {
          mkdirSync(join(store, name));
          writeFileSync(join(store, name, "SKILL.md"), `${SKILL_MARKER}\n`);
        }
        symlinkSync(join(store, "old"), join(dir, "seshi"));
        expect(installSkill(dir, ["seshi"]).notes).toEqual([
          `removed ${old()}, the skill's old name`,
        ]);
        expect(existsSync(join(dir, "seshi"))).toBe(false);
        expect(readFileSync(join(store, "old", "SKILL.md"), "utf8")).toBe(`${SKILL_MARKER}\n`);

        rmSync(join(dir, "session-capture"), { recursive: true });
        symlinkSync(join(store, "new"), join(dir, "session-capture"));
        expect(removeSkill(dir)).toEqual({ changed: [skillFile(dir)], notes: [] });
        expect(existsSync(join(dir, "session-capture"))).toBe(false);
        expect(readFileSync(join(store, "new", "SKILL.md"), "utf8")).toBe(`${SKILL_MARKER}\n`);
      } finally {
        rmSync(store, { recursive: true, force: true });
      }
    },
  );

  it("removes its skill under both names on uninstall", () => {
    installSkill(dir, ["seshi"]);
    writeOld(`${SKILL_MARKER}\n`);
    expect(removeSkill(dir)).toEqual({ changed: [skillFile(dir), old()], notes: [] });
    expect(existsSync(join(dir, "session-capture"))).toBe(false);
    expect(existsSync(join(dir, "seshi"))).toBe(false);
    expect(removeSkill(dir)).toEqual({ changed: [], notes: [] });
  });
});
