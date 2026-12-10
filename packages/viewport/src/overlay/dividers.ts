import type { PaneJunction, PaneLine } from "../pane-tree";

/** How far an arrow key moves a focused line, as a share of its split. */
const KEY_STEP = 0.02;

export interface LineMove {
  /** The line, by its place in the arrangement. */
  line: number;
  /** Where it goes on its axis, in CSS pixels from the view's left or top. */
  at: number;
}

export interface DividerCallbacks {
  /** The view's top left on the page, in CSS pixels. */
  origin: () => { left: number; top: number };
  /** Lines moved, while they are dragged or by a key. */
  move: (moves: readonly LineMove[]) => void;
  /** Gives the panes on both sides of each line even room. */
  even: (lines: readonly number[]) => void;
  /** A drag, key or double click finished moving lines. */
  done: () => void;
}

interface Drag {
  pointerId: number;
  element: HTMLElement;
  /** The lines the drag moves, by their place in the arrangement. */
  lines: number[];
}

/**
 * The lines between panes, which a drag moves as in VS Code: one line, or every line that meets at a point where one
 * ends on another. A double click evens the panes on both sides, and the arrow keys move a focused line.
 */
export class DividerHandles {
  private readonly root: HTMLElement;
  private readonly callbacks: DividerCallbacks;
  private lines: readonly PaneLine<unknown>[] = [];
  private junctions: readonly PaneJunction[] = [];
  private readonly lineElements: { element: HTMLDivElement; detach: () => void }[] = [];
  private readonly junctionElements: { element: HTMLDivElement; detach: () => void }[] = [];
  private drag: Drag | null = null;

  constructor(root: HTMLElement, callbacks: DividerCallbacks) {
    this.root = root;
    this.callbacks = callbacks;
  }

  /** Puts a handle on each line and on each point where lines meet. */
  place(lines: readonly PaneLine<unknown>[], junctions: readonly PaneJunction[]): void {
    this.lines = lines;
    this.junctions = junctions;
    this.fit(this.lineElements, lines.length, (index) => this.createLine(index));
    this.fit(this.junctionElements, junctions.length, (index) => this.createJunction(index));
    for (const [index, line] of lines.entries()) {
      const element = this.lineElements[index]?.element;
      if (!element) continue;
      const vertical = line.axis === "x";
      element.className = `arcue-vp-divider is-${vertical ? "vertical" : "horizontal"}${this.dragging(element)}`;
      element.setAttribute("aria-orientation", vertical ? "vertical" : "horizontal");
      element.setAttribute(
        "aria-label",
        vertical ? "Resize the left and right views" : "Resize the top and bottom views",
      );
      element.setAttribute("aria-valuenow", String(Math.round(line.split.share * 100)));
      const style = element.style;
      style.transform = vertical ? `translateX(${line.at}px)` : `translateY(${line.at}px)`;
      style.top = vertical ? `${line.from}px` : "";
      style.height = vertical ? `${line.to - line.from}px` : "";
      style.left = vertical ? "" : `${line.from}px`;
      style.width = vertical ? "" : `${line.to - line.from}px`;
    }
    for (const [index, junction] of junctions.entries()) {
      const element = this.junctionElements[index]?.element;
      if (element) element.style.transform = `translate(${junction.x}px, ${junction.y}px)`;
    }
  }

  /** Lets go of a drag, as when the panes change under it. */
  cancel(): void {
    const drag = this.drag;
    if (!drag) return;
    this.drag = null;
    drag.element.classList.remove("is-dragging");
    if (drag.element.hasPointerCapture?.(drag.pointerId)) drag.element.releasePointerCapture(drag.pointerId);
  }

  dispose(): void {
    this.cancel();
    this.fit(this.lineElements, 0, () => this.createLine(0));
    this.fit(this.junctionElements, 0, () => this.createJunction(0));
  }

  private dragging(element: HTMLElement): string {
    return this.drag?.element === element ? " is-dragging" : "";
  }

  private fit(
    pool: { element: HTMLDivElement; detach: () => void }[],
    count: number,
    create: (index: number) => { element: HTMLDivElement; detach: () => void },
  ): void {
    while (pool.length > count) {
      const removed = pool.pop();
      if (!removed) break;
      if (this.drag?.element === removed.element) this.cancel();
      removed.detach();
      removed.element.remove();
    }
    while (pool.length < count) pool.push(create(pool.length));
  }

  private createLine(index: number): { element: HTMLDivElement; detach: () => void } {
    const element = this.root.ownerDocument.createElement("div");
    element.tabIndex = 0;
    element.setAttribute("role", "separator");
    element.setAttribute("aria-valuemin", "0");
    element.setAttribute("aria-valuemax", "100");
    this.root.append(element);
    const detach = this.listen(element, () => [index], {
      dblclick: () => this.even([index]),
      keydown: (event) => this.onKeyDown(index, event as KeyboardEvent),
    });
    return { element, detach };
  }

  private createJunction(index: number): { element: HTMLDivElement; detach: () => void } {
    const element = this.root.ownerDocument.createElement("div");
    element.className = "arcue-vp-divider is-corner";
    this.root.append(element);
    const lines = () => this.junctions[index]?.lines ?? [];
    const detach = this.listen(element, lines, { dblclick: () => this.even(lines()) });
    return { element, detach };
  }

  private listen(
    element: HTMLElement,
    lines: () => number[],
    extra: Partial<Record<"dblclick" | "keydown", (event: Event) => void>>,
  ): () => void {
    const listeners: [string, (event: Event) => void][] = [
      ["pointerdown", (event) => this.onPointerDown(element, lines(), event as PointerEvent)],
      ["pointermove", (event) => this.onPointerMove(event as PointerEvent)],
      ["pointerup", (event) => this.onPointerEnd(event as PointerEvent)],
      ["pointercancel", (event) => this.onPointerEnd(event as PointerEvent)],
      ["lostpointercapture", (event) => this.onPointerEnd(event as PointerEvent)],
      ...Object.entries(extra).filter((entry): entry is [string, (event: Event) => void] => entry[1] !== undefined),
    ];
    for (const [type, listener] of listeners) element.addEventListener(type, listener);
    return () => {
      for (const [type, listener] of listeners) element.removeEventListener(type, listener);
    };
  }

  private onPointerDown(element: HTMLElement, lines: number[], event: PointerEvent): void {
    if (event.button !== 0 || this.drag || lines.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    element.setPointerCapture?.(event.pointerId);
    element.classList.add("is-dragging");
    this.drag = { pointerId: event.pointerId, element, lines };
  }

  private onPointerMove(event: PointerEvent): void {
    const drag = this.drag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const { left, top } = this.callbacks.origin();
    const moves: LineMove[] = [];
    for (const line of drag.lines) {
      const axis = this.lines[line]?.axis;
      if (axis) moves.push({ line, at: axis === "x" ? event.clientX - left : event.clientY - top });
    }
    this.callbacks.move(moves);
  }

  private onPointerEnd(event: PointerEvent): void {
    const drag = this.drag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    this.cancel();
    this.callbacks.done();
  }

  private even(lines: readonly number[]): void {
    if (lines.length === 0) return;
    this.callbacks.even(lines);
    this.callbacks.done();
  }

  private onKeyDown(index: number, event: KeyboardEvent): void {
    const line = this.lines[index];
    if (!line) return;
    const keys: Record<string, number> =
      line.axis === "x" ? { ArrowLeft: -1, ArrowRight: 1 } : { ArrowUp: -1, ArrowDown: 1 };
    const direction = keys[event.key];
    if (direction === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    this.callbacks.move([{ line: index, at: line.at + direction * Math.max(1, KEY_STEP * line.length) }]);
    this.callbacks.done();
  }
}
