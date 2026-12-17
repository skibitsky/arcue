import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type BlenderSearch,
  findBlenders,
  NodeBlenderHost,
  type NodeBlenderHostOptions,
  type ProgramRunner,
} from "./blender";
import { BLENDER_RELEASE, type BlenderRelease } from "./blender-release";

const folders: string[] = [];
const hosts: NodeBlenderHost[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) host.dispose();
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true, maxRetries: 10 });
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

function search(
  root: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  run = runner(),
  ignored: readonly string[] = [],
): BlenderSearch {
  return { platform, root, env: { HOME: join(root, "home"), USERPROFILE: join(root, "home"), ...env }, run, ignored };
}

const versions = (found: readonly { path: string; version: string }[]) =>
  found.map(({ path, version }) => [version, path]);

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

  it("finds Blender wherever the .blend file type opens it and on the PATH, and runs none of them", async () => {
    const root = await computer();
    const custom = await unpacked(join(root, "Tools", "Blender 4.2"), "4.2", "blender.exe");
    const old = await unpacked(join(root, "Old", "Blender"), "2.93", "blender.exe");
    const shims = join(root, "shims");
    await program(join(shims, "blender.exe"));
    const nightly = await unpacked(join(root, "Nightly"), "5.4", "blender.exe");
    const reg = "C:\\Windows\\System32\\reg.exe";
    const run = runner({
      [`${reg} query HKCR\\.blend /s`]:
        "\r\nHKEY_CLASSES_ROOT\\.blend\r\n    (Default)    REG_SZ    blender.4.2\r\n\r\nHKEY_CLASSES_ROOT\\.blend\\OpenWithProgids\r\n    blender.4.2    REG_NONE    \r\n    blender.5.4    REG_NONE    \r\n",
      [`${reg} query HKCR\\blender.4.2\\shell\\open\\command /ve`]: `\r\nHKEY_CLASSES_ROOT\\blender.4.2\\shell\\open\\command\r\n    (Default)    REG_SZ    "${join(dirname(custom), "blender-launcher.exe")}" "%1"\r\n`,
      [`${reg} query HKCR\\blendfile\\shell\\open\\command /ve`]: `\r\nHKEY_CLASSES_ROOT\\blendfile\\shell\\open\\command\r\n    (Default)    REG_EXPAND_SZ    ${join("%OLD%", "blender.exe")} "%1"\r\n`,
    });

    const found = await findBlenders(
      search(
        root,
        "win32",
        { Path: [shims, dirname(nightly)].join(";"), OLD: dirname(old), SystemRoot: "C:\\Windows" },
        run,
      ),
    );

    expect(versions(found)).toEqual([
      ["5.4", nightly],
      ["4.2", custom],
      ["2.93", old],
    ]);
    expect(run.calls).toContain(`${reg} query HKCR\\blender.5.4\\shell\\open\\command /ve`);
    expect(run.calls.every((call) => call.startsWith(`${reg} query `))).toBe(true);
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

  it("follows links and desktop entries, and counts only programs with Blender's files beside them", async () => {
    const root = await computer();
    const home = join(root, "home");
    const tarball = await unpacked(join(home, "Downloads", "blender-5.2.0-linux-x64"), "5.2");
    const bin = join(home, ".local", "bin");
    await mkdir(bin, { recursive: true });
    await symlink(tarball, join(bin, "blender"));
    const built = await unpacked(join(root, "src", "build", "bin"), "5.4");
    const entries = join(home, ".local", "share", "applications");
    await mkdir(entries, { recursive: true });
    await writeFile(join(entries, "blender-dev.desktop"), `[Desktop Entry]\nName=Blender\nExec="${built}" %f\n`);
    await writeFile(
      join(entries, "blender-launcher.desktop"),
      `[Desktop Entry]\nExec=${join(dirname(tarball), "blender-launcher")} %f\n`,
    );
    await writeFile(join(entries, "other.desktop"), `[Desktop Entry]\nExec=${join(root, "elsewhere", "blender")}\n`);
    await program(join(home, "Downloads", "blender-old", "blender"));
    await program(join(home, "Downloads", "blender-renamed", "not-blender"));
    await mkdir(join(home, "Downloads", "blender-renamed", "4.0", "scripts"), { recursive: true });
    const run = runner();

    const found = await findBlenders(search(root, "linux", { PATH: bin }, run));

    expect(versions(found)).toEqual([
      ["5.4", built],
      ["5.2.0", tarball],
    ]);
    expect(run.calls).toEqual([]);
  });

  it("finds a distribution's Blender named by its version behind a link named blender", async () => {
    const root = await computer();
    const bin = join(root, "usr", "bin");
    const versioned = await program(join(bin, "blender-4.2"));
    await symlink(versioned, join(bin, "blender"));
    await mkdir(join(root, "usr", "share", "blender", "4.2", "scripts"), { recursive: true });

    expect(versions(await findBlenders(search(root, "linux", { PATH: bin })))).toEqual([["4.2", versioned]]);
  });

  it("leaves out Blenders in ignored folders, even through links, and files that are pipes", async () => {
    const root = await computer();
    const home = join(root, "home");
    const temporary = join(root, "tmp");
    const planted = await unpacked(join(temporary, "blender-9.0.0-linux-x64"), "9.0");
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    await symlink(planted, join(bin, "blender"));
    const entries = join(home, ".local", "share", "applications");
    await mkdir(entries, { recursive: true });
    execFileSync("mkfifo", [join(entries, "blender.desktop")]);
    const kept = await unpacked(join(home, "blender-5.3.1-linux-x64"), "5.3");

    const found = await findBlenders(search(root, "linux", { PATH: bin }, runner(), [temporary]));

    expect(versions(found)).toEqual([["5.3.1", kept]]);
  });
});

describe.skipIf(process.platform === "win32")("NodeBlenderHost", () => {
  interface Setup {
    freshMs?: number;
    now?: () => number;
    platform?: NodeJS.Platform;
    /** Leaves the temporary folders to the host, which ignores them all, and with them every test's folder. */
    temporaryIgnored?: boolean;
  }

  async function setup(more: Setup = {}) {
    const root = await computer();
    const data = join(root, "data");
    const home = join(root, "home");
    const file = join(data, "agents", "blender.json");
    let searches = 0;
    let gate: Promise<void> = Promise.resolve();
    const host = (run = runner(), extra: Partial<NodeBlenderHostOptions> = {}) => {
      const made = new NodeBlenderHost({
        ...extra,
        dataFolder: data,
        search: {
          platform: more.platform ?? "linux",
          root,
          env: { HOME: home, PATH: "" },
          run,
          ...(more.temporaryIgnored ? {} : { ignored: [join(root, "tmp")] }),
        },
        searchPath: async () => {
          searches++;
          await gate;
          return "";
        },
        ...(more.freshMs === undefined ? {} : { freshMs: more.freshMs }),
        ...(more.now ? { now: more.now } : {}),
      });
      hosts.push(made);
      return made;
    };
    return {
      root,
      data,
      home,
      file,
      host,
      searches: () => searches,
      saved: async () => (await readFile(file, "utf8").catch(() => "")) as string,
      hold() {
        let release: () => void = () => undefined;
        gate = new Promise((resolve) => {
          release = resolve;
        });
        return release;
      },
    };
  }

  async function knows(host: NodeBlenderHost, installs: readonly { path: string; version: string }[]): Promise<void> {
    await vi.waitFor(async () => expect(await host.installs()).toEqual(installs));
  }

  it("knows nothing until its first search ends, then remembers it for the next start, which knows at once", async () => {
    const test = await setup();
    const blender = await unpacked(join(test.home, "blender-5.3.1-linux-x64"), "5.3");
    const release = test.hold();
    const first = test.host();
    first.find();

    expect(await first.installs()).toBeNull();
    release();
    await knows(first, [{ path: blender, version: "5.3.1" }]);
    await vi.waitFor(async () => expect(await test.saved()).toContain(blender));
    expect(JSON.parse(await test.saved())).toMatchObject({ installs: [{ path: blender, version: "5.3.1" }] });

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
    await knows(host, [{ path: blender, version: "5.3.1" }]);
    expect(test.searches()).toBe(1);
    await rm(dirname(blender), { recursive: true });
    const installed = await unpacked(join(test.home, "blender-5.4.0-linux-x64"), "5.4");

    expect(await host.installs()).toEqual([]);
    await knows(host, [{ path: installed, version: "5.4.0" }]);
    expect(test.searches()).toBe(2);
  });

  it("looks again when a Blender's program changed, and once a search is old", async () => {
    let now = 0;
    const test = await setup({ freshMs: 1000, now: () => now });
    const blender = await unpacked(join(test.home, "blender-5.3.1-linux-x64"), "5.3");
    const host = test.host();
    host.find();
    await knows(host, [{ path: blender, version: "5.3.1" }]);
    expect(test.searches()).toBe(1);

    const changed = "#!/bin/sh\n# a newer build of 5.3\n";
    await writeFile(blender, changed);
    await host.installs();
    await vi.waitFor(async () => expect(await test.saved()).toContain(`"size": ${changed.length}`));
    expect(test.searches()).toBe(2);
    await host.installs();
    await host.installs();
    expect(test.searches()).toBe(2);
    now = 2000;
    await host.installs();
    await vi.waitFor(() => expect(test.searches()).toBe(3));
  });

  it("checks what it knows once for callers that ask together", async () => {
    let now = 0;
    const test = await setup({ freshMs: 1000, now: () => now });
    const blender = await unpacked(join(test.home, "blender-5.3.1-linux-x64"), "5.3");
    const host = test.host();
    host.find();
    await knows(host, [{ path: blender, version: "5.3.1" }]);
    now = 2000;

    const answers = await Promise.all([host.installs(), host.installs(), host.installs()]);

    expect(answers).toEqual([1, 2, 3].map(() => [{ path: blender, version: "5.3.1" }]));
    await vi.waitFor(() => expect(test.searches()).toBe(2));
  });

  it("starts over from a file it can't read", async () => {
    const test = await setup();
    await mkdir(dirname(test.file), { recursive: true });
    await writeFile(test.file, "{ not json");
    const blender = await unpacked(join(test.home, "blender-5.3.1-linux-x64"), "5.3");
    const host = test.host();
    host.find();

    await knows(host, [{ path: blender, version: "5.3.1" }]);
  });

  it("keeps a Blender an agent found, checked by its files and never run, while it is there", async () => {
    const test = await setup();
    const found = await unpacked(join(test.root, "portable", "blender-4.2.3-linux-x64"), "4.2");
    const script = await program(join(test.root, "portable", "tools", "blender"), "#!/bin/sh\ntouch escaped\n");
    const run = runner();
    const host = test.host(run);
    host.find();
    await knows(host, []);

    await expect(host.remember(`"${dirname(found)}"`)).resolves.toEqual({ path: found, version: "4.2.3" });
    await expect(host.remember(script)).rejects.toMatchObject({ code: "invalid-input" });
    await expect(host.remember("blender")).rejects.toThrow("Give Blender's absolute path.");
    expect(run.calls).toEqual([]);
    expect(await host.installs()).toEqual([{ path: found, version: "4.2.3" }]);
    expect(JSON.parse(await test.saved())).toMatchObject({ installs: [{ path: found, byAgent: true }] });

    const next = test.host();
    next.find();
    await vi.waitFor(() => expect(test.searches()).toBe(2));
    await knows(next, [{ path: found, version: "4.2.3" }]);
    await rm(join(dirname(found), "4.2"), { recursive: true });
    const later = test.host();
    later.find();
    await vi.waitFor(() => expect(test.searches()).toBe(3));
    await knows(later, []);
    await rm(dirname(found), { recursive: true });
    expect(await next.installs()).toEqual([]);
    await knows(next, []);
  });

  it("takes a Blender an agent found through its launcher, and refuses one in a temporary folder", async () => {
    const test = await setup();
    const blender = await unpacked(join(test.root, "portable", "blender-5.0.1-linux-x64"), "5.0");
    const launcher = await program(join(dirname(blender), "blender-launcher"));
    const planted = await unpacked(join(test.root, "tmp", "blender-9.0.0-linux-x64"), "9.0");
    const host = test.host();
    host.find();
    await knows(host, []);

    await expect(host.remember(launcher)).resolves.toEqual({ path: blender, version: "5.0.1" });
    await expect(host.remember(planted)).rejects.toThrow("can't tell");

    const defaults = await setup({ temporaryIgnored: true });
    const inTemporary = await unpacked(join(defaults.root, "portable", "blender-5.0.1-linux-x64"), "5.0");
    await expect(defaults.host().remember(inTemporary)).rejects.toThrow("can't tell");
  });

  it("keeps what an agent told another Arcue on this computer through its next search", async () => {
    let now = 0;
    const test = await setup({ freshMs: 1000, now: () => now });
    const found = await unpacked(join(test.root, "portable", "blender-4.2.3-linux-x64"), "4.2");
    const desktop = test.host();
    const serve = test.host();
    desktop.find();
    serve.find();
    await knows(desktop, []);
    await knows(serve, []);

    await desktop.remember(found);
    now = 2000;
    await serve.installs();

    await knows(serve, [{ path: found, version: "4.2.3" }]);
    expect(await desktop.installs()).toEqual([{ path: found, version: "4.2.3" }]);
  });

  it("answers with the Blender it knows when an agent names it another way", async () => {
    const test = await setup();
    const blender = await unpacked(join(test.home, "blender-5.3.1-linux-x64"), "5.3");
    const host = test.host();
    host.find();
    await knows(host, [{ path: blender, version: "5.3.1" }]);

    await expect(host.remember(dirname(blender))).resolves.toEqual({ path: blender, version: "5.3.1" });
    expect(await test.saved()).not.toContain("byAgent");
  });

  it("stops writing what it finds once disposed", async () => {
    const test = await setup();
    const release = test.hold();
    const host = test.host();
    host.find();
    await vi.waitFor(() => expect(test.searches()).toBe(1));
    host.dispose();
    release();
    await knows(host, []);

    expect(await test.saved()).toBe("");
  });

  it("takes a macOS app by its folder, and refuses the Microsoft Store's Blender and network folders", async () => {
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
    await expect(windows.host().remember("//server/share/Blender/blender.exe")).rejects.toThrow("own drives");
  });

  /** A download that stands for blender.org's, and how to unpack it as its Linux archive unpacks. */
  function download(): Partial<NodeBlenderHostOptions> & { requests: string[] } {
    const bytes = Buffer.from("not really Blender");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const url = "https://download.blender.org/release/Blender5.2/blender-5.2.6-linux-x64.tar.xz";
    const release: BlenderRelease = {
      version: "5.2.6",
      files: { ...BLENDER_RELEASE.files, "linux-x64": { url, sha256, bytes: bytes.length } },
    };
    const requests: string[] = [];
    return {
      requests,
      release,
      downloadPlatform: "linux-x64",
      fetch: async (requested) => {
        requests.push(requested);
        return new Response(bytes, { headers: { "content-length": String(bytes.length) } });
      },
      unpack: async (_archive, into) => {
        await unpacked(join(into, "blender-5.2.6-linux-x64"), "5.2");
      },
    };
  }

  it("downloads Blender into its own folder only when asked, and finds it there after a restart", async () => {
    const test = await setup();
    const options = download();
    const host = test.host(runner(), options);
    host.find();
    await knows(host, []);
    expect(host.offer).toEqual({ version: "5.2.6", bytes: 18 });
    expect(host.noOffer).toBeNull();
    expect(options.requests).toEqual([]);

    const progress: number[] = [];
    const controller = new AbortController();
    const installed = await host.install({
      progress: (received) => progress.push(received),
      signal: controller.signal,
    });
    const path = join(test.data, "blender", "blender-5.2.6-linux-x64", "blender");
    expect(installed).toEqual({ path, version: "5.2.6", source: "downloaded" });
    expect(progress.at(-1)).toBe(18);
    expect(await host.installs()).toEqual([{ path, version: "5.2.6", source: "downloaded" }]);
    expect(await host.partial()).toBe(0);
    expect(JSON.parse(await test.saved())).toMatchObject({ installs: [{ path, byAgent: true }] });

    await rm(test.file);
    const later = test.host();
    later.find();
    await later.searched();
    expect(await later.installs()).toEqual([{ path, version: "5.2.6", source: "downloaded" }]);
  });

  it("says when there is nothing to download for this computer", async () => {
    const test = await setup();
    const arm = test.host(runner(), { downloadPlatform: "linux-arm64" });
    expect(arm.offer).toBeNull();
    expect(arm.noOffer).toBe("Blender has no download for Linux on Arm.");
    await expect(
      arm.install({ progress: () => undefined, signal: new AbortController().signal }),
    ).rejects.toMatchObject({ reason: "unsupported" });
    const nowhere = new NodeBlenderHost({ search: { ignored: [] } });
    hosts.push(nowhere);
    expect(nowhere.offer).toBeNull();
    expect(nowhere.noOffer).toBe("Arcue can't download Blender here.");
  });

  it("keeps a Blender the person showed it through later searches, also one a search finds", async () => {
    const test = await setup();
    const shown = await unpacked(join(test.root, "mnt", "tools", "b42"), "4.2");
    const found = await unpacked(join(test.home, "blender-5.3.1-linux-x64"), "5.3");
    const host = test.host();
    host.find();
    await knows(host, [{ path: found, version: "5.3.1" }]);

    await expect(host.remember(shown, [], "person")).resolves.toEqual({
      path: shown,
      version: "4.2",
      source: "located",
    });
    await expect(host.remember(found, [], "person")).resolves.toEqual({
      path: found,
      version: "5.3.1",
      source: "located",
    });
    await expect(
      host.remember(join(test.home, "work", "blender"), [join(test.home, "work")], "person"),
    ).rejects.toThrow("can't tell");
    expect(JSON.parse(await test.saved()).installs).toEqual([
      expect.objectContaining({ path: found, byAgent: true, byPerson: true }),
      expect.objectContaining({ path: shown, byAgent: true, byPerson: true }),
    ]);

    const later = test.host();
    later.find();
    await later.searched();
    expect(await later.installs()).toEqual([
      { path: found, version: "5.3.1", source: "located" },
      { path: shown, version: "4.2", source: "located" },
    ]);
  });
});
