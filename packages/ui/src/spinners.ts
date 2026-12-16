/** The animations that turn in step wherever they show: every spinner. */
const IN_STEP = new Set(["cm-spin"]);

interface Turning {
  animationName?: unknown;
  startTime: number | null;
}

/**
 * Starts every spinner in the document at the same phase, however late it appeared, so that two spinners never turn
 * out of step. Spinners share one duration, so pinning each to the timeline's start keeps them together.
 */
export function keepSpinnersInStep(document: Document): () => void {
  const align = (event: Event) => {
    const name = (event as { animationName?: unknown }).animationName;
    const target = event.target as { getAnimations?: () => Turning[] } | null;
    if (typeof name !== "string" || !IN_STEP.has(name) || typeof target?.getAnimations !== "function") return;
    for (const animation of target.getAnimations()) {
      if (animation.animationName === name) animation.startTime = 0;
    }
  };
  document.addEventListener("animationstart", align, true);
  return () => document.removeEventListener("animationstart", align, true);
}
