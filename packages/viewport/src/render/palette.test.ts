import { describe, expect, it } from "vitest";
import { VIEWPORT_CSS } from "../overlay/styles";
import { DEFAULT_PALETTE, TOKEN_DEFAULTS } from "./palette";

describe("the view's colors", () => {
  it("uses only token defaults in the fallback palette", () => {
    expect(Object.values(DEFAULT_PALETTE).every((color) => Object.values(TOKEN_DEFAULTS).includes(color))).toBe(true);
  });

  it("reference only tokens that have defaults", () => {
    const used = new Set([...VIEWPORT_CSS.matchAll(/var\((--[a-z0-9-]+)/g)].map(([, name]) => name));
    expect([...used].filter((name) => name === undefined || !(name in TOKEN_DEFAULTS))).toEqual([]);
  });
});
