import type { CommandInput } from "@arcue/protocol";

export type SlowMoment = CommandInput<"view.reportSlow">["slow"][number];

/** Input whose result took this long to show, and frames this long, count as slow. */
const SLOW_MS = 100;
const REPORT_EVERY_MS = 2000;
const MOST_PER_REPORT = 50;

interface EventTiming extends PerformanceEntry {
  processingStart: number;
  processingEnd: number;
  interactionId?: number;
  target?: Node | null;
}

interface ScriptTiming {
  invoker?: string;
  sourceFunctionName?: string;
  sourceURL?: string;
  duration: number;
}

interface FrameTiming extends PerformanceEntry {
  blockingDuration?: number;
  renderStart?: number;
  styleAndLayoutStart?: number;
  scripts?: readonly ScriptTiming[];
}

interface Handled {
  at: number;
  name: string;
  ms: number;
}

const handled: Handled[] = [];
const KEPT_MESSAGES = 200;

/**
 * Notes a message from the core as the window starts handling it, and how long the handler took once it calls the
 * returned function, so that a slow frame can say which messages it handled.
 */
export function handlingMessage(message: unknown): () => void {
  if (typeof performance === "undefined") return () => undefined;
  const at = performance.now();
  return () => {
    handled.push({ at, name: messageName(message), ms: performance.now() - at });
    if (handled.length > KEPT_MESSAGES) handled.splice(0, handled.length - KEPT_MESSAGES);
  };
}

function messageName(message: unknown): string {
  if (typeof message !== "object" || message === null) return "message";
  const { type, name } = message as { type?: unknown; name?: unknown };
  if (type === "event" && typeof name === "string") return name;
  if (type === "request" && typeof name === "string") return `request ${name}`;
  if (type === "response") return "response";
  return "message";
}

/** "chat.changed ×3 (40 ms), review.changed (820 ms)": the core's messages the window handled during a frame. */
export function handledDuring(start: number, end: number): string | null {
  const byName = new Map<string, { count: number; ms: number }>();
  for (const message of handled) {
    if (message.at < start || message.at > end) continue;
    const entry = byName.get(message.name) ?? { count: 0, ms: 0 };
    entry.count++;
    entry.ms += message.ms;
    byName.set(message.name, entry);
  }
  if (byName.size === 0) return null;
  return [...byName]
    .sort((a, b) => b[1].ms - a[1].ms)
    .slice(0, 5)
    .map(([name, { count, ms }]) => `${name}${count > 1 ? ` ×${count}` : ""} (${Math.round(ms)} ms)`)
    .join(", ");
}

/**
 * Watches for moments the person may feel as slow, input whose result took long to show and frames that took long to
 * draw, and hands them to `report` every few seconds. Does nothing where the browser can't measure them.
 */
export function watchSlowness(report: (slow: SlowMoment[]) => void): () => void {
  if (typeof PerformanceObserver === "undefined") return () => undefined;
  const supported = PerformanceObserver.supportedEntryTypes ?? [];
  const found: SlowMoment[] = [];
  const at = (entry: PerformanceEntry) => Math.round(performance.timeOrigin + entry.startTime);
  const observers: PerformanceObserver[] = [];
  if (supported.includes("event")) {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as EventTiming[]) {
        if (!entry.interactionId || entry.duration < SLOW_MS) continue;
        const wait = entry.processingStart - entry.startTime;
        const handlers = entry.processingEnd - entry.processingStart;
        const paint = entry.startTime + entry.duration - entry.processingEnd;
        found.push({
          kind: "input",
          name: entry.name,
          target: describe(entry.target ?? null),
          ms: Math.round(entry.duration),
          at: at(entry),
          detail: `waited ${Math.round(wait)} ms, handled in ${Math.round(handlers)} ms, shown ${Math.round(paint)} ms later`,
        });
      }
    });
    observer.observe({ type: "event", buffered: false, durationThreshold: SLOW_MS } as PerformanceObserverInit);
    observers.push(observer);
  }
  if (supported.includes("long-animation-frame")) {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as FrameTiming[]) {
        if (entry.duration < SLOW_MS) continue;
        const scripts = [...(entry.scripts ?? [])].sort((a, b) => b.duration - a.duration).slice(0, 2);
        found.push({
          kind: "frame",
          name: "frame",
          target: scripts.map(scriptName).join("; ").slice(0, 300) || "rendering",
          ms: Math.round(entry.duration),
          at: at(entry),
          detail: frameDetail(entry),
        });
      }
    });
    observer.observe({ type: "long-animation-frame", buffered: false });
    observers.push(observer);
  }
  if (observers.length === 0) return () => undefined;
  const timer = setInterval(() => {
    if (found.length === 0) return;
    report(found.splice(0).slice(0, MOST_PER_REPORT));
  }, REPORT_EVERY_MS);
  return () => {
    clearInterval(timer);
    for (const observer of observers) observer.disconnect();
  };
}

/** The control the input reached, by its label: `button "Model details"`. */
function describe(node: Node | null): string {
  const element = node instanceof Element ? node : (node?.parentElement ?? null);
  if (!element) return "a part of the page that is gone";
  const control = element.closest("[aria-label], [title], button, a, [role], input, textarea, canvas") ?? element;
  const label =
    control.getAttribute("aria-label") ?? control.getAttribute("title") ?? control.textContent?.trim().slice(0, 60);
  const kind = control.getAttribute("role") ?? control.tagName.toLowerCase();
  const name = typeof control.className === "string" ? control.className.split(" ")[0] : "";
  return `${kind}${name ? `.${name}` : ""}${label ? ` "${label}"` : ""}`.slice(0, 300);
}

function scriptName(script: ScriptTiming): string {
  const where = script.sourceFunctionName || script.sourceURL?.split("/").pop() || "script";
  return `${script.invoker ?? "script"} ${where} ${Math.round(script.duration)} ms`;
}

function frameDetail(entry: FrameTiming): string {
  const parts = [`blocked ${Math.round(entry.blockingDuration ?? 0)} ms`];
  const messages = handledDuring(entry.startTime, entry.startTime + entry.duration);
  if (entry.renderStart) parts.push(`scripts ${Math.round(entry.renderStart - entry.startTime)} ms`);
  if (entry.renderStart && entry.styleAndLayoutStart) {
    parts.push(`render ${Math.round(entry.styleAndLayoutStart - entry.renderStart)} ms`);
    parts.push(`layout ${Math.round(entry.startTime + entry.duration - entry.styleAndLayoutStart)} ms`);
  }
  if (messages) parts.push(`handled ${messages}`);
  return parts.join(", ");
}
