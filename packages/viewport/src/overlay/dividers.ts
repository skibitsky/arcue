import type { PaneDividers, ViewLayout } from "@arcue/protocol";

export const EVEN_DIVIDERS: PaneDividers = { x: 0.5, y: 0.5 };

/** The narrowest a pane gets while a divider moves, in CSS pixels. */
const MIN_PANE = 120;
const KEY_STEP = 0.02;

export interface DividerCallbacks {
  /** The view's place on the page and its size, in CSS pixels. */
  bounds: () => { left: number; top: number; width: number; height: number };
  get: () => PaneDividers;
  /** A divider moved, while it is dragged or by a key. */
  move: (dividers: PaneDividers) => void;
  /** A drag, key or double click finished moving a divider. */
  done: () => void;
}

type Axis = "x" | "y" | "both";

/** Keeps a divider where each pane stays at least `MIN_PANE` wide, or in the middle of a view too small for that. */
export function clampDivider(share: number, length: number): number {
  const least = Math.min(0.5, MIN_PANE / Math.max(length, 1));
  if (!Number.isFinite(share)) return 0.5;
  return Math.min(1 - least, Math.max(least, share));
}

/**
 * The lines between panes, which a drag moves as in VS Code: the line between columns, the line between rows, or both
 * where they cross. A double click makes the panes even again, and the arrow keys move a focused line.
 */
export class DividerHandles {
  private readonly vertical: HTMLDivElement;
  private readonly horizontal: HTMLDivElement;
  private readonly corner: HTMLDivElement;
  private readonly callbacks: DividerCallbacks;
  private readonly detach: (() => void)[] = [];
  private drag: { axis: Axis; pointerId: number; element: HTMLElement } | null = null;

  constructor(root: HTMLElement, callbacks: DividerCallbacks) {
    this.callbacks = callbacks;
    this.vertical = this.create(root, "x");
    this.horizontal = this.create(root, "y");
    this.corner = this.create(root, "both");
  }

  /** Puts the lines between the panes of a layout, at the given place in CSS pixels. */
  place(layout: ViewLayout, at: { x: number; y: number }): void {
    this.vertical.hidden = layout !== "columns" && layout !== "quad";
    this.horizontal.hidden = layout !== "rows" && layout !== "quad";
    this.corner.hidden = layout !== "quad";
    const { x, y } = this.callbacks.get();
    this.vertical.style.transform = `translateX(${at.x}px)`;
    this.vertical.setAttribute("aria-valuenow", String(Math.round(x * 100)));
    this.horizontal.style.transform = `translateY(${at.y}px)`;
    this.horizontal.setAttribute("aria-valuenow", String(Math.round(y * 100)));
    this.corner.style.transform = `translate(${at.x}px, ${at.y}px)`;
  }

  dispose(): void {
    for (const detach of this.detach) detach();
    this.vertical.remove();
    this.horizontal.remove();
    this.corner.remove();
  }

  private create(root: HTMLElement, axis: Axis): HTMLDivElement {
    const element = root.ownerDocument.createElement("div");
    element.className = `arcue-vp-divider is-${axis === "x" ? "vertical" : axis === "y" ? "horizontal" : "corner"}`;
    element.hidden = true;
    if (axis !== "both") {
      element.tabIndex = 0;
      element.setAttribute("role", "separator");
      element.setAttribute("aria-orientation", axis === "x" ? "vertical" : "horizontal");
      element.setAttribute(
        "aria-label",
        axis === "x" ? "Resize the left and right views" : "Resize the top and bottom views",
      );
      element.setAttribute("aria-valuemin", "0");
      element.setAttribute("aria-valuemax", "100");
    }
    root.append(element);
    this.listen(element, "pointerdown", (event) => this.onPointerDown(element, axis, event));
    this.listen(element, "pointermove", (event) => this.onPointerMove(event));
    this.listen(element, "pointerup", (event) => this.onPointerEnd(event));
    this.listen(element, "pointercancel", (event) => this.onPointerEnd(event));
    this.listen(element, "lostpointercapture", (event) => this.onPointerEnd(event));
    this.listen(element, "dblclick", () => this.reset(axis));
    this.listen(element, "keydown", (event) => this.onKeyDown(axis, event));
    return element;
  }

  private listen<K extends keyof HTMLElementEventMap>(
    target: HTMLElement,
    type: K,
    listener: (event: HTMLElementEventMap[K]) => void,
  ): void {
    target.addEventListener(type, listener);
    this.detach.push(() => target.removeEventListener(type, listener));
  }

  private onPointerDown(element: HTMLElement, axis: Axis, event: PointerEvent): void {
    if (event.button !== 0 || this.drag) return;
    event.preventDefault();
    event.stopPropagation();
    element.setPointerCapture?.(event.pointerId);
    element.classList.add("is-dragging");
    this.drag = { axis, pointerId: event.pointerId, element };
  }

  private onPointerMove(event: PointerEvent): void {
    const drag = this.drag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const bounds = this.callbacks.bounds();
    const current = this.callbacks.get();
    const x = (event.clientX - bounds.left) / Math.max(bounds.width, 1);
    const y = (event.clientY - bounds.top) / Math.max(bounds.height, 1);
    this.callbacks.move({
      x: drag.axis === "y" ? current.x : clampDivider(x, bounds.width),
      y: drag.axis === "x" ? current.y : clampDivider(y, bounds.height),
    });
  }

  private onPointerEnd(event: PointerEvent): void {
    const drag = this.drag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    this.drag = null;
    drag.element.classList.remove("is-dragging");
    if (drag.element.hasPointerCapture?.(event.pointerId)) drag.element.releasePointerCapture(event.pointerId);
    this.callbacks.done();
  }

  private reset(axis: Axis): void {
    const current = this.callbacks.get();
    this.callbacks.move({
      x: axis === "y" ? current.x : EVEN_DIVIDERS.x,
      y: axis === "x" ? current.y : EVEN_DIVIDERS.y,
    });
    this.callbacks.done();
  }

  private onKeyDown(axis: Axis, event: KeyboardEvent): void {
    const keys: Record<string, number> =
      axis === "x" ? { ArrowLeft: -KEY_STEP, ArrowRight: KEY_STEP } : { ArrowUp: -KEY_STEP, ArrowDown: KEY_STEP };
    const step = keys[event.key];
    if (step === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    const bounds = this.callbacks.bounds();
    const current = this.callbacks.get();
    this.callbacks.move(
      axis === "x"
        ? { ...current, x: clampDivider(current.x + step, bounds.width) }
        : { ...current, y: clampDivider(current.y + step, bounds.height) },
    );
    this.callbacks.done();
  }
}
