/** A ghost's frame label, centered on a point of the view in CSS pixels. */
export interface GhostLabel {
  text: string;
  color: string;
  x: number;
  y: number;
}

/** The label's size at the view's own scale; screenshots scale it with their height. */
export const LABEL_FONT_SIZE = 10.5;
export const LABEL_HEIGHT = 17;
const CHARACTER_WIDTH = 6.4;
const PADDING = 6;

export function labelWidth(text: string, scale = 1): number {
  return (text.length * CHARACTER_WIDTH + PADDING * 2) * scale;
}

/**
 * Moves labels that would cover one placed before them down, then up, until each has its own place, so the labels of
 * ghosts that lie close together stay readable. The first labels keep their places.
 */
export function spreadLabels<Label extends GhostLabel>(labels: readonly Label[], scale = 1): Label[] {
  const height = LABEL_HEIGHT * scale;
  const placed: Label[] = [];
  const overlaps = (label: Label) =>
    placed.some(
      (other) =>
        Math.abs(other.x - label.x) < (labelWidth(other.text, scale) + labelWidth(label.text, scale)) / 2 + 2 &&
        Math.abs(other.y - label.y) < height + 2,
    );
  for (const label of labels) {
    let moved = label;
    for (let step = 1; step <= 8 && overlaps(moved); step++) {
      const offset = Math.ceil(step / 2) * (height + 2) * (step % 2 === 1 ? 1 : -1);
      moved = { ...label, y: label.y + offset };
    }
    placed.push(moved);
  }
  return placed;
}

/** The ghosts' frame labels in one pane, above the 3D view and below the pins. */
export class GhostLabelLayer {
  private readonly layer: HTMLElement;
  private readonly elements: HTMLSpanElement[] = [];

  constructor(layer: HTMLElement) {
    this.layer = layer;
  }

  place(labels: readonly GhostLabel[]): void {
    const spread = spreadLabels(labels);
    while (this.elements.length < spread.length) {
      const element = this.layer.ownerDocument.createElement("span");
      element.className = "arcue-vp-ghost-label";
      element.setAttribute("aria-hidden", "true");
      this.layer.prepend(element);
      this.elements.push(element);
    }
    this.elements.forEach((element, index) => {
      const label = spread[index];
      element.hidden = label === undefined;
      if (!label) return;
      if (element.textContent !== label.text) element.textContent = label.text;
      element.style.color = label.color;
      element.style.transform = `translate3d(${label.x.toFixed(1)}px, ${label.y.toFixed(1)}px, 0)`;
    });
  }

  dispose(): void {
    for (const element of this.elements) element.remove();
    this.elements.length = 0;
  }
}
