import { isPaneSplit, type PaneSplit, type PaneTree, type SplitAxis, type ViewLayout } from "@arcue/protocol";

/** The narrowest or lowest a pane gets while a line between panes moves, in CSS pixels. */
export const MIN_PANE = 120;

export interface PaneRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The line a split draws between its parts. */
export interface PaneLine<Pane> {
  split: PaneSplit<Pane>;
  /** "x" for a line between columns, which moves left and right; "y" for a line between rows. */
  axis: "x" | "y";
  /** Where the line sits on its axis, in CSS pixels from the view's left or top. */
  at: number;
  /** Where it starts and ends along the other axis. */
  from: number;
  to: number;
  /** Where the split starts on the line's axis, and its length there. */
  start: number;
  length: number;
}

/** A point where lines meet, as where a line ends on another, which a drag moves together. */
export interface PaneJunction {
  x: number;
  y: number;
  /** The lines that meet there, by their place in `PaneArrangement.lines`. */
  lines: number[];
}

/** Where a tree's panes and lines sit in a view: whole pixels, panes in the tree's order and lines in its splits' order. */
export interface PaneArrangement<Pane> {
  rects: PaneRect[];
  lines: PaneLine<Pane>[];
  junctions: PaneJunction[];
}

export function mapPanes<Pane, Mapped>(
  tree: PaneTree<Pane>,
  map: (pane: Pane, index: number) => Mapped,
): PaneTree<Mapped> {
  let index = 0;
  const visit = (node: PaneTree<Pane>): PaneTree<Mapped> =>
    isPaneSplit(node)
      ? { split: node.split, share: node.share, first: visit(node.first), second: visit(node.second) }
      : map(node, index++);
  return visit(tree);
}

/** Every split of a tree, each before the splits inside it. */
export function paneSplits<Pane>(tree: PaneTree<Pane>): PaneSplit<Pane>[] {
  return isPaneSplit(tree) ? [tree, ...paneSplits(tree.first), ...paneSplits(tree.second)] : [];
}

/** The tree of a layout menu arrangement, with its panes in order: left to right, then down. */
export function layoutTree<Pane>(layout: ViewLayout, panes: readonly Pane[]): PaneTree<Pane> {
  const pane = (index: number): Pane => {
    const found = panes[index];
    if (found === undefined) throw new Error(`The ${layout} layout needs pane ${index}.`);
    return found;
  };
  const half = (split: SplitAxis, first: PaneTree<Pane>, second: PaneTree<Pane>): PaneSplit<Pane> => ({
    split,
    share: 0.5,
    first,
    second,
  });
  if (layout === "columns" || layout === "rows") return half(layout, pane(0), pane(1));
  if (layout === "quad") return half("rows", half("columns", pane(0), pane(1)), half("columns", pane(2), pane(3)));
  return pane(0);
}

/** The layout menu arrangement a tree has, whatever its shares, or null for any other. */
export function layoutOf<Pane>(tree: PaneTree<Pane>): ViewLayout | null {
  if (!isPaneSplit(tree)) return "single";
  const { first, second } = tree;
  if (!isPaneSplit(first) && !isPaneSplit(second)) return tree.split;
  const rows = (node: PaneTree<Pane>) =>
    isPaneSplit(node) && node.split === "columns" && !isPaneSplit(node.first) && !isPaneSplit(node.second);
  return tree.split === "rows" && rows(first) && rows(second) ? "quad" : null;
}

/**
 * Splits the pane at `index` in two, with `added` right of it for columns or below it for rows. Splits off the way to
 * that pane stay the same objects.
 */
export function splitPaneAt<Pane>(tree: PaneTree<Pane>, index: number, split: SplitAxis, added: Pane): PaneTree<Pane> {
  const visit = (node: PaneTree<Pane>, offset: number): PaneTree<Pane> => {
    if (!isPaneSplit(node)) return offset === index ? { split, share: 0.5, first: node, second: added } : node;
    const firstCount = countPanes(node.first);
    if (index < offset + firstCount) return { ...node, first: visit(node.first, offset) };
    return { ...node, second: visit(node.second, offset + firstCount) };
  };
  return visit(tree, 0);
}

/**
 * Removes the pane at `index`; the other part of its split takes the split's place. `beside` is the pane next to where
 * it was, in the tree after the removal. Null when the tree has one pane or no pane at `index`.
 */
export function removePaneAt<Pane>(
  tree: PaneTree<Pane>,
  index: number,
): { tree: PaneTree<Pane>; beside: number } | null {
  if (!isPaneSplit(tree) || !Number.isInteger(index) || index < 0 || index >= countPanes(tree)) return null;
  let beside = 0;
  const visit = (node: PaneSplit<Pane>, offset: number): PaneTree<Pane> => {
    const firstCount = countPanes(node.first);
    if (index < offset + firstCount) {
      if (!isPaneSplit(node.first)) {
        beside = offset;
        return node.second;
      }
      return { ...node, first: visit(node.first, offset) };
    }
    if (!isPaneSplit(node.second)) {
      beside = offset + firstCount - 1;
      return node.first;
    }
    return { ...node, second: visit(node.second, offset + firstCount) };
  };
  return { tree: visit(tree, 0), beside };
}

export function countPanes<Pane>(tree: PaneTree<Pane>): number {
  return isPaneSplit(tree) ? countPanes(tree.first) + countPanes(tree.second) : 1;
}

/** How many panes a part lines up along a split's axis, which Ghostty's equalize gives each the same room by. */
function weight<Pane>(node: PaneTree<Pane>, axis: SplitAxis): number {
  if (!isPaneSplit(node)) return 1;
  const first = weight(node.first, axis);
  const second = weight(node.second, axis);
  return node.split === axis ? first + second : Math.max(first, second);
}

/** The share that gives every pane along the split's axis the same room. */
export function evenShare<Pane>(split: PaneSplit<Pane>): number {
  const first = weight(split.first, split.split);
  return first / (first + weight(split.second, split.split));
}

/** The least length a part needs, with its shares kept, so that none of its panes is under `MIN_PANE`. */
function leastLength<Pane>(node: PaneTree<Pane>, axis: SplitAxis): number {
  if (!isPaneSplit(node)) return MIN_PANE;
  const first = leastLength(node.first, axis);
  const second = leastLength(node.second, axis);
  if (node.split !== axis) return Math.max(first, second);
  return Math.max(first / Math.max(node.share, 1e-3), second / Math.max(1 - node.share, 1e-3));
}

/**
 * A share for the split, `length` pixels long on its axis, that keeps every pane in it at least `MIN_PANE` wide or high.
 * In a split too small for that, the share stays.
 */
export function clampShare<Pane>(split: PaneSplit<Pane>, share: number, length: number): number {
  const size = Math.max(length, 1);
  const low = leastLength(split.first, split.split) / size;
  const high = 1 - leastLength(split.second, split.split) / size;
  if (!Number.isFinite(share) || low > high) return split.share;
  return Math.min(high, Math.max(low, share));
}

interface Edges {
  left: number | null;
  right: number | null;
  top: number | null;
  bottom: number | null;
}

/** Places a tree's panes and the lines between them in a view of the given size. */
export function arrangePanes<Pane>(tree: PaneTree<Pane>, width: number, height: number): PaneArrangement<Pane> {
  const rects: PaneRect[] = [];
  const lines: PaneLine<Pane>[] = [];
  const junctions = new Map<string, PaneJunction>();
  const meet = (x: number, y: number, ...met: number[]) => {
    const key = `${x},${y}`;
    const junction = junctions.get(key) ?? { x, y, lines: [] };
    for (const line of met) if (!junction.lines.includes(line)) junction.lines.push(line);
    junctions.set(key, junction);
  };
  const visit = (node: PaneTree<Pane>, rect: PaneRect, edges: Edges) => {
    if (!isPaneSplit(node)) {
      rects.push(rect);
      return;
    }
    const columns = node.split === "columns";
    const start = columns ? rect.x : rect.y;
    const length = columns ? rect.width : rect.height;
    const cut = Math.round(length * node.share);
    const at = start + cut;
    const line = lines.length;
    lines.push({
      split: node,
      axis: columns ? "x" : "y",
      at,
      from: columns ? rect.y : rect.x,
      to: columns ? rect.y + rect.height : rect.x + rect.width,
      start,
      length,
    });
    if (columns) {
      if (edges.top !== null) meet(at, rect.y, edges.top, line);
      if (edges.bottom !== null) meet(at, rect.y + rect.height, edges.bottom, line);
      visit(node.first, { ...rect, width: cut }, { ...edges, right: line });
      visit(node.second, { ...rect, x: at, width: length - cut }, { ...edges, left: line });
    } else {
      if (edges.left !== null) meet(rect.x, at, edges.left, line);
      if (edges.right !== null) meet(rect.x + rect.width, at, edges.right, line);
      visit(node.first, { ...rect, height: cut }, { ...edges, bottom: line });
      visit(node.second, { ...rect, y: at, height: length - cut }, { ...edges, top: line });
    }
  };
  visit(tree, { x: 0, y: 0, width, height }, { left: null, right: null, top: null, bottom: null });
  return { rects, lines, junctions: [...junctions.values()] };
}
