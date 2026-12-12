import { describe, expect, it } from "vitest";
import { describeDiff } from "./compare";

describe("describeDiff", () => {
  it("counts a remeshed mesh's vertices off the other version's surface without a total", () => {
    const text = describeDiff({
      from: "v1",
      to: "v2",
      threshold: 0.0001,
      meshes: [{ mesh: "Rock", change: "remeshed", vertices: 25, moved: 34, maxDistance: 0.02 }],
    });
    expect(text).toBe(
      [
        "Beside it, the earlier version v1. Changed at rest:",
        "  Rock: remeshed, 34 vertices of either version off the other's surface, up to 2 cm",
      ].join("\n"),
    );
  });
});
