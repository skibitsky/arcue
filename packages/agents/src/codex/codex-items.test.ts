import { describe, expect, it } from "vitest";
import { chatItemOf, unwrapShell } from "./codex-items";

const checkScript = [
  "cd /private/tmp/striker.uE4i1J; cat >check.py <<'PY'",
  "import bpy",
  "D=bpy.data",
  "for o in D.objects:",
  "    if o.type != 'ARMATURE':",
  "        print('skip', o.name)",
  "PY",
  "blender -b --factory-startup -P check.py",
].join("\n");

/** The command as Codex shows it: `shlex::try_join` of the shell's arguments, a word quoted in several pieces. */
const checkCommand = [
  `/bin/zsh -lc "cd /private/tmp/striker.uE4i1J; cat >check.py <<'PY'`,
  "import bpy",
  "D=bpy.data",
  "for o in D.objects:",
  `    if o.type "'!= '"'ARMATURE':`,
  "        print('skip', o.name)",
  "PY",
  `blender -b --factory-startup -P check.py"`,
].join("\n");

describe("unwrapShell", () => {
  it("shows the command a login shell runs, and anything else as it is", () => {
    expect(unwrapShell("/bin/zsh -lc 'blender -b Hero.blend'")).toBe("blender -b Hero.blend");
    expect(unwrapShell(`bash -lc 'echo '\\''hi'\\'''`)).toBe("echo 'hi'");
    expect(unwrapShell("/bin/zsh -lc 'a'; rm -rf ~; echo 'b'")).toBe("/bin/zsh -lc 'a'; rm -rf ~; echo 'b'");
    expect(unwrapShell("make build")).toBe("make build");
  });

  it("reads a script that Codex quoted in several pieces back as one word", () => {
    expect(unwrapShell(checkCommand)).toBe(checkScript);
    expect(unwrapShell(`/bin/zsh -lc "cat >fix.py <<'PY'\nprint(\\"ready"'!")\nPY\npython3 fix.py'`)).toBe(
      `cat >fix.py <<'PY'\nprint("ready!")\nPY\npython3 fix.py`,
    );
    expect(unwrapShell(String.raw`/bin/bash -lc "printf \"%s\\n\" \""'$HOME" ''^x'`)).toBe(
      String.raw`printf "%s\n" "$HOME" ^x`,
    );
    expect(
      unwrapShell(String.raw`/bin/zsh -lc "cd /tmp/s; sed -i '' 's/j.elems\\[2:\\]/j.elems[-3:]/' check.py"`),
    ).toBe(String.raw`cd /tmp/s; sed -i '' 's/j.elems\[2:\]/j.elems[-3:]/' check.py`);
    expect(unwrapShell(`/bin/zsh -lc "echo 'é ü'"`)).toBe("echo 'é ü'");
    expect(unwrapShell("/bin/zsh -lc ''")).toBe("");
  });

  it("leaves a command as it is when it is more than a shell and its script", () => {
    for (const command of [
      `/bin/zsh -lc 'echo hi`,
      `/bin/zsh -lc "echo hi`,
      `/bin/zsh -lc 'echo hi' extra`,
      `/bin/zsh -lc 'echo hi' > out.txt`,
      `/bin/zsh -lc 'echo hi' && rm -rf ~`,
      `/bin/zsh -lc 'echo hi'\nrm -rf ~`,
      `/bin/zsh -lc $SCRIPT`,
      `/bin/zsh -lc 'a'"$(rm -rf ~)"`,
      `/bin/zsh -x 'echo hi'`,
      `/bin/zsh -lc`,
      `node -e 'console.log(1)'`,
    ]) {
      expect(unwrapShell(command)).toBe(command);
    }
  });

  it("shows the script PowerShell runs on Windows, past its options", () => {
    expect(unwrapShell("powershell.exe -NoProfile -Command 'blender -b hero.blend'")).toBe("blender -b hero.blend");
    expect(unwrapShell("pwsh -NoLogo -NonInteractive -ExecutionPolicy Bypass -c 'npm test'")).toBe("npm test");
    expect(
      unwrapShell(String.raw`"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\PowerShell.exe" -noprofile -command dir`),
    ).toBe("dir");
    expect(
      unwrapShell(
        String.raw`"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command "Get-Content 'notes.txt'; Write-Host \"done"'!"'`,
      ),
    ).toBe(`Get-Content 'notes.txt'; Write-Host "done!"`);
    expect(unwrapShell("powershell.exe -Command 'a'; rm -rf ~; echo 'b'")).toBe(
      "powershell.exe -Command 'a'; rm -rf ~; echo 'b'",
    );
    expect(unwrapShell("powershell.exe -ExecutionPolicy -Command 'a'")).toBe(
      "powershell.exe -ExecutionPolicy -Command 'a'",
    );
  });
});

function commandStep(command: string) {
  const item = chatItemOf({
    type: "commandExecution",
    id: "c1",
    command,
    status: "completed",
    commandActions: [{ type: "unknown" }],
  });
  return item?.kind === "step" ? item : null;
}

function titleOf(command: string): string | undefined {
  return commandStep(command)?.title;
}

/** A script as a login shell runs it, quoted as POSIX allows, which is not always the way Codex quotes it. */
function zsh(script: string): string {
  return `/bin/zsh -lc '${script.replaceAll("'", `'\\''`)}'`;
}

describe("command titles", () => {
  it("names what a command did for a person, never the command or a heredoc's text", () => {
    expect(commandStep(checkCommand)).toMatchObject({ title: "Worked in Blender", detail: checkScript });
    expect(
      titleOf(
        String.raw`/bin/zsh -lc "cd /private/tmp/striker.uE4i1J; sed -i '' 's/j.elems\\[2:\\]/j.elems[-3:]/' check.py; blender -b --factory-startup -P check.py"`,
      ),
    ).toBe("Worked in Blender");
    expect(titleOf(`/bin/zsh -lc 'cd /private/tmp/x; cp fixed.fbx "/Users/me/Game Assets/stone-striker.fbx"'`)).toBe(
      "Ran a command",
    );
    expect(
      titleOf(
        `/bin/zsh -lc "grep -inE 'arcue|blender' ~/.codex/memories/MEMORY.md; cat '/Users/me/.codex/skills/arcue-app/SKILL.md'; pwd; ls; which blender"`,
      ),
    ).toBe("Ran a command");
    expect(
      titleOf(
        `/bin/zsh -lc "cat '/Users/me/.codex/skills/arcue-app/references/blender.md'; ls; blender -v; shasum -a 256 hero.fbx; mktemp -d"`,
      ),
    ).toBe("Ran a command");
  });

  it("names the script a command wrote and then ran", () => {
    const command = [
      `/bin/zsh -lc "cat >measure.py <<'PY'`,
      "import sys",
      `print(sys.argv[1] "'!= '"'x')`,
      "PY",
      `python3 measure.py Hero.fbx"`,
    ].join("\n");
    expect(commandStep(command)).toMatchObject({
      title: "Ran measure.py",
      detail: "cat >measure.py <<'PY'\nimport sys\nprint(sys.argv[1] != 'x')\nPY\npython3 measure.py Hero.fbx",
    });
    const inline = [
      `/bin/zsh -lc "python3 - <<'PY'`,
      `print('blender -b hero.blend"'!'"')`,
      "arcue open hero.fbx",
      `PY"`,
    ];
    expect(titleOf(inline.join("\n"))).toBe("Ran a script");
    expect(titleOf(zsh(`python3 -c "import bpy; D=bpy.data; print(D.objects != None)"`))).toBe("Ran a script");
    expect(titleOf(zsh("sudo env PYTHONPATH=. python3.11 -u tools/measure.py"))).toBe("Ran measure.py");
    expect(titleOf(zsh("python3 -m http.server"))).toBe("Ran a script");
  });

  it("says a command worked in Blender or used Arcue when any of its commands did, past lookups", () => {
    expect(titleOf(zsh("ARCUE_VIEW=x arcue screenshot --out shot.png && blender --version"))).toBe("Used Arcue");
    expect(titleOf(zsh("arcue open hero.fbx; blender -b hero.blend -P fix.py"))).toBe("Worked in Blender");
    expect(
      titleOf(
        zsh(`cd "/tmp/a b" && /Applications/Blender.app/Contents/MacOS/Blender -b hero.blend -P fix.py 2>&1 | tail -5`),
      ),
    ).toBe("Worked in Blender");
    expect(titleOf(zsh(`for f in *.blend; do blender -b "$f" -P fix.py; done`))).toBe("Worked in Blender");
    expect(titleOf(zsh("arcue --help; blender --version 2>&1 | head -1"))).toBe("Ran a command");
    expect(titleOf(zsh("which blender; command -v arcue"))).toBe("Ran a command");
  });

  it("finds Blender at a Windows path in a PowerShell script", () => {
    const powershell = String.raw`"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command`;
    expect(titleOf(String.raw`${powershell} "C:\\Tools\\Blender\\blender.exe -b hero.blend -P fix.py"`)).toBe(
      "Worked in Blender",
    );
    expect(
      titleOf(
        String.raw`${powershell} "& 'C:\\Program Files\\Blender Foundation\\Blender 4.2\\blender.exe' -b hero.blend"`,
      ),
    ).toBe("Worked in Blender");
    expect(
      titleOf(
        String.raw`${powershell} "& 'C:\\Program Files\\Blender Foundation\\Blender 4.2\\blender.exe' --version"`,
      ),
    ).toBe("Ran a command");
  });

  it("reads no program from quotes, comments or heredoc bodies", () => {
    expect(titleOf(zsh("echo 'unclosed; blender -b hero.blend"))).toBe("Ran a command");
    expect(titleOf(zsh('echo "blender -b hero.blend; arcue open"'))).toBe("Ran a command");
    expect(titleOf(zsh("# blender -b hero.blend next\nls -la"))).toBe("Ran a command");
    expect(titleOf(zsh("cat <<-EOF\n\tblender -b hero.blend\n\tEOF\nls"))).toBe("Ran a command");
    expect(titleOf(zsh("cat <<EOF >notes.txt\nblender -b hero.blend\nEOF\nblender -v"))).toBe("Ran a command");
    expect(titleOf(zsh("echo done\\;blender -b hero.blend"))).toBe("Ran a command");
    expect(titleOf(zsh("blender \\\n  -b hero.blend"))).toBe("Worked in Blender");
  });

  it("finds the commands after heredocs written in other ways, and after a `<<` that starts none", () => {
    expect(titleOf(zsh("cat >fix.py <<\\PY\nimport bpy\nPY\nblender -b -P fix.py"))).toBe("Worked in Blender");
    expect(titleOf(zsh("cat >fix.py <<'PY'\r\nimport bpy\r\nPY\r\nblender -b -P fix.py\r\n"))).toBe(
      "Worked in Blender",
    );
    expect(titleOf(zsh("echo $((1 << 2))\nblender -b -P fix.py"))).toBe("Worked in Blender");
  });

  it("looks past programs that run another one", () => {
    expect(titleOf(zsh("timeout 120 blender -b hero.blend -P fix.py"))).toBe("Worked in Blender");
    expect(titleOf(zsh("xvfb-run -a -s '-screen 0 1280x720x24' blender -P fix.py"))).toBe("Worked in Blender");
    expect(titleOf(zsh("exec blender -b hero.blend"))).toBe("Worked in Blender");
    expect(titleOf(zsh("if false; then ls; elif true; then blender -b x.blend; fi"))).toBe("Worked in Blender");
    expect(titleOf(zsh("until blender -b x.blend -P fix.py; do sleep 1; done"))).toBe("Worked in Blender");
    expect(titleOf(zsh("timeout 5 python3 measure.py"))).toBe("Ran measure.py");
    expect(titleOf(zsh("timeout 5 sleep 1"))).toBe("Ran a command");
  });

  it("names a huge script quickly, reading only its start", () => {
    const script = `blender -b hero.blend -P fix.py\n${"echo 'x'; ".repeat(150_000)}`;
    const started = Date.now();
    expect(titleOf(zsh(script))).toBe("Worked in Blender");
    expect(Date.now() - started).toBeLessThan(500);
  });
});
