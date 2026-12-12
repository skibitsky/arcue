import { DEFAULT_GHOSTS } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import type { GhostFrameInput } from "./ghost-frames";
import { ghostFrames, ghostFramesBySide, ghostStep } from "./ghost-frames";

const input = (overrides: Partial<GhostFrameInput> = {}): GhostFrameInput => ({
  settings: { ...DEFAULT_GHOSTS, step: 5 },
  last: 54,
  fps: 30,
  frame: 22,
  range: null,
  loop: false,
  ...overrides,
});

const frames = (overrides: Partial<GhostFrameInput>) => ghostFrames(input(overrides)).map((ghost) => ghost.frame);

describe("ghostStep", () => {
  it("is about a tenth of a second when unset", () => {
    expect(ghostStep({ step: null }, 30)).toBe(3);
    expect(ghostStep({ step: null }, 24)).toBe(2);
    expect(ghostStep({ step: null }, 60)).toBe(6);
    expect(ghostStep({ step: null }, 5)).toBe(1);
    expect(ghostStep({ step: 4 }, 60)).toBe(4);
  });
});

describe("ghostFrames around the frame", () => {
  it("steps back and forward, nearest first on each side", () => {
    expect(ghostFrames(input())).toEqual([
      { frame: 17, side: "before", distance: 0 },
      { frame: 12, side: "before", distance: 1 },
      { frame: 27, side: "after", distance: 0 },
      { frame: 32, side: "after", distance: 1 },
    ]);
  });

  it("stops at the clip's ends without looping", () => {
    expect(frames({ frame: 3 })).toEqual([8, 13]);
    expect(frames({ frame: 52 })).toEqual([47, 42]);
  });

  it("wraps around the clip while looping", () => {
    expect(frames({ frame: 3, loop: true })).toEqual([53, 48, 8, 13]);
  });

  it("stays inside the selected range and wraps in it, as playback always loops there", () => {
    const range = { start: 10, end: 30 };
    expect(frames({ frame: 12, range })).toEqual([28, 23, 17, 22]);
    expect(frames({ frame: 12, range, loop: true })).toEqual([28, 23, 17, 22]);
  });

  it("uses the whole clip when the frame is outside the range", () => {
    expect(frames({ frame: 40, range: { start: 10, end: 20 } })).toEqual([35, 30, 45, 50]);
  });

  it("never draws the frame on screen or a frame twice", () => {
    const settings = { ...DEFAULT_GHOSTS, before: 3, after: 3, step: 2 };
    expect(frames({ settings, last: 4, frame: 2, loop: true })).toEqual([0, 3, 4, 1]);
  });

  it("draws nothing for a clip of one frame", () => {
    expect(frames({ last: 0, frame: 0 })).toEqual([]);
  });
});

describe("ghostFrames across a range", () => {
  const settings = { ...DEFAULT_GHOSTS, mode: "across" as const, poses: 5 };

  it("spreads the poses over the whole clip, split at the frame on screen", () => {
    expect(ghostFrames(input({ settings, frame: 20 }))).toEqual([
      { frame: 14, side: "before", distance: 0 },
      { frame: 0, side: "before", distance: 1 },
      { frame: 27, side: "after", distance: 0 },
      { frame: 41, side: "after", distance: 0.5 },
      { frame: 54, side: "after", distance: 1 },
    ]);
  });

  it("spreads them over the selected range and leaves out the frame on screen", () => {
    expect(frames({ settings, frame: 4, range: { start: 4, end: 40 } })).toEqual([13, 22, 31, 40]);
  });

  it("draws each frame once in a range shorter than the poses", () => {
    expect(frames({ settings, frame: 0, range: { start: 10, end: 12 } })).toEqual([10, 11, 12]);
  });
});

describe("ghostFramesBySide", () => {
  it("sorts each side ascending", () => {
    expect(ghostFramesBySide(ghostFrames(input()))).toEqual({ before: [12, 17], after: [27, 32] });
  });
});
