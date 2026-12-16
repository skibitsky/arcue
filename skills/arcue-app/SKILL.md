---
name: arcue-app
description: Edit a model from comments in Arcue's agent chat. Read before changing a model or its files.
---

# Editing from comments

Start with the message's `<arcue-review>`. Use its absolute model path or get it from `list_models`. The [round file](references/round-json.md) can give a relative path. Where a reference says `arcue inspect <file> --json`, use `inspect_model` with `json: true`.

1. If `meshPath` or `time.clip` starts with `<file>//`, edit that file relative to the model's folder. See [compositions](references/composition.md).
2. Keep the model open so Arcue retains the earlier version. For a .blend or a Blender export, read the [Blender guide](references/blender.md) first. Save a .blend in place. For FBX, edit its source and re-export over the file. Preserve vertex order whenever possible so pins stay attached.
3. Use `open_model` to compare at the comment's frame. For a range use its first frame. If `time` is null, omit both clip and frame. Check the posed view for unintended changes.
4. Report what changed by comment number. Only resolve or reopen comments when asked.

## Example calls

For the example round, substitute the actual path and comment ID. Use only the calls you need.

```json
[
  { "name": "list_models", "arguments": {} },
  { "name": "get_comments", "arguments": { "path": "/project/Assets/Hero/Hero.fbx", "comments": ["c01k9qv3m4x7r2t8w5y6z0abcde"] } },
  { "name": "inspect_model", "arguments": { "path": "/project/Assets/Hero/Hero.fbx", "json": true } },
  { "name": "open_model", "arguments": { "path": "/project/Assets/Hero/Hero.fbx", "clip": "Armature|Charge", "frame": 34, "compare": true } },
  { "name": "screenshot", "arguments": { "path": "/project/Assets/Hero/Hero.fbx", "comment": "c01k9qv3m4x7r2t8w5y6z0abcde" } }
]
```
