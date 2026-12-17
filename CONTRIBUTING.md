# Contributing to Arcue

[AGENTS.md](AGENTS.md) explains how the packages fit together and the rules the code follows.

## Develop

Arcue needs Node 22.16 or later and pnpm. Its command line is built for Node 24 or later, which the desktop app runs it on, and CI runs the tests on Node 24.

```sh
pnpm install
pnpm dev                              # the web host at http://localhost:5173
pnpm --filter @arcue/desktop dev      # the desktop app
pnpm --filter @arcue/cli build:local  # the command line with its pages, in apps/cli/dist-local
node apps/cli/dist-local/arcue.js serve --detach  # Arcue on this computer's files at http://localhost:4530, or the port it ran on last; arcue.js stop stops it
pnpm typecheck
pnpm lint
pnpm test
pnpm --filter @arcue/web test:e2e
pnpm --filter @arcue/cli test:e2e
pnpm --filter @arcue/desktop test:e2e
```

On Linux without a display, run the desktop end-to-end tests with `xvfb-run -a pnpm --filter @arcue/desktop test:e2e`.

The process tests, `apps/cli/src/*.process.test.ts`, build the command line and run it as separate `arcue` processes on the Node that runs Vitest, so run them on Node 24 or later, as CI does. `pnpm test` runs them, `pnpm exec vitest run --project "@arcue/cli processes"` runs only them, and `pnpm test --project '!@arcue/cli processes'` runs every other project. Where Node on PATH is older, run them from the repository root on the Node that Electron contains, Node 24 or later:

```sh
ELECTRON_RUN_AS_NODE=1 "$(cd apps/desktop && node -e 'console.log(require("electron"))')" node_modules/vitest/vitest.mjs run --project "@arcue/cli processes"
```

## Verify a change

Run `pnpm install --frozen-lockfile` on Node 24, then `pnpm verify` for the local entry points.

| What changed | Start here | Evidence |
|---|---|---|
| Desktop agent chat and comparisons | `pnpm verify desktop chat` | [Electron scenario](apps/desktop/e2e/chat-overlap.e2e.ts), pin, overlapping edits and questions, before/after renders, restart and timing |
| Desktop viewport latency | `pnpm verify desktop viewport` | [Electron scenario](apps/desktop/e2e/viewport.e2e.ts), pin, save, paint, scrub, orbit and reload during fake Codex streaming |
| File opening, windows, restart | `pnpm verify desktop smoke` | [Nine independently selectable cases](apps/desktop/e2e/smoke.e2e.ts) with fresh data and copied samples |
| Shared controls and timeline | `pnpm dev`, then [Walk at frame 12](http://localhost:5173/?sample=stone-striker&clip=StoneResonatorRig%7CWalk&frame=12) | Browser screenshot or trace at the affected pose. The same query opens the PR preview. |
| Picking, cameras and rendering | `pnpm verify viewport` | Screenshots and checks under `packages/viewport/dev/out/` |
| Chat ownership and recovery | `pnpm verify chat recovery` | [Bounded model](tools/verification/ChatRecovery.tla) and [implementation replay](packages/core/src/chat-recovery.test.ts) |

The desktop chat scenario builds both programs and launches a temporary profile with [fake Codex](apps/desktop/e2e/edit-codex.ts), updates off and Blender discovery disabled. It needs no account or Blender installation. The fixture edits a copy of the animated beetle and calls the configured desktop MCP server. A second chat inspects the file between two 10 mm saves. The first chat must see the full 20 mm change at its original frame and camera. A separate edit lifts only frame 12 of the walk by 25 mm. The test reopens SQLite history after relaunch, rejects a stale comparison and repeats the render.

In `apps/desktop/test-results/chat-overlap/`, open `body.png` and `animation.png` for the split views. Each also has `-before.png` and `-after.png` renders. Check `comparisons.json` for turn and version IDs, vertex counts, pin coordinates and replay differences. `round.json` records the original pin. Read `result.json` for click-to-visible timing, `report.md` for turn timing and `trace.json` for individual events. The first turn includes the wait for the test to answer. Compare timings on the same renderer and machine. CI retains `desktop-chat-evidence` for seven days.

The desktop viewport scenario copies the beetle and Stone Striker into a temporary project. It needs no account or Blender installation. Open `apps/desktop/test-results/viewport/` or the seven-day CI artifact `desktop-viewport-evidence`. The `*-first.png` files show the first matching canvas draw under load. The window screenshots include the controls and pins. Compare the frame 5 capture with the live scrub to frame 20.

`result.json` separates the first interaction in a fresh profile, three warm repeats and the streaming run. `readyMs` runs from the input timestamp until both the GPU fence and the next animation frame after the matching draw or pin placement have been observed. It estimates readiness before display. Reload starts just before file replacement. `trace.json` records the view, source targets and individual stages. Nested times overlap. `reload-pick.json` checks that a hit on the outgoing mesh cannot attach to the incoming version.

CI checks the geometry, rendered colors, blocking GPU reads and buffer resizes. For a timing comparison on the same machine, keep a copy of `result.json` and run `ARCUE_VIEWPORT_BASELINE=/absolute/path/to/result.json pnpm verify desktop viewport`. The driver requires matching hardware, renderer, pixel ratio and viewport dimensions. It flags a regression only if all three warm repeats exceed the slowest reference sample by more than the reference spread or one 60 Hz frame, whichever is larger.

For browser suites, install Chromium once with `pnpm --filter @arcue/web exec playwright install chromium`. The desktop verification commands use Xvfb on Linux without a display. For updates, run the full desktop suite.

The browser and desktop tests render with SwiftShader software rendering everywhere but macOS, and CI runs the browser tests that way on Linux. To use the same renderer on macOS:

```sh
ARCUE_E2E_SOFTWARE=1 pnpm --filter @arcue/web test:e2e --workers=1
ARCUE_E2E_SOFTWARE=1 pnpm --filter @arcue/desktop test:e2e
```

Software rendering needs a working SwiftShader backend and has a longer test budget because shader compilation and screenshots can block for several seconds. Browser failures retain traces and screenshots. Desktop failures retain logs or scenario evidence.

On Linux without a display, run the desktop app under `xvfb-run -a` as well. Without a GPU, start it with `--use-angle=swiftshader --enable-unsafe-swiftshader` so the 3D view renders.

### Chat recovery

The model check needs Java and curl. Set `JAVA_HOME` if Java is outside PATH. The first run verifies the pinned TLC download and caches it in `.toolchains/`. For offline use, set `TLA2TOOLS_JAR` to the same verified release. The old rule must reproduce a stale write, and the current rule must preserve ownership and every accepted message. Recovery assumes the surviving core eventually runs and writes succeed. The model covers two cores and two model-specific messages. Vitest checks the SQL transactions, acknowledgements and retries.

```mermaid
stateDiagram-v2
    [*] --> Draft
    Draft --> Sending: Send
    Sending --> Working: Agent accepts
    Sending --> Paused: Refused or unconfirmed
    Working --> Waiting: Question
    Waiting --> Working: Answer
    Working --> Done: Turn saved
    Working --> Interrupted: Stop or lost owner
    Interrupted --> Paused: Unaccepted follow-up
    Paused --> Sending: Explicit retry
    Paused --> Working: Original start confirmed late
```

### From a report to a regression test

Start with the [desktop report](.github/ISSUE_TEMPLATE/desktop.yml) and reproduce on a disposable sample. Keep the failing assertion or seed, then compare the same run after the fix. For recurring failures, change the originating API, check or fixture. Include the evidence in the PR and repeat the scenario with the release candidate.

For a report after release, run `pnpm --filter @arcue/desktop session-report --share --since 30m` locally. It prints only timing, count and outcome data from Arcue's logs and sends nothing. Compare incomplete turns, stopped steps and slow inputs with the original reproduction. Record the version and whether the problem returned. Keep full logs, agent records, model paths and screenshots private unless reviewed for sharing.

## Build the desktop app

```sh
pnpm --filter @arcue/desktop package   # the app with its arcue command, in apps/desktop/out/
pnpm --filter @arcue/desktop make      # its installers, in apps/desktop/out/make/
pnpm --filter @arcue/desktop smoke     # checks the arcue command on PATH against its app
```

`package` builds an app for the current platform and architecture, or for the ones it is given, such as `package linux arm64`; on macOS it builds for Apple silicon only. On a Mac, open `apps/desktop/out/Arcue-darwin-arm64/Arcue.app`. The app's `arcue` command is `Contents/Resources/bin/arcue` in the macOS app and `bin/arcue` in the Linux app, a shell script that runs the command line on the app's own Electron as Node, and `bin\arcue.exe` in the Windows app, a small console program that does the same without cmd.exe. macOS builds use local ad-hoc signing and do not need an Apple developer certificate. Packaging for Windows compiles `arcue.exe` with Visual Studio's C++ build tools, and its setup program needs Inno Setup 6.3 or later; the Debian package needs `dpkg-deb`. It uses the app icon in `assets/branding/`; `pnpm icons` regenerates the icon formats from the approved master image.

The Package workflow builds the installers on macOS for Apple silicon, and on Windows and Linux for Arm and x64, on every pull request that changes the packaging, other than its tests. It installs each one and checks that `arcue` runs from PATH on the app's own Node and opens models in the app. A manual run of the workflow builds and checks everything the same way, unsigned.

## Release the desktop app

The Release workflow runs only for a tag `v<version>`. It runs the Package workflow, signed, and publishes a release with what it built.

Before the first release, create the `release` environment in the repository's Settings > Environments. Limit its deployment branches and tags to tags that match `v*`, and give it the `MACOS_*`, `APPLE_*` and `AZURE_*` secrets and the `ARTIFACT_SIGNING_*` variables that the Package workflow's header lists, as environment secrets and variables. Then delete any repository-level copies of them, and add a tag ruleset for `v*` that restricts creations, updates and deletions and that only you can bypass, or make yourself a required reviewer of the environment. Anyone who can push a `v*` tag can otherwise read its secrets: the tagged commit's own workflow runs with them, and can drop its check that the commit is on main.

Only a tag push signs, with that environment's values. A tag pushed before the environment exists gets an empty one, which GitHub creates, and publishes unsigned installers. A platform with none of its values builds unsigned, and one with only some fails. The release notes say which macOS and Windows installers are not signed, and how to open them.

Installed apps update from the latest release's `update.json`, which lists every installer with its SHA-256 and which the workflow signs with an Ed25519 key. An app installs only what a key in `apps/desktop/packaging/update-key.ts` signed, so a tag fails until that file names a key and the `release` environment holds its private key as the `UPDATE_SIGNING_KEY` secret. Make the key once, outside the repository, and follow what the command prints:

```sh
pnpm --filter @arcue/desktop update-key ~/arcue-update-key.pem
```

Keep the private key where it cannot be lost, such as a password manager: without it, installed apps cannot update, and everyone has to reinstall Arcue by hand. To change keys, run the command again and keep the old public key in the file until the apps that trust only it have updated. A prerelease never becomes the latest release, so installed apps update only to stable versions.

To publish a release, set `version` in `apps/desktop/package.json`, write what the release brings in `apps/desktop/release-notes/<version>.md`, merge both to main, and push the tag `v<version>` on a commit of main. A version is `x.y.z`, or `x.y.z-name` or `x.y.z-name.N` for a prerelease, such as `0.2.0-beta` or `0.2.0-beta.1`. Only the highest stable version becomes the latest release, which the install links in [INSTALL.md](INSTALL.md) download, so they need a stable release. A tag that does not match `version`, has no release notes file, or is not on main, fails every build. Delete it and tag again:

```sh
git push origin :refs/tags/v<version>
git tag -d v<version>
```

The release notes start with that file: a sentence or two, and a short list of what is new for people who use Arcue, as in `apps/desktop/release-notes/0.1.0.md`. The workflow adds a table that links each installer, how to open what is not signed, and how to check a download. GitHub then lists the pull requests merged since the last release, grouped by their labels as [`.github/release.yml`](.github/release.yml) says: `desktop`, `cli` and `fix` give them a heading, and `internal` leaves them out, for changes to tests, CI and tooling that people who use Arcue never see. Give each pull request one of those labels as it is merged, and create them once in the repository's Issues > Labels; Dependabot labels its own `internal`. You can still edit the notes on the release page once it is published.

The workflow replaces a draft release for the tag, which a failed run leaves behind. A run for a tag that is already released fails: delete the release first, or tag a new version.
