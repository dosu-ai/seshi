import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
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
  isOurSkill,
  planSkill,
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

      it("plans nothing for the skill when the skills folder cannot be searched or written", () => {
        const note = skipped(dir).replace("was not added", "is not added");
        expect(locked(0o000, [dir], () => planSkill(dir, ["seshi"]))).toEqual({
          files: [],
          notes: [note],
        });
        // Readable but write-protected (e.g. a 0o555 read-only mount), even with a legacy skill:
        // plan matches install by skipping both the new write and legacy removal.
        writeOld(`${SKILL_MARKER}\n`);
        expect(locked(0o555, [dir], () => planSkill(dir, ["seshi"]))).toEqual({
          files: [],
          notes: [note],
        });
        expect(locked(0o555, [dir], () => installSkill(dir, ["seshi"]))).toEqual({
          changed: [],
          notes: [skipped(dir)],
        });
        // Missing skills folder under a write-protected parent also plans nothing.
        const nested = join(dir, "skills");
        expect(locked(0o555, [dir], () => planSkill(nested, ["seshi"]))).toEqual({
          files: [],
          notes: [skipped(nested).replace("was not added", "is not added")],
        });
      });

      it("plans the new skill when the one under its old name cannot be read or removed", () => {
        writeOld(`${SKILL_MARKER}\n`);
        const note = `${old()}, the skill's old name, cannot be removed (EACCES)`;
        for (const mode of [0o000, 0o555]) {
          const plan = locked(mode, [join(dir, "seshi")], () => planSkill(dir, ["seshi"]));
          expect(plan.files.map((f) => [f.path, f.action])).toEqual([[skillFile(dir), "create"]]);
          expect(plan.notes).toEqual([note]);
        }
        expect(locked(0o000, [join(dir, "seshi")], () => installSkill(dir, ["seshi"]))).toEqual({
          changed: [skillFile(dir)],
          notes: [note],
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

  it("keeps a file someone put beside its old skill, on install and on uninstall", () => {
    writeOld(`${SKILL_MARKER}\n`);
    writeFileSync(join(dir, "seshi", "notes.md"), "mine\n");
    installSkill(dir, ["seshi"]);
    expect(existsSync(old())).toBe(false);
    expect(readFileSync(join(dir, "seshi", "notes.md"), "utf8")).toBe("mine\n");

    writeOld(`${SKILL_MARKER}\n`);
    mkdirSync(join(dir, "seshi", "refs"));
    writeFileSync(join(dir, "seshi", "refs", "a.md"), "a\n");
    expect(removeSkill(dir)).toEqual({ changed: [skillFile(dir), old()], notes: [] });
    expect(readdirSync(join(dir, "seshi")).sort()).toEqual(["notes.md", "refs"]);
    expect(readFileSync(join(dir, "seshi", "refs", "a.md"), "utf8")).toBe("a\n");
  });

  it("leaves a skill that is already current as it is, file and time", () => {
    installSkill(dir, ["seshi"]);
    const before = statSync(skillFile(dir));
    expect(installSkill(dir, ["seshi"])).toEqual({ changed: [], notes: [] });
    const after = statSync(skillFile(dir));
    expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);
    expect(installSkill(dir, ["/opt/seshi"]).changed).toEqual([skillFile(dir)]);
  });

  it("keeps a file someone put beside its skill on uninstall", () => {
    installSkill(dir, ["seshi"]);
    writeFileSync(join(dir, "session-capture", "extra.md"), "mine\n");
    expect(removeSkill(dir)).toEqual({ changed: [skillFile(dir)], notes: [] });
    expect(existsSync(skillFile(dir))).toBe(false);
    expect(readdirSync(join(dir, "session-capture"))).toEqual(["extra.md"]);
  });
});

describe("a skill folder that is a link", () => {
  let dir: string;
  let shared: string;
  const marked = `${SKILL_MARKER}\n`;
  const sharedSkill = () => join(shared, "SKILL.md");
  /** Link `name` in the skills folder to the shared folder: a junction on Windows, as a user
   * without the right to make symlinks would. */
  const link = (name: string) =>
    symlinkSync(shared, join(dir, name), process.platform === "win32" ? "junction" : "dir");
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "seshi-skill-link-"));
    shared = mkdtempSync(join(tmpdir(), "seshi-skill-shared-"));
    writeFileSync(sharedSkill(), marked);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(shared, { recursive: true, force: true });
  });

  it("under the old name goes as a link, in a plan, on install and on uninstall", () => {
    link("seshi");
    const old = join(dir, "seshi", "SKILL.md");
    expect(isOurSkill(old)).toBe(true);
    expect(planSkill(dir, ["seshi"]).files.map((f) => [f.path, f.action])).toEqual([
      [skillFile(dir), "create"],
      [old, "remove"],
    ]);
    expect(installSkill(dir, ["seshi"])).toEqual({
      changed: [skillFile(dir)],
      notes: [`removed ${old}, the skill's old name`],
    });
    expect(readdirSync(dir)).toEqual(["session-capture"]);
    expect(readFileSync(sharedSkill(), "utf8")).toBe(marked);

    link("seshi");
    expect(removeSkill(dir)).toEqual({ changed: [skillFile(dir), old], notes: [] });
    expect(readdirSync(dir)).toEqual([]);
    expect(readFileSync(sharedSkill(), "utf8")).toBe(marked);
  });

  it("under the new name is never written through, and goes as a link on uninstall", () => {
    link("session-capture");
    const note = `${skillFile(dir)} is a link or in a linked folder, so it is left as it is`;
    expect(planSkill(dir, ["seshi"])).toEqual({ files: [], notes: [note] });
    expect(installSkill(dir, ["seshi"])).toEqual({
      changed: [],
      notes: [note.replace("it is left", "it was left")],
    });
    expect(readdirSync(shared)).toEqual(["SKILL.md"]);
    expect(readFileSync(sharedSkill(), "utf8")).toBe(marked);
    expect(removeSkill(dir)).toEqual({ changed: [skillFile(dir)], notes: [] });
    expect(readdirSync(dir)).toEqual([]);
    expect(readFileSync(sharedSkill(), "utf8")).toBe(marked);
  });

  it("to someone else's skill stays on uninstall", () => {
    writeFileSync(sharedSkill(), "my own\n");
    link("session-capture");
    expect(removeSkill(dir)).toEqual({ changed: [], notes: [] });
    expect(lstatSync(join(dir, "session-capture")).isSymbolicLink()).toBe(true);
    expect(readFileSync(sharedSkill(), "utf8")).toBe("my own\n");
  });

  it("skips a cyclic symlink skill folder without throwing ELOOP", () => {
    if (process.platform === "win32") return;
    const cycle = join(dir, "seshi");
    symlinkSync(cycle, cycle);
    const old = join(cycle, "SKILL.md");
    expect(isOurSkill(old)).toBe(false);
    expect(planSkill(dir, ["seshi"]).files.map((f) => [f.path, f.action])).toEqual([
      [skillFile(dir), "create"],
    ]);
    expect(installSkill(dir, ["seshi"])).toEqual({ changed: [skillFile(dir)], notes: [] });
    expect(removeSkill(dir)).toEqual({ changed: [skillFile(dir)], notes: [] });
    expect(lstatSync(cycle).isSymbolicLink()).toBe(true);

    const current = join(dir, "session-capture");
    symlinkSync(current, current);
    expect(planSkill(dir, ["seshi"]).notes).toEqual([
      `${skillFile(dir)} is a link or in a linked folder, so it is left as it is`,
    ]);
    expect(removeSkill(dir)).toEqual({ changed: [], notes: [] });
    expect(lstatSync(current).isSymbolicLink()).toBe(true);
  });
});

describe("planning the skill", () => {
  let dir: string;
  const old = () => join(dir, "seshi", "SKILL.md");
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "seshi-skill-plan-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const actions = (plan: { files: { path: string; action: string }[] }) =>
    plan.files.map(({ path, action }) => [path, action]);

  it("says what install would write and remove, writing nothing", () => {
    mkdirSync(join(dir, "seshi"));
    writeFileSync(old(), `${SKILL_MARKER}\n`);
    writeFileSync(join(dir, "seshi", "notes.md"), "mine\n");
    expect(actions(planSkill(dir, ["seshi"]))).toEqual([
      [skillFile(dir), "create"],
      [old(), "remove"],
    ]);
    expect(existsSync(skillFile(dir))).toBe(false);
    expect(existsSync(old())).toBe(true);

    installSkill(dir, ["seshi"]);
    expect(actions(planSkill(dir, ["seshi"]))).toEqual([[skillFile(dir), "unchanged"]]);
    expect(actions(planSkill(dir, ["/opt/seshi"]))).toEqual([[skillFile(dir), "modify"]]);
  });

  it("names someone else's skill and plans nothing for it", () => {
    mkdirSync(join(dir, "session-capture"));
    writeFileSync(skillFile(dir), "my own\n");
    mkdirSync(join(dir, "seshi"));
    writeFileSync(old(), `${SKILL_MARKER}\n`);
    expect(planSkill(dir, ["seshi"])).toEqual({
      files: [],
      notes: [`${skillFile(dir)} is someone else's skill, so it is left as it is`],
    });
  });

  it("leaves someone else's skill under the old name out", () => {
    mkdirSync(join(dir, "seshi"));
    writeFileSync(old(), "my own seshi skill\n");
    expect(actions(planSkill(dir, ["seshi"]))).toEqual([[skillFile(dir), "create"]]);
  });
});
