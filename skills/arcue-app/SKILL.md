---
name: arcue-app
description: How to work on a model with the person in Arcue's agent chat, through Arcue's own tools. Read it before you change a model or its files.
---

# Working in Arcue

The person reviews 3D models and animations in Arcue. They place or paint comments on the model at a frame and send them with a message. Arcue's tools reach the Arcue they are looking at; the `arcue` command can't reach it from your sandbox. Where the references below say `arcue inspect` or `arcue open`, call `inspect_model` or `open_model`.

## Fixing a model from comments

1. Each comment in `<arcue-review>` comes with its vertices, bones, frame and camera, and its screenshot is attached. The round folder named there holds `round.json`, with every detail; see [references/round-json.md](references/round-json.md). `get_comments` reads the comments again.
2. A comment's file is the model, or, for a comment whose `meshPath` or `time.clip` starts with `<file>//`, that file in the model's folder. Read [references/blender.md](references/blender.md) first when that file is a .blend or an FBX that Blender exported.
3. Fix the file. Fix a .blend in Blender and save it in place; there is no export. Fix an FBX in what it is exported from and export over it. Arcue reloads the file and carries the comments over. Leave the model open in Arcue, so it holds the version before your fix.
4. Show the result: call `open_model` with `compare: true` and a comment's `clip` and `frame`, the first frame of a range, or neither when its time is null. Arcue shows your version beside the one before, with one camera, and says which meshes moved at rest and how far. Check that only what the comments asked for moved; `screenshot` renders the view when you need to see it.
5. Tell the person what you changed, by comment number, in a few plain words, without naming this guide or your tools. They resolve or reopen comments in Arcue; resolve one only when they ask.

## Keep in mind

- Give Arcue's tools the model's absolute path, as `<arcue-review>` and `list_models` give it: the folder you work in follows the model on the person's screen, so a relative path can name another model.
- Arcue tells you where Blender is on this computer and which version each is. Run Blender by those paths: for a .blend, the version that saved it, else the newest. When Arcue found none and you find Blender, give its path to `remember_blender`.
- Composition files are the only files you write in `.arcue/`; see [references/composition.md](references/composition.md).
- When a fix needs no new geometry, move vertices rather than adding, removing or reordering vertices or faces, so comments keep their exact vertices.
