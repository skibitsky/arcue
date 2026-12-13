# round.json

A round folder holds `prompt.md`, the prompt as copied; `round.json`; and `<comment id>.png` for each comment with a screenshot.

```json
{
  "round": 4,
  "asset": {
    "path": "Assets/Hero/Hero.fbx",
    "version": "3f9a2c1d4e5b",
    "exporter": "Blender (stable FBX IO) 5.2.2 LTS",
    "fps": 60,
    "space": { "units": "m", "up": "+Y", "handedness": "right" }
  },
  "comments": [
    {
      "id": "c01k9qv3m4x7r2t8w5y6z0abcde",
      "number": 1,
      "text": "The thumb tip bends outward. Fold it back toward the palm.",
      "time": { "clip": "Armature|Charge", "clipDisplayName": "Charge", "frame": 34, "seconds": 0.567 },
      "target": {
        "kind": "region",
        "mesh": "Body",
        "meshPath": "Hero/Body",
        "vertices": [[812, 830], [845, 845]],
        "vertexCount": 20,
        "centroid": { "rest": [0.41, 1.02, 0.05], "posed": [0.38, 1.1, 0.12] },
        "bones": [{ "name": "Right_ThumbDistal", "share": 0.64 }]
      },
      "pose": { "joints": [{ "name": "Right_ThumbDistal", "path": "Hero/Armature/Hips/Right_ThumbDistal", "position": [0.4, 1.05, 0.07] }] },
      "camera": { "position": [0.6, 1.0, 0.4], "target": [0.4, 1.05, 0.07], "up": [0, 1, 0], "fov": 35, "label": "palm side, slightly below" },
      "screenshot": "c01k9qv3m4x7r2t8w5y6z0abcde.png",
      "madeOnVersion": "3f9a2c1d4e5b",
      "anchorState": "exact",
      "anchorVersion": "3f9a2c1d4e5b",
      "earlierMessages": []
    }
  ]
}
```

- `asset.path` is relative to the repository root, or absolute outside one.
- `target` is null for a comment about the whole model or motion. A `point` has the three `vertices` of one triangle and barycentric `weights`; the spot is their weighted sum, and `position` is that spot. A `region` lists its vertices as inclusive `[first, last]` ranges.
- Vertex numbers count the file's own vertices in the file's order, as `meshes[].vertices` from `arcue inspect <file> --json` counts them, not the vertices a renderer splits at seams. `meshPath` names the mesh; meshes from a composition's other files have paths such as `Rocks.fbx//Boulder1`.
- `time` is null for a comment about every pose; positions are then rest positions. Otherwise it has a `frame`, or `frames` as `[first, last]`.
- `time.sourceFrame`, or `sourceFrames` for a range, numbers that frame as the clip's file does, and the prompt adds it as `(file frame N)` where it differs. It is absent where Arcue doesn't know it, as for FBX files. For .blend files, see [blender.md](blender.md).
- `rest` is the rest pose; `posed` is at the comment's time, or null when Arcue didn't compute it. Positions are world space in meters, right-handed, with `asset.space.up` as the up axis: `+Y` unless the user chose Blender's `+Z` in Arcue's settings.
- `bones` give each bone's share of the target's skin weight. `pose.joints` are joint positions at the comment's time, or a range's first frame.
- With `anchorState` `exact` or `moved`, the vertex numbers refer to `asset.version`; `moved` means Arcue mapped the target onto a later version by position. With `detached`, no surface was near any more: the numbers refer to the older `anchorVersion`, so find the place by its rest positions.
- The screenshot, camera, bones, pose, `position` and `centroid` are from `madeOnVersion`, when the comment was made. On a reopened comment they show the problem before the earlier fix. `earlierMessages` holds what it said in earlier rounds; `text` is the latest.
- `camera.projection` is `orthographic` when the reviewer looked without perspective, as from a side view; it is absent for perspective. An orthographic view shows what the perspective camera would show at `target`.
- `parts` appears when the reviewer's view differed from the default: the LOD shown and the parts hidden, shown or isolated.
- `ghosts` appears when the screenshot shows the clip's poses at other frames as see-through ghosts: `before` lists the teal ones' frames and `after` the lilac ones'. In a looping clip or a range they wrap around, so a frame before can have a higher number.
- `warning` marks a comment made from an import warning, with its code, subject, file and detail.
- In a composition, `asset.files` lists each file with its version.
