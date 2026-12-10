import type { PaneSplit, PaneTree } from "@arcue/protocol";
import { isPaneSplit, paneLeaves } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import { arrangePanes, clampShare, evenShare, layoutOf, layoutTree, removePaneAt, splitPaneAt } from "./pane-tree";

const columns = (first: PaneTree<string>, second: PaneTree<string>, share = 0.5): PaneSplit<string> => ({
  split: "columns",
  share,
  first,
  second,
});
const rows = (first: PaneTree<string>, second: PaneTree<string>, share = 0.5): PaneSplit<string> => ({
  split: "rows",
  share,
  first,
  second,
});

describe("pane trees", () => {
  it("splits a pane with the new one right of it or below it, and keeps the splits off its way", () => {
    const tree = splitPaneAt(splitPaneAt<string>("a", 0, "columns", "b"), 0, "rows", "c");
    expect(tree).toEqual(columns(rows("a", "c"), "b"));
    expect(paneLeaves(tree)).toEqual(["a", "c", "b"]);
    const kept = rows("c", "d");
    const split = splitPaneAt(columns("a", kept), 0, "columns", "b");
    expect(split).toMatchObject({ first: columns("a", "b") });
    expect(isPaneSplit(split) && split.second).toBe(kept);
  });

  it("closes a pane into the other part of its split and names the pane beside it", () => {
    const tree = columns("a", rows("b", columns("c", "d")));
    expect(removePaneAt(tree, 0)).toEqual({ tree: rows("b", columns("c", "d")), beside: 0 });
    expect(removePaneAt(tree, 1)).toEqual({ tree: columns("a", columns("c", "d")), beside: 1 });
    expect(removePaneAt(tree, 3)).toEqual({ tree: columns("a", rows("b", "c")), beside: 2 });
    expect(removePaneAt(tree, 4)).toBeNull();
    expect(removePaneAt("a", 0)).toBeNull();
  });

  it("names the layout menu's arrangements whatever their shares", () => {
    expect(layoutOf("a")).toBe("single");
    expect(layoutOf(columns("a", "b", 0.2))).toBe("columns");
    expect(layoutOf(rows("a", "b"))).toBe("rows");
    expect(layoutOf(layoutTree("quad", ["a", "b", "c", "d"]))).toBe("quad");
    expect(layoutOf(columns(rows("a", "b"), rows("c", "d")))).toBeNull();
    expect(layoutOf(columns("a", rows("b", "c")))).toBeNull();
    expect(layoutOf(columns(columns("a", "b"), columns("c", "d")))).toBeNull();
  });

  it("gives every pane along a line the same room, as Ghostty's equalize does", () => {
    expect(evenShare(columns("a", columns("b", "c")))).toBeCloseTo(1 / 3);
    expect(evenShare(columns("a", rows("b", "c")))).toBe(0.5);
    expect(evenShare(columns(columns("a", rows("b", "c")), "d"))).toBeCloseTo(2 / 3);
  });

  it("keeps every pane of a moved split at least 120 pixels wide, with the shares inside it kept", () => {
    const tree = columns("a", columns("b", "c", 0.25));
    expect(clampShare(tree, 0.1, 1000)).toBe(0.12);
    expect(clampShare(tree, 0.9, 1000)).toBe(0.52);
    expect(clampShare(tree, 0.9, 200)).toBe(0.5);
  });

  it("places panes and lines, and groups lines that meet where one ends on another", () => {
    const arranged = arrangePanes(rows(columns("a", "b", 0.25), columns("c", "d")), 400, 300);
    expect(arranged.rects).toEqual([
      { x: 0, y: 0, width: 100, height: 150 },
      { x: 100, y: 0, width: 300, height: 150 },
      { x: 0, y: 150, width: 200, height: 150 },
      { x: 200, y: 150, width: 200, height: 150 },
    ]);
    expect(arranged.lines.map(({ axis, at, from, to }) => ({ axis, at, from, to }))).toEqual([
      { axis: "y", at: 150, from: 0, to: 400 },
      { axis: "x", at: 100, from: 0, to: 150 },
      { axis: "x", at: 200, from: 150, to: 300 },
    ]);
    expect(arranged.junctions).toEqual([
      { x: 100, y: 150, lines: [0, 1] },
      { x: 200, y: 150, lines: [0, 2] },
    ]);
    expect(arrangePanes(layoutTree("quad", ["a", "b", "c", "d"]), 400, 300).junctions).toEqual([
      { x: 200, y: 150, lines: [0, 1, 2] },
    ]);
  });
});
