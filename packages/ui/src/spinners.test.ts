import { describe, expect, it } from "vitest";
import { keepSpinnersInStep } from "./spinners";

function started(name: string, animations: { animationName: string; startTime: number | null }[]) {
  const target = document.createElement("span");
  Object.assign(target, { getAnimations: () => animations });
  document.body.append(target);
  const event = new Event("animationstart", { bubbles: true });
  Object.assign(event, { animationName: name });
  target.dispatchEvent(event);
  target.remove();
}

describe("keepSpinnersInStep", () => {
  it("starts a spinner that appears late at the same phase as the others", () => {
    const stop = keepSpinnersInStep(document);
    const spin = { animationName: "cm-spin", startTime: 4321 as number | null };
    const fade = { animationName: "fade-in", startTime: 4321 as number | null };
    started("cm-spin", [spin, fade]);
    expect(spin.startTime).toBe(0);
    expect(fade.startTime).toBe(4321);
    stop();
    const later = { animationName: "cm-spin", startTime: 99 as number | null };
    started("cm-spin", [later]);
    expect(later.startTime).toBe(99);
  });

  it("leaves other animations alone", () => {
    const stop = keepSpinnersInStep(document);
    const fade = { animationName: "fade-in", startTime: 12 as number | null };
    started("fade-in", [fade]);
    expect(fade.startTime).toBe(12);
    stop();
  });
});
