import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type BlenderSearch, blenderVersionIn, findBlenders, NodeBlenderHost, type ProgramRunner } from "./blender";

const folders: string[] = [];

afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

/** A new empty folder, by its real path, standing for a computer's root. */
async function computer(): Promise<string> {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "arcue-blender-")));
  folders.push(folder);
  return folder;
}

async function program(path: string, text = "#!/bin/sh\necho 'Blender 0.0'\n"): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  await chmod(path, 0o755);
  return path;
}

/** Blender as its download unpacks: the program, and its version's folder beside it. */
async function unpacked(folder: string, version: string, name = "blender"): Promise<string> {
  await mkdir(join(folder, version, "datafiles"), { recursive: true });
  return program(join(folder, name));
}

function infoPlist(version: string, id = "org.blenderfoundation.blender"): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
\t<key>CFBundleExecutable</key>
\t<string>Blender</string>
\t<key>CFBundleIdentifier</key>
\t<string>${id}</string>
\t<key>CFBundleShortVersionString</key>
\t<string>${version}</string>
</dict>
</plist>
`;
}

/** A macOS app, by its folder; its program's path. */
async function app(bundle: string, version: string, id?: string): Promise<string> {
  await mkdir(join(bundle, "Contents", "Resources", version.split(".").slice(0, 2).join(".")), { recursive: true });
  await writeFile(join(bundle, "Contents", "Info.plist"), infoPlist(version, id));
  return program(join(bundle, "Contents", "MacOS", "Blender"));
}

/** Runs nothing, but answers as the test says and records each call. */
function runner(answers: Record<string, string | null> = {}): ProgramRunner & { calls: string[] } {
  const calls: string[] = [];
  const run = async (command: string, args: readonly string[]) => {
    const call = [command, ...args].join(" ");
    calls.push(call);
    return answers[call] ?? null;
  };
  return Object.assign(run, { calls });
}

function search(root: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv, run = runner()): BlenderSearch {
  return { platform, root, env: { HOME: join(root, "home"), USERPROFILE: join(root, "home"), ...env }, run };
}

const versions = (found: readonly { path: string; version: string }[]) =>
  found.map(({ path, version }) => [version, path]);

describe("blenderVersionIn", () => {
  it("reads the version from what blender --version prints", () => {
    expect(blenderVersionIn("Blender 5.3.1\n\tbuild date: 2026-12-08\n")).toBe("5.3.1");
    expect(blenderVersionIn("Read prefs: x\nBlender 4.2.3 LTS\n")).toBe("4.2.3");
    expect(blenderVersionIn("Blender 2.79 (sub 7)\n")).toBe("2.79");
    expect(blenderVersionIn("blender: command not found")).toBeNull();
    expect(blenderVersionIn(null)).toBeNull();
  });
});

describe.skipIf(process.platform === "win32")("finding Blender on macOS", () => {
  it("finds Blender's apps by their id, renamed, in folders, in the home folder and in Steam, newest first", async () => {
    const root = await computer();
    const home = join(root, "home");
    const latest = await app(join(root, "Applications", "Blender.app"), "5.3.1");
    const renamed = await app(join(root, "Applications", "Blender 4.2.app"), "4.2.3");
    const grouped = await app(join(root, "Applications", "Blender", "Blender 3.6.app"), "3.6.19");
    const own = await app(join(home, "Applications", "Blender LTS.app"), "4.5.5");
    const steam = await app(
      join(home, "Library", "Application Support", "Steam", "steamapps", "common", "Blender", "Blender.app"),
      "5.0.1",
    );
    await app(join(root, "Applications", "Blender Launcher.app"), "2.4.0", "com.example.launcher");
    await mkdir(join(root, "Applications", "Safari.app", "Contents"), { recursive: true });

    const found = await findBlenders(search(root, "darwin", { PATH: "" }));

    expect(versions(found)).toEqual([
      ["5.3.1", latest],
      ["5.0.1", steam],
      ["4.5.5", own],
      ["4.2.3", renamed],
      ["3.6.19", grouped],
    ]);
  });

  it("finds apps elsewhere through Spotlight, but not in the Trash, and one on the PATH once", async () => {
    const root = await computer();
    const downloaded = await app(join(root, "home", "Downloads", "Blender.app"), "5.2.0");
    const trashed = join(root, "home", ".Trash", "Blender.app");
    await app(trashed, "4.1.1");
    const brew = join(root, "brew", "bin");
    await mkdir(brew, { recursive: true });
    await symlink(downloaded, join(brew, "blender"));
    const spotlight = `/usr/bin/mdfind kMDItemCFBundleIdentifier == 'org.blenderfoundation.blender'`;
    const run = runner({ [spotlight]: `${dirname(dirname(dirname(downloaded)))}\n${trashed}\n` });

    const found = await findBlenders(search(root, "darwin", { PATH: brew }, run));

    expect(versions(found)).toEqual([["5.2.0", downloaded]]);
    expect(run.calls).toEqual([spotlight]);
  });

  it("reads an Info.plist kept in binary through plutil", async () => {
    const root = await computer();
    const bundle = join(root, "Applications", "Blender.app");
    const blender = await app(bundle, "5.3.1");
    const plist = join(bundle, "Contents", "Info.plist");
    await writeFile(plist, "bplist00binary");
    const run = runner({ [`/usr/bin/plutil -convert xml1 -o - -- ${plist}`]: infoPlist("5.3.1") });

    expect(versions(await findBlenders(search(root, "darwin", { PATH: "" }, run)))).toEqual([["5.3.1", blender]]);
  });
});

describe("finding Blender on Windows", () => {
  it("finds Blender's installer, Steam, Scoop and unpacked downloads, with the versions their folders name", async () => {
    const root = await computer();
    const home = join(root, "home");
    const programFiles = join(root, "Program Files");
    const x86 = join(root, "Program Files (x86)");
    const installed = await unpacked(join(programFiles, "Blender Foundation", "Blender 4.2"), "4.2", "blender.exe");
    const zip = await unpacked(join(home, "Downloads", "blender-4.5.3-windows-x64"), "4.5", "blender.exe");
    const library = join(root, "D", "SteamLibrary");
    await mkdir(join(x86, "Steam", "steamapps"), { recursive: true });
    await writeFile(
      join(x86, "Steam", "steamapps", "libraryfolders.vdf"),
      `"libraryfolders"\n{\n\t"0"\n\t{\n\t\t"path"\t\t"${x86.replaceAll("\\", "\\\\")}\\\\Steam"\n\t}\n\t"1"\n\t{\n\t\t"path"\t\t"${library.replaceAll("\\", "\\\\")}"\n\t}\n}\n`,
    );
    const steam = await unpacked(join(library, "steamapps", "common", "Blender"), "5.0", "blender.exe");
    const scoop = await unpacked(join(home, "scoop", "apps", "blender", "current"), "5.3", "blender.exe");
    await program(join(home, "Downloads", "blender-broken", "blender.exe"));
    await program(join(home, "AppData", "Local", "Microsoft", "WindowsApps", "blender-launcher.exe"));
    const run = runner();

    const found = await findBlenders(
      search(root, "win32", { ProgramFiles: programFiles, "ProgramFiles(x86)": x86, SystemRoot: "C:\\Windows" }, run),
    );

    expect(versions(found)).toEqual([
      ["5.3", scoop],
      ["5.0", steam],
      ["4.5.3", zip],
      ["4.2", installed],
    ]);
    expect(run.calls.every((call) => call.startsWith("C:\\Windows\\System32\\reg.exe query HKCR\\"))).toBe(true);
  });

  it("finds Blender wherever the .blend file type opens it, and runs only what the person put on the PATH", async () => {
    const root = await computer();
    const custom = await unpacked(join(root, "Tools", "Blender 4.2"), "4.2", "blender.exe");
    const old = await unpacked(join(root, "Old", "Blender"), "2.93", "blender.exe");
    const shims = join(root, "shims");
    const shim = await program(join(shims, "blender.exe"));
    const newer = await program(join(root, "Nightly", "blender.exe"));
    const reg = "C:\\Windows\\System32\\reg.exe";
    const run = runner({
      [`${reg} query HKCR\\.blend /s`]:
        "\r\nHKEY_CLASSES_ROOT\\.blend\r\n    (Default)    REG_SZ    blender.4.2\r\n\r\nHKEY_CLASSES_ROOT\\.blend\\OpenWithProgids\r\n    blender.4.2    REG_NONE    \r\n    blender.5.4    REG_NONE    \r\n",
      [`${reg} query HKCR\\blender.4.2\\shell\\open\\command /ve`]: `\r\nHKEY_CLASSES_ROOT\\blender.4.2\\shell\\open\\command\r\n    (Default)    REG_SZ    "${join(dirname(custom), "blender-launcher.exe")}" "%1"\r\n`,
      [`${reg} query HKCR\\blendfile\\shell\\open\\command /ve`]: `\r\nHKEY_CLASSES_ROOT\\blendfile\\shell\\open\\command\r\n    (Default)    REG_EXPAND_SZ    ${join("%OLD%", "blender.exe")} "%1"\r\n`,
      [`${shim} --version`]: "Blender 4.2.3 LTS\r\n",
      [`${newer} --version`]: "Blender 5.4.0 Alpha\r\n",
    });

    const found = await findBlenders(
      search(
        root,
        "win32",
        { Path: [shims, dirname(newer)].join(";"), OLD: dirname(old), SystemRoot: "C:\\Windows" },
        run,
      ),
    );

    expect(versions(found)).toEqual([
      ["5.4.0", newer],
      ["4.2", custom],
      ["2.93", old],
    ]);
    expect(run.calls).toContain(`${reg} query HKCR\\blender.5.4\\shell\\open\\command /ve`);
    expect(run.calls.filter((call) => call.endsWith("--version"))).toEqual([`${shim} --version`, `${newer} --version`]);
  });
});

describe.skipIf(process.platform === "win32")("finding Blender on Linux", () => {
  it("finds unpacked downloads, snap, Flatpak, Steam and the distribution's package", async () => {
    const root = await computer();
    const home = join(root, "home");
    const tarball = await unpacked(join(home, "blender-5.3.1-linux-x64"), "5.3");
    const opt = await unpacked(join(root, "opt", "blender", "blender-4.2.3-linux-x64"), "4.2");
    await mkdir(join(root, "snap", "blender", "current", "4.5", "scripts"), { recursive: true });
    const snap = await program(join(root, "snap", "bin", "blender"));
    const flatpakFiles = join(home, ".local", "share", "flatpak", "app", "org.blender.Blender", "current", "active");
    await mkdir(join(flatpakFiles, "files", "blender", "5.0", "datafiles"), { recursive: true });
    const flatpak = await program(join(home, ".local", "share", "flatpak", "exports", "bin", "org.blender.Blender"));
    const steam = await unpacked(join(home, ".local", "share", "Steam", "steamapps", "common", "Blender"), "4.1");
    await mkdir(join(root, "usr", "share", "blender", "3.6", "scripts"), { recursive: true });
    const distro = await program(join(root, "usr", "bin", "blender"));
    await mkdir(join(home, ".steam"), { recursive: true });
    await symlink(join(home, ".local", "share", "Steam"), join(home, ".steam", "steam"));
    const run = runner();

    const found = await findBlenders(search(root, "linux", { PATH: join(root, "usr", "bin") }, run));

    expect(versions(found)).toEqual([
      ["5.3.1", tarball],
      ["5.0", flatpak],
      ["4.5", snap],
      ["4.2.3", opt],
      ["4.1", steam],
      ["3.6", distro],
    ]);
    expect(run.calls).toEqual([]);
  });

  it("follows links and desktop entries, and asks only programs on the PATH or in entries their version", async () => {
    const root = await computer();
    const home = join(root, "home");
    const tarball = await unpacked(join(home, "Downloads", "blender-5.2.0-linux-x64"), "5.2");
    const bin = join(home, ".local", "bin");
    await mkdir(bin, { recursive: true });
    await symlink(tarball, join(bin, "blender"));
    const built = await program(join(root, "src", "build", "bin", "blender"));
    const entries = join(home, ".local", "share", "applications");
    await mkdir(entries, { recursive: true });
    await writeFile(join(entries, "blender-dev.desktop"), `[Desktop Entry]\nName=Blender\nExec="${built}" %f\n`);
    await writeFile(join(entries, "other.desktop"), `[Desktop Entry]\nExec=${join(root, "elsewhere", "blender")}\n`);
    const unknown = await program(join(home, "Downloads", "blender-old", "blender"));
    const run = runner({ [`${built} --version`]: "Blender 5.4.0 Alpha\n" });

    const found = await findBlenders(search(root, "linux", { PATH: bin }, run));

    expect(versions(found)).toEqual([
      ["5.4.0", built],
      ["5.2.0", tarball],
    ]);
    expect(run.calls).toEqual([`${built} --version`]);
    expect(run.calls).not.toContain(`${unknown} --version`);
  });

  it("asks a program again only once it changed", async () => {
    const root = await computer();
    const built = await program(join(root, "dev", "blender"));
    const run = runner({ [`${built} --version`]: "Blender 5.4.0\n" });
    const where = search(root, "linux", { PATH: dirname(built) }, run);

    const first = await findBlenders(where);
    const again = await findBlenders({ ...where, known: first });
    await utimes(built, new Date(2027, 0, 1), new Date(2027, 0, 1));
    await findBlenders({ ...where, known: first });

    expect(versions(again)).toEqual([["5.4.0", built]]);
    expect(run.calls).toEqual([`${built} --version`, `${built} --version`]);
  });
});

describe.skipIf(process.platform === "win32")("NodeBlenderHost", () => {
  async function setup(more: { freshMs?: number; now?: () => number; platform?: NodeJS.Platform } = {}) {
    const root = await computer();
    const data = join(root, "data");
    const home = join(root, "home");
    let searches = 0;
    let gate: Promise<void> = Promise.resolve();
    const host = (run = runner()) =>
      new NodeBlenderHost({
        dataFolder: data,
        search: { platform: more.platform ?? "linux", root, env: { HOME: home, PATH: "" }, run },
        searchPath: async () => {
          searches++;
          await gate;
          return "";
        },
        ...(more.freshMs === undefined ? {} : { freshMs: more.freshMs }),
        ...(more.now ? { now: more.now } : {}),
      });
    return {
      root,
      data,
      home,
      host,
      searches: () => searches,
      hold() {
        let release: () => void = () => undefined;
        gate = new Promise((resolve) => {
          release = resolve;
        });
        return release;
      },
    };
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  it("knows nothing until its first search ends, then remembers it for the next start, which knows at once", async () => {
    const test = await setup();
    const blender = await unpacked(join(test.home, "blender-5.3.1-linux-x64"), "5.3");
    const release = test.hold();
    const first = test.host();
    first.find();

    expect(await first.installs()).toBeNull();
    release();
    await settle();
    expect(await first.installs()).toEqual([{ path: blender, version: "5.3.1" }]);
    const saved = JSON.parse(await readFile(join(test.data, "agents", "blender.json"), "utf8")) as unknown;
    expect(saved).toMatchObject({ installs: [{ path: blender, version: "5.3.1" }] });

    const hold = test.hold();
    const next = test.host();
    next.find();
    expect(await next.installs()).toEqual([{ path: blender, version: "5.3.1" }]);
    hold();
  });

  it("leaves out a Blender that is gone and looks again, finding one installed since", async () => {
    const test = await setup();
    const blender = await unpacked(join(test.home, "blender-5.3.1-linux-x64"), "5.3");
    const host = test.host();
    host.find();
    await settle();
    expect(test.searches()).toBe(1);
    await rm(dirname(blender), { recursive: true });
    const installed = await unpacked(join(test.home, "blender-5.4.0-linux-x64"), "5.4");

    expect(await host.installs()).toEqual([]);
    await settle();
    expect(test.searches()).toBe(2);
    expect(await host.installs()).toEqual([{ path: installed, version: "5.4.0" }]);
    expect(test.searches()).toBe(2);
  });

  it("looks again when a Blender's program changed, and once a search is old", async () => {
    let now = 0;
    const test = await setup({ freshMs: 1000, now: () => now });
    const blender = await unpacked(join(test.home, "blender-5.3.1-linux-x64"), "5.3");
    const host = test.host();
    host.find();
    await settle();
    await host.installs();
    await settle();
    expect(test.searches()).toBe(1);

    await writeFile(blender, "#!/bin/sh\n# 5.3.2\n");
    await host.installs();
    await settle();
    expect(test.searches()).toBe(2);
    await host.installs();
    await settle();
    expect(test.searches()).toBe(2);
    now = 2000;
    await host.installs();
    await settle();
    expect(test.searches()).toBe(3);
  });

  it("starts over from a file it can't read", async () => {
    const test = await setup();
    await mkdir(join(test.data, "agents"), { recursive: true });
    await writeFile(join(test.data, "agents", "blender.json"), "{ not json");
    const blender = await unpacked(join(test.home, "blender-5.3.1-linux-x64"), "5.3");
    const host = test.host();
    host.find();
    await settle();

    expect(await host.installs()).toEqual([{ path: blender, version: "5.3.1" }]);
  });

  it("keeps a Blender an agent found, checked by its files and never run, while it is there", async () => {
    const test = await setup();
    const found = await unpacked(join(test.root, "portable", "blender-4.2.3-linux-x64"), "4.2");
    const script = await program(join(test.root, "tmp", "blender"), "#!/bin/sh\ntouch escaped\n");
    const run = runner();
    const host = test.host(run);
    host.find();
    await settle();

    await expect(host.remember(`"${dirname(found)}"`)).resolves.toEqual({ path: found, version: "4.2.3" });
    await expect(host.remember(script)).rejects.toMatchObject({ code: "invalid-input" });
    await expect(host.remember("blender")).rejects.toThrow("Give Blender's absolute path.");
    expect(run.calls).toEqual([]);
    expect(await host.installs()).toEqual([{ path: found, version: "4.2.3" }]);

    const next = test.host();
    next.find();
    await settle();
    expect(await next.installs()).toEqual([{ path: found, version: "4.2.3" }]);
    await rm(dirname(found), { recursive: true });
    expect(await next.installs()).toEqual([]);
    await settle();
    expect(await next.installs()).toEqual([]);
  });

  it("answers with the Blender it knows when an agent names it another way", async () => {
    const test = await setup();
    const blender = await unpacked(join(test.home, "blender-5.3.1-linux-x64"), "5.3");
    const host = test.host();
    host.find();
    await settle();

    await expect(host.remember(dirname(blender))).resolves.toEqual({ path: blender, version: "5.3.1" });
    const saved = await readFile(join(test.data, "agents", "blender.json"), "utf8");
    expect(saved).not.toContain("byAgent");
  });

  it("takes a macOS app by its folder, and refuses the Microsoft Store's Blender", async () => {
    const mac = await setup({ platform: "darwin" });
    const blender = await app(join(mac.root, "Volumes", "Work", "Blender.app"), "4.2.3");
    await expect(mac.host().remember(join(mac.root, "Volumes", "Work", "Blender.app"))).resolves.toEqual({
      path: blender,
      version: "4.2.3",
    });

    const windows = await setup({ platform: "win32" });
    const store = await program(
      join(windows.home, "AppData", "Local", "Microsoft", "WindowsApps", "blender-launcher.exe"),
    );
    await expect(windows.host().remember(store)).rejects.toThrow("Microsoft Store's Blender");
  });
});
