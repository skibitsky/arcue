# Showing other files with a model

Arcue can load FBX and .blend files together. Each extra file prefixes its clips, meshes and parts with its path from the model's folder and `//`. Use the full clip name, such as `Animations/Hero_Locomotion.fbx//Armature|Walk` or `Hero@Walk.blend//Walk`.

For animations, a sibling named `<model name>@<anything>.fbx` or `.blend` joins automatically. For example, `Hero@Walk.blend` adds clips to `Hero.fbx`.

## Composition file

Open the model first so Arcue creates its review folder. Edit `composition.json` there and Arcue reloads the view.

- In a repository use `.arcue/reviews/<repo-relative model path>/composition.json`, such as `.arcue/reviews/Assets/Hero/Hero.fbx/composition.json`. Arcue writes `*` to `.arcue/.gitignore` when creating the folder.
- Outside a repository use `reviews/<model path without its root>/` under Arcue's data folder, such as `reviews/C/Art/Hero.fbx/` for `C:\Art\Hero.fbx`. The data folder is `$ARCUE_USER_DATA` if set, otherwise `~/Library/Application Support/Arcue` on macOS, `%APPDATA%\Arcue` on Windows, or `Arcue` under `$XDG_CONFIG_HOME` or `~/.config` on Linux.

```json
{
  "version": 1,
  "animations": ["Animations/Hero_Locomotion.fbx"],
  "attach": [{ "file": "Props/Sword.fbx", "bone": "Hand.R" }, { "file": "Rocks.fbx" }],
  "materials": { "Body": { "baseColor": "Textures/Body_Color.png", "normal": "Textures/Body_Normal.png" } },
  "hidden": ["Rocks.fbx//Boulder2"]
}
```

Use `/` in paths relative to the model's folder. Keep model files inside the repository or, outside one, within the model's folder and its subfolders. Avoid symbolic links.

- `animations` loads only the clips and matches bones by name. A [linked rig](blender.md) contributes no clips.
- `attach` adds a file or one `node` and its children. Place a prop at the model's rest pose, using the scene's start frame for a .blend. Set `bone` to follow a model bone by name or path.
- `materials` overrides textures by material name and slot. Slots include `baseColor`, `normal`, `roughness`, `metalness` and `emissive`.
- `hidden` lists part IDs to hide initially.

Use `arcue inspect <model> --json` for `parts` and `bones`. Choose a bone without a `<file>//` prefix. Check `members` for each file's role and availability, and `warnings` for problems.
