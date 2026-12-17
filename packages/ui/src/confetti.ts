/** The colors of Arcue's logo, which the confetti takes. */
const COLORS = ["#f04848", "#f47a1e", "#f2cc3a", "#0aafb0", "#ede9e2", "#f47a1e", "#0aafb0", "#f04848"];
const PIECES = 110;
/** How fast the air slows a piece, and how hard it falls. */
const DRAG = 3.2;
const GRAVITY = 1000;
/** When pieces start to fade, and how long they take, in seconds. */
const FADE_AT = 1.7;
const FADE = 0.6;
const LAST = FADE_AT + FADE + 0.1;

interface Piece {
  x0: number;
  y0: number;
  vx: number;
  vy: number;
  color: string;
  width: number;
  height: number;
  turn: number;
  spin: number;
  flip: number;
  phase: number;
  sway: number;
  shape: "dot" | "strip" | "square";
  delay: number;
}

/**
 * Throws confetti up from a button, over the element that holds it, and clears it once it fell. Returns a function that
 * stops it early. Does nothing where the person asked for less motion.
 */
export function burstConfetti(over: HTMLElement, from: HTMLElement): () => void {
  const view = over.ownerDocument.defaultView;
  if (!view || view.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return () => undefined;
  const area = over.getBoundingClientRect();
  const button = from.getBoundingClientRect();
  const canvas = over.ownerDocument.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) return () => undefined;
  const scale = view.devicePixelRatio || 1;
  canvas.className = "welcome-confetti";
  canvas.width = Math.round(area.width * scale);
  canvas.height = Math.round(area.height * scale);
  canvas.setAttribute("aria-hidden", "true");
  over.appendChild(canvas);
  const pieces = throwPieces({
    x: button.left - area.left,
    y: button.top - area.top,
    width: button.width,
    height: button.height,
  });
  const start = view.performance.now();
  let frame = 0;
  const draw = (now: number) => {
    const seconds = (now - start) / 1000;
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.clearRect(0, 0, area.width, area.height);
    for (const piece of pieces) drawPiece(context, piece, seconds);
    if (seconds < LAST) frame = view.requestAnimationFrame(draw);
    else canvas.remove();
  };
  frame = view.requestAnimationFrame(draw);
  return () => {
    view.cancelAnimationFrame(frame);
    canvas.remove();
  };
}

function throwPieces(button: { x: number; y: number; width: number; height: number }): Piece[] {
  const random = seeded(11);
  const middle = button.x + button.width / 2;
  const pieces: Piece[] = [];
  for (let index = 0; index < PIECES; index++) {
    const x0 = button.x + random() * button.width;
    const y0 = button.y + button.height * (0.2 + random() * 0.3);
    const angle = ((-90 + (random() * 2 - 1) * 50) * Math.PI) / 180;
    const speed = 650 + random() * 950;
    const shape = random();
    pieces.push({
      x0,
      y0,
      vx: Math.cos(angle) * speed + ((x0 - middle) / (button.width / 2)) * 260,
      vy: Math.sin(angle) * speed,
      color: COLORS[index % COLORS.length] ?? "#ede9e2",
      width: 6 + random() * 5,
      height: 9 + random() * 7,
      turn: random() * Math.PI * 2,
      spin: (random() * 2 - 1) * 9,
      flip: 5 + random() * 9,
      phase: random() * Math.PI * 2,
      sway: 8 + random() * 22,
      shape: shape < 0.2 ? "dot" : shape < 0.36 ? "strip" : "square",
      delay: random() * 0.09,
    });
  }
  return pieces;
}

/** Where a piece is `seconds` after the throw: it slows in the air towards falling at its final speed, and sways. */
function drawPiece(context: CanvasRenderingContext2D, piece: Piece, seconds: number): void {
  const time = seconds - piece.delay;
  if (time <= 0) return;
  const alpha = time < FADE_AT ? 1 : Math.max(0, 1 - (time - FADE_AT) / FADE);
  if (alpha <= 0) return;
  const falling = GRAVITY / DRAG;
  const slowed = 1 - Math.exp(-DRAG * time);
  const x =
    piece.x0 + (piece.vx / DRAG) * slowed + Math.sin(piece.phase + time * 5) * piece.sway * Math.min(1, time * 1.4);
  const y = piece.y0 + falling * time + ((piece.vy - falling) / DRAG) * slowed;
  context.save();
  context.globalAlpha = alpha;
  context.fillStyle = piece.color;
  context.translate(x, y);
  context.rotate(piece.turn + piece.spin * time);
  if (piece.shape === "dot") {
    context.beginPath();
    context.arc(0, 0, 3.6, 0, Math.PI * 2);
    context.fill();
  } else {
    context.scale(1, Math.cos(piece.phase + piece.flip * time));
    if (piece.shape === "strip") context.fillRect(-1.6, -8, 3.2, 16);
    else context.fillRect(-piece.width / 2, -piece.height / 2, piece.width, piece.height);
  }
  context.restore();
}

/** The same pieces each time, so the burst looks as designed. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
