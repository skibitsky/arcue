import type { Clip, SceneDescription } from "@arcue/scene";
import type { Material, Object3D } from "three";
import {
  Color,
  DoubleSide,
  Group,
  MeshBasicMaterial,
  MeshLambertMaterial,
  NotEqualStencilFunc,
  SkinnedMesh,
  Texture,
  Mesh as ThreeMesh,
  Vector3,
} from "three";
import type { Pose } from "../math/pose";
import { createPose, poseAt } from "../math/pose";
import { patchShaders, pickAlphaTest } from "./materials";
import type { MeshRuntime, Model } from "./model";
import { buildHierarchy, MODEL_STENCIL, poseObjects } from "./model";
import { colorBytes } from "./palette";

/** A pose of the model at another time: its time, color and strength, from 0 to 1. */
export interface GhostPose {
  seconds: number;
  color: string;
  opacity: number;
}

/** How much of a ghost's strength its faces keep where they face the camera; its outline keeps all of it. */
const FILL = 0.42;

const GHOST_FRAGMENT_PARS = /* glsl */ `
uniform vec3 ghostColor;
uniform float ghostOpacity;`;

/**
 * A flat tint with a stronger outline, so overlapping ghosts stay apart. It replaces the output after the color space
 * conversion, so the ghost shows the token's color.
 */
const GHOST_FRAGMENT = /* glsl */ `
{
  vec3 ghostView = isOrthographic ? vec3(0.0, 0.0, 1.0) : normalize(vViewPosition);
  float ghostFacing = clamp(abs(dot(normalize(normal), ghostView)), 0.0, 1.0);
  float ghostRim = pow(1.0 - ghostFacing, 1.6);
  gl_FragColor = vec4(ghostColor * (0.74 + 0.26 * ghostFacing), ghostOpacity * mix(${FILL.toFixed(2)}, 1.0, ghostRim));
}`;

interface GhostUniforms {
  ghostColor: { value: Color };
  ghostOpacity: { value: number };
}

/**
 * Ghosts draw only where the model left no stencil mark, so the model on screen always shows whole, and slightly
 * behind their depth, so a ghost lying on the model's surface does not flicker through it.
 */
function behindModel<T extends Material>(material: T): T {
  material.transparent = true;
  material.side = DoubleSide;
  material.forceSinglePass = true;
  material.polygonOffset = true;
  material.polygonOffsetFactor = 2;
  material.polygonOffsetUnits = 8;
  material.stencilWrite = true;
  material.stencilRef = MODEL_STENCIL;
  material.stencilFunc = NotEqualStencilFunc;
  return material;
}

function fillMaterial(uniforms: GhostUniforms): MeshLambertMaterial {
  const material = behindModel(new MeshLambertMaterial({ depthWrite: false }));
  patchShaders(material, "arcue-ghost", (shader) => {
    shader.uniforms.ghostColor = uniforms.ghostColor;
    shader.uniforms.ghostOpacity = uniforms.ghostOpacity;
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", `#include <common>${GHOST_FRAGMENT_PARS}`)
      .replace("#include <dithering_fragment>", `#include <dithering_fragment>${GHOST_FRAGMENT}`);
  });
  return material;
}

/** Writes only depth before the ghost's color, so a ghost hides its own far side and reads as one shape. */
function depthMaterial(): MeshBasicMaterial {
  return behindModel(new MeshBasicMaterial({ colorWrite: false }));
}

interface GhostMaterials {
  fill: Material;
  depth: Material;
}

/**
 * Takes over what a lit material leaves out: the triangles it does not draw, and the texels the ID pass cuts out of
 * it, so a ghost of a card or a mask shows the same shape as the model.
 */
function cutLike<T extends MeshLambertMaterial | MeshBasicMaterial>(material: T, lit: Material): T {
  material.visible = lit.visible;
  const alphaTest = pickAlphaTest(lit);
  if (lit.visible && alphaTest > 0 && "map" in lit && lit.map instanceof Texture) {
    material.map = lit.map;
    material.alphaTest = alphaTest;
  }
  return material;
}

/** Whether a lit material draws whole triangles, so a ghost can draw them with plain materials. */
function drawsWhole(lit: Material): boolean {
  return lit.visible && pickAlphaTest(lit) === 0;
}

interface GhostDraw {
  runtime: MeshRuntime;
  depth: ThreeMesh;
  fill: ThreeMesh;
  /** The ghost's own morph weights, for a mesh with morph targets. */
  weights: Float32Array | null;
}

/** One ghost: its own copy of the node hierarchy, posed at its time, drawing the model's geometry. */
class Ghost {
  readonly root = new Group();
  readonly objects: Object3D[];
  private readonly scene: SceneDescription;
  private readonly pose: Pose;
  private readonly draws: GhostDraw[] = [];
  private readonly materials: Material[] = [];
  private readonly uniforms: GhostUniforms = { ghostColor: { value: new Color() }, ghostOpacity: { value: 0 } };

  constructor(scene: SceneDescription, meshes: readonly MeshRuntime[]) {
    this.scene = scene;
    this.pose = createPose(scene);
    const { objects, skeletons } = buildHierarchy(scene, this.root);
    this.objects = objects;
    let shared: GhostMaterials | null = null;
    for (const runtime of meshes) {
      const parent = objects[runtime.node];
      if (!parent) continue;
      const morphs = runtime.morphs;
      const weights = morphs ? morphs.createWeights() : null;
      const make = (lit: Material | null): GhostMaterials => {
        const fill = fillMaterial(this.uniforms);
        const depth = depthMaterial();
        if (lit) {
          cutLike(fill, lit);
          cutLike(depth, lit);
        }
        if (morphs && weights) {
          morphs.patch(fill, weights);
          morphs.patch(depth, weights);
        }
        this.materials.push(fill, depth);
        return { fill, depth };
      };
      const plain = (): GhostMaterials => {
        if (weights) return make(null);
        shared ??= make(null);
        return shared;
      };
      let materials: { fill: Material | Material[]; depth: Material | Material[] };
      if (runtime.lit.every(drawsWhole)) {
        materials = plain();
      } else {
        const whole = plain();
        const groups = runtime.lit.map((lit) => (drawsWhole(lit) ? whole : make(lit)));
        materials = { fill: groups.map((group) => group.fill), depth: groups.map((group) => group.depth) };
      }
      const source = runtime.display;
      const skeletonIndex = runtime.data.skeleton;
      const skeleton = skeletonIndex === null ? undefined : skeletons[skeletonIndex];
      const create = (material: Material | Material[]): ThreeMesh => {
        if (source instanceof SkinnedMesh && skeleton) {
          const skinned = new SkinnedMesh(source.geometry, material);
          skinned.bind(skeleton, source.bindMatrix);
          skinned.frustumCulled = false;
          return skinned;
        }
        const rigid = new ThreeMesh(source.geometry, material);
        rigid.frustumCulled = source.frustumCulled;
        return rigid;
      };
      const depth = create(materials.depth);
      const fill = create(materials.fill);
      parent.add(depth, fill);
      this.draws.push({ runtime, depth, fill, weights });
    }
  }

  /** Poses the ghost and sets its look; `order` draws it after the ghosts with lower orders. */
  apply(clip: Clip | null, pose: GhostPose, order: number): void {
    poseAt(this.scene, clip, pose.seconds, this.pose);
    poseObjects(this.objects, this.pose);
    const [r, g, b] = colorBytes(pose.color);
    this.uniforms.ghostColor.value.setRGB(r / 255, g / 255, b / 255);
    this.uniforms.ghostOpacity.value = pose.opacity;
    for (const draw of this.draws) {
      if (draw.weights && draw.runtime.morphs) {
        draw.runtime.morphs.setWeights(this.pose.morphWeights[draw.runtime.index] ?? [], draw.weights);
      }
      draw.depth.renderOrder = 10 + order * 2;
      draw.fill.renderOrder = 11 + order * 2;
    }
    this.syncVisibility();
    this.root.updateMatrixWorld(true);
  }

  /** Draws the meshes the model draws. */
  syncVisibility(): void {
    for (const draw of this.draws) {
      draw.depth.visible = draw.runtime.visible;
      draw.fill.visible = draw.runtime.visible;
    }
  }

  dispose(): void {
    this.root.removeFromParent();
    for (const material of this.materials) material.dispose();
    const skeletons = new Set(
      this.draws.flatMap((draw) => (draw.fill instanceof SkinnedMesh ? [draw.fill.skeleton] : [])),
    );
    for (const skeleton of skeletons) skeleton.dispose();
  }
}

/**
 * Poses of a model at other times of its clip, drawn as see-through shapes around the model, which always shows whole
 * in front of them. They share the model's geometry, take no part in picking and cast no shadow.
 */
export class GhostLayer {
  readonly root = new Group();
  private readonly model: Model;
  private readonly ghosts: Ghost[] = [];
  /** The nodes whose movement places a ghost's label: the joints, or the nodes with meshes in a model without any. */
  private readonly markers: number[];
  private shown = 0;

  constructor(model: Model) {
    this.model = model;
    this.root.name = "ghosts";
    const joints = new Set(model.scene.skeletons.flatMap((skeleton) => skeleton.joints));
    this.markers = joints.size > 0 ? [...joints] : model.meshes.map((runtime) => runtime.node);
  }

  /** Shows a ghost for each pose; later poses draw over earlier ones. */
  set(poses: readonly GhostPose[], clip: Clip | null): void {
    while (this.ghosts.length < poses.length) {
      this.ghosts.push(new Ghost(this.model.scene, this.model.meshes));
    }
    this.shown = poses.length;
    this.ghosts.forEach((ghost, index) => {
      const pose = poses[index];
      if (!pose) {
        ghost.root.removeFromParent();
        return;
      }
      if (ghost.root.parent !== this.root) this.root.add(ghost.root);
      ghost.apply(clip, pose, index);
    });
  }

  /** Draws the meshes the model draws, after its part view changed. */
  syncVisibility(): void {
    for (const ghost of this.ghosts.slice(0, this.shown)) ghost.syncVisibility();
  }

  /**
   * Where to put each shown ghost's label, in world space: at the marker node that shows farthest on screen from the
   * model's own markers, which is where the ghost stands out from the model the most. `project` gives a point's place
   * on screen, or null when it is off screen.
   */
  labelPoints(project: (point: Vector3) => { x: number; y: number } | null): (Vector3 | null)[] {
    if (this.shown === 0) return [];
    const worlds = this.model.worlds;
    const point = new Vector3();
    const onModel = this.markers.flatMap((node) => {
      const offset = node * 16;
      point.set(worlds[offset + 12] ?? 0, worlds[offset + 13] ?? 0, worlds[offset + 14] ?? 0);
      const projected = project(point);
      return projected ? [projected] : [];
    });
    return this.ghosts.slice(0, this.shown).map((ghost) => {
      let best: Vector3 | null = null;
      let farthest = -1;
      for (const node of this.markers) {
        const object = ghost.objects[node];
        if (!object) continue;
        point.setFromMatrixPosition(object.matrixWorld);
        const projected = project(point);
        if (!projected) continue;
        let nearest = Number.POSITIVE_INFINITY;
        for (const other of onModel) {
          nearest = Math.min(nearest, (other.x - projected.x) ** 2 + (other.y - projected.y) ** 2);
        }
        if (nearest > farthest) {
          farthest = nearest;
          best = point.clone();
        }
      }
      return best;
    });
  }

  dispose(): void {
    this.root.removeFromParent();
    for (const ghost of this.ghosts) ghost.dispose();
    this.ghosts.length = 0;
    this.shown = 0;
  }
}
