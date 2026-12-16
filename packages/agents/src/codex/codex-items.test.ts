import { describe, expect, it } from "vitest";
import { unwrapShell } from "./codex-items";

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
