import type { GhostFrames, GhostSettings } from "@arcue/protocol";

/** A ghost's frame, whether it comes before or after the frame on screen, and its place among the ghosts on its side. */
export interface GhostFrame {
  frame: number;
  side: "before" | "after";
  /** 0 for the ghost nearest the frame on screen on its side, up to 1 for the farthest. */
  distance: number;
}

export interface GhostFrameInput {
  settings: GhostSettings;
  /** The clip's last frame; frames run from 0 to it. */
  last: number;
  fps: number;
  /** The frame on screen. */
  frame: number;
  /** The frames playback loops in, when a range is selected. */
  range: { start: number; end: number } | null;
  /** Playback loops, so ghosts around a frame near an end wrap around to the other end, as they do inside a range. */
  loop: boolean;
}

/** The frames between ghosts around the frame on screen: the setting, or about a tenth of a second. */
export function ghostStep(settings: Pick<GhostSettings, "step">, fps: number): number {
  return settings.step ?? Math.max(1, Math.round((fps > 0 ? fps : 30) / 10));
}

/**
 * The frames to draw ghosts at. "around" steps back and forward from the frame on screen, inside the range it plays in,
 * wrapping around as playback does: always inside a range, in the clip only while it loops. "across" spreads the poses evenly over the
 * range, or the whole clip. A ghost never sits on the frame on screen, and no frame is drawn twice.
 */
export function ghostFrames({ settings, last, fps, frame, range, loop }: GhostFrameInput): GhostFrame[] {
  if (!(last > 0)) return [];
  const inRange = range !== null && frame >= range.start && frame <= range.end;
  const across = settings.mode === "across";
  const start = range && (across || inRange) ? range.start : 0;
  const end = range && (across || inRange) ? range.end : last;
  const taken = new Set([frame]);
  const sides: Record<GhostFrame["side"], number[]> = { before: [], after: [] };
  const add = (candidate: number | null, side: GhostFrame["side"]) => {
    if (candidate === null || taken.has(candidate)) return;
    taken.add(candidate);
    sides[side].push(candidate);
  };
  if (across) {
    const count = Math.min(settings.poses, end - start + 1);
    const poses = Array.from({ length: count }, (_, index) =>
      count === 1 ? start : Math.round(start + ((end - start) * index) / (count - 1)),
    );
    for (const pose of poses.filter((pose) => pose < frame).reverse()) add(pose, "before");
    for (const pose of poses.filter((pose) => pose > frame)) add(pose, "after");
  } else {
    const step = ghostStep(settings, fps);
    const span = end - start + 1;
    const at = (offset: number): number | null => {
      const candidate = frame + offset;
      if (candidate >= start && candidate <= end) return candidate;
      if (!(loop || inRange) || Math.abs(offset) >= span) return null;
      return start + ((((candidate - start) % span) + span) % span);
    };
    for (let index = 1; index <= settings.before; index++) add(at(-index * step), "before");
    for (let index = 1; index <= settings.after; index++) add(at(index * step), "after");
  }
  return (["before", "after"] as const).flatMap((side) =>
    sides[side].map((ghost, index, list) => ({
      frame: ghost,
      side,
      distance: list.length > 1 ? index / (list.length - 1) : 0,
    })),
  );
}

/** Ghost frames by side, each ascending, as comments and screenshots report them. */
export function ghostFramesBySide(ghosts: readonly GhostFrame[]): GhostFrames {
  const side = (name: GhostFrame["side"]) =>
    ghosts
      .filter((ghost) => ghost.side === name)
      .map((ghost) => ghost.frame)
      .sort((a, b) => a - b);
  return { before: side("before"), after: side("after") };
}
