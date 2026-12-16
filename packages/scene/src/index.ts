export type {
  CameraAnchor,
  CameraProjection,
  IndexRange,
  RegionAnchor,
  SpatialAnchor,
  SurfaceAnchor,
  TimeAnchor,
} from "./anchor";
export type { Clip, Interpolation, Track, TrackProperty } from "./clip";
export { cleanClipName, clipNames, displayNames, UNNAMED_CLIP } from "./clip";
export type { Composition, CompositionAttachment, CompositionMember, CompositionTexture } from "./composition";
export { composeScene, findNode, MEMBER_SEPARATOR, memberPath, splitMemberPath } from "./composition";
export type { MeshChange, MeshDiff, SceneDiff } from "./diff";
export { diffScenes, MOVED_SHARE } from "./diff";
export type { TopologyFingerprint, TopologyInput } from "./fingerprint";
export { sameTopology, topologyFingerprint } from "./fingerprint";
export type { Barycentric, NearestVertex, SurfacePoint } from "./geometry";
export { closestPointOnTriangle, closestSurfacePoint, nearestVertex, sourceIndices } from "./geometry";
export { fileNameOf, imageMimeType } from "./image";
export type { FoundFile, Importer, ImportRequest, StoredPath } from "./importer";
export { findImporter, parseStoredPath } from "./importer";
export type {
  AlphaMode,
  Material,
  Texture,
  TextureAlpha,
  TextureColorSpace,
  TextureOverride,
  TextureRef,
  TextureRefKey,
  TextureSampling,
  TextureSlot,
  UvTransform,
  VertexColorUse,
  WrapMode,
} from "./material";
export { TEXTURE_REF_KEYS, TEXTURE_REF_NAMES, TEXTURE_SLOT_KEYS, TEXTURE_SLOTS } from "./material";
export type { MaterialSlot, MaterialSlots, SlotState } from "./material-slots";
export { materialSlots, missingSlots } from "./material-slots";
export type { Bounds, Quat, Vec3, Vec4 } from "./math";
export { boundsOfPoints } from "./math";
export type { MaterialGroup, Mesh, MorphTarget, SkinWeights, UvSet } from "./mesh";
export type { NamedNode, NodeKind, SceneNode } from "./node";
export { buildNodePaths, MAX_NODE_DEPTH, nestsTooDeep, UNNAMED_NODE } from "./node";
export type { PartLevel, PartNode, PartRole, PartView, ScenePart } from "./parts";
export {
  defaultPartView,
  defaultViewBounds,
  describeParts,
  isDefaultPartView,
  isolationAsVisibility,
  knownPartView,
  levelFor,
  lodLevels,
  partRoleOf,
  partShown,
  partShownIn,
  shownByDefault,
  viewBounds,
  visibleMeshes,
  withPartVisible,
} from "./parts";
export type { Pose } from "./pose";
export { clampToClip, createPose, poseAt, worldMatrices } from "./pose";
export { countInRanges, decodeRanges, encodeRanges, rangesContain, rangesWithin } from "./ranges";
export type { SceneDescription } from "./scene";
export { collectTransferables } from "./scene";
export type { Skeleton } from "./skeleton";
export { skeletonNodes } from "./skeleton";
export type { MeshPose, PosedMesh } from "./skinning";
export {
  jointMatrices,
  meshPoseAt,
  meshSkinMatrices,
  PosedVertexCache,
  posedVertex,
  representativeVertices,
} from "./skinning";
export type {
  AxisDirection,
  CoordinateAxes,
  Exporter,
  ImportWarning,
  ImportWarningCode,
  ImportWarningExtra,
  ImportWarningSeverity,
  ImportWarningSubject,
  ImportWarningSubjectKind,
  SourceFormat,
  SourceInfo,
  Space,
  SpaceConversion,
  TextureUse,
} from "./source";
export { describeTextureUses, importWarning, importWarningSeverity, SCENE_SPACE } from "./source";
export type { SubjectRef } from "./subject";
export { subjectMeshes } from "./subject";
export type { TextureFile, TextureResolver } from "./textures";
export { createTextureResolver } from "./textures";
export {
  frameCountFor,
  frameToSeconds,
  isKeyedEveryFrame,
  lastFrame,
  mergeKeyTimes,
  secondsToFrame,
} from "./time";
export { restWorldMatrices } from "./transform";
export { unshownUvSetWarnings, VIEWPORT_UV_SETS } from "./uv-sets";
export { VertexIndex } from "./vertex-index";
export { viewLabel } from "./view-label";
