<h1><img src="assets/branding/png/arcue-rounded-128.png" width="40" align="top" alt=""> Arcue</h1>

**Review, test and polish your 3D game assets together with your AI agent.**

Arcue is where you and your agent work on models and animations side by side. Play through clips, check LODs and import warnings, and leave comments right on the model. Your agent gets the exact vertices, bones, frame, camera and a screenshot. When it changes the model, Arcue reloads it with your comments still in place.

https://github.com/user-attachments/assets/cbef69b8-c7e6-4593-bdf7-054b418fe986

[Try it in your browser](https://arcue-web.skibitsky.workers.dev) · [Add it to your agent app](#use-it-with-agent-apps) · [Download the desktop app](https://github.com/skibitsky/arcue/releases/latest)

Arcue is in early development. It opens FBX and Blender files.

## How it works

1. Open an FBX or `.blend` file, or ask your agent to open it.
2. Click or paint on the model, at any frame of any clip, and write a comment.
3. Hand the comments to your agent. Arcue adds the vertices, bones, frame, camera and a screenshot.
4. The agent makes the changes and can show you the result at the same frame. Resolve each comment, or reply with a follow-up.

## What it's for

- Building characters, rigs and animations with an agent that works in Blender.
- Reviewing props and characters on their way into your game, including models an AI generated.
- Checking a file's LODs, textures, clips and import warnings before it reaches the engine.

## Features

- **Comments on the model itself.** Pin a point or paint a region, on one frame, a range or the whole model.
- **All the context, automatically.** Each comment carries the vertices, bones, frame, camera and a screenshot.
- **Comments that survive re-exports.** Change the mesh, and your comments stay pinned to the same spot.
- **Many files, one view.** Combine a mesh with its animation files, props on bones and alternative parts. `model@clip.fbx` files join on their own.
- **The whole hierarchy.** See every part and file in the outline. Hide, isolate, or drag a prop onto a bone.
- **LODs, collision and sockets.** Switch LODs with their triangle counts. `UCX_` collision meshes start hidden, and `SOCKET_` parts are recognized.
- **Animation.** Clips, shape keys, 0.25× to 2× speed, frame stepping and looping ranges.
- **Ghosts.** See the poses before and after the frame, or across a clip, as see-through shapes behind the model. Comment screenshots keep them.
- **FBX and Blender files.** Open `.blend` files directly, with no export step.
- **Live reload.** Every export shows up on its own, and reviews follow renamed files, even through Unity GUIDs.
- **Warnings your agent can fix.** Copy missing textures and import problems as a prompt in one click.
- **Inspection views.** Lit, clay and wireframe, a skeleton overlay, and triangle and bone counts.
- **Split views.** Watch one model from several cameras at the same frame, with front, side and top views in perspective or orthographic.
- **Version compare.** Put a new export beside an earlier one, with one camera and timeline and a heatmap of the changes.

## Ways to use it

| Where | How |
|---|---|
| Claude Code and Codex | [Install the plugin](#use-it-with-agent-apps). Arcue opens in the app's built-in browser, right next to the conversation. |
| Claude chat | [Add Arcue to Claude](#claude-chat). Models open in the conversation, and your comments go to the chat in one click. |
| Other agents and terminals | [Install the desktop app](INSTALL.md#desktop-app), which puts the `arcue` command on your PATH. It reloads a model every time you export it, and keeps reviews in `.arcue/` in your repository. |
| Just trying it | Open the [web version](https://arcue-web.skibitsky.workers.dev) and drop in a file or pick a sample. Comments stay in the tab until you reload. |

## Use it with agent apps

The quickest way is to ask your agent:

```text
Set up Arcue for me: https://github.com/skibitsky/arcue/blob/main/INSTALL.md
```

The Arcue plugin teaches your agent to open models in Arcue, read your comments and check its own changes. In the Code tab of the Claude desktop app and in the Codex app, Arcue opens in the built-in browser. Everywhere else, it opens in the desktop app. When that app has never run or can't start, or Arcue in the browser runs or ran last, your agent gives you the address of Arcue in the browser instead.

### Claude Code

```sh
claude plugin marketplace add skibitsky/arcue#plugin
claude plugin install arcue@arcue
```

Run these in a terminal. The Code tab of the Claude desktop app uses the same plugins.

### Codex

```sh
codex plugin marketplace add skibitsky/arcue@plugin
codex plugin add arcue@arcue
```

### Claude chat

In chats in the Claude desktop app, models open in the conversation. Comment on them there and send your comments to the chat in one click.

Install the [desktop app](INSTALL.md#desktop-app), choose **Add to Claude…** in the Arcue menu on macOS or the Help menu elsewhere, then quit and reopen Claude. Without the desktop app, open [`Arcue.mcpb`](https://github.com/skibitsky/arcue/releases/latest/download/Arcue.mcpb) instead. [More about the MCP server](INSTALL.md#mcp-server).

### Other agents

Use the desktop app, and paste each round of comments into your agent. Add the Arcue skill so the agent can read the full review data and screenshots:

```sh
npx skills add skibitsky/arcue
```

The [desktop app](INSTALL.md#desktop-app) puts the `arcue` command on your PATH, so the agent can also open models at a clip and frame and inspect files, in bash, zsh, Git Bash or PowerShell.

## Build it into your own workflow

- **The `arcue` command.** `arcue open` shows a model at a clip and frame, `arcue serve --detach` runs Arcue in any browser on your own files beside the desktop app, `arcue stop` stops it, and `arcue inspect --json` lists a file's meshes, bones, clips, materials and import warnings. It comes with the desktop app and the plugin. Call it from scripts, CI or your own tools.
- **The MCP server.** `arcue mcp` gives any MCP app tools to list the open models, read and send a model's comments with their screenshots, resolve or reopen them, show models, render screenshots and inspect files. In apps that show MCP Apps, comments and inspections appear as cards, and models open in a view in the conversation. In the Claude desktop app, choose Add to Claude in Arcue's menu, or open the `Arcue.mcpb` from a release. [Set it up](INSTALL.md#mcp-server).
- **Review files.** Every copied prompt is also saved as [`round.json`](skills/arcue/references/round-json.md) with its screenshots in `.arcue/reviews/`, so any script can read the feedback.
- **Composition files.** A [`composition.json`](skills/arcue/references/composition.md) loads animation files, attachments and textures together with a model.
- **Commands.** Every action in Arcue is a typed command with a JSON Schema in [`packages/protocol`](packages/protocol). The window, the `arcue` command and its MCP server call the same commands.

## Roadmap

- glTF and GLB files, then OBJ and USD.
- Feedback that arrives in your Codex session, without copy and paste.
- Lighting presets and custom environments.
- A pose tool: rotate a bone to show the pose you want.
- Blender, Unity and Tripo integrations.
- Several reviewers on one model.

## Run from source

You need Node 22.12 or later and pnpm.

```sh
pnpm install
pnpm dev                              # web version at http://localhost:5173
pnpm --filter @arcue/desktop dev      # desktop app
pnpm --filter @arcue/desktop package  # desktop app with its arcue command, in apps/desktop/out
```

[CONTRIBUTING.md](CONTRIBUTING.md) covers tests and the rest of the development setup.

## License

[MIT](LICENSE)
