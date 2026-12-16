import { VIEWPORT_TOKEN_DEFAULTS } from "@arcue/viewport";
import { describe, expect, it } from "vitest";
import tokensCss from "./tokens.css?raw";

const normalize = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();

function stylesheetTokens(): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const [, name, value] of tokensCss.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    if (name && value) tokens.set(name, normalize(value));
  }
  const resolve = (value: string): string =>
    value.replace(/var\((--[a-z0-9-]+)\)/g, (_, name: string) => resolve(tokens.get(name) ?? ""));
  return new Map([...tokens].map(([name, value]) => [name, resolve(value)]));
}

describe("the view's colors", () => {
  it("default to the values in the UI's tokens.css, the one source of color", () => {
    const tokens = stylesheetTokens();
    for (const [name, value] of Object.entries(VIEWPORT_TOKEN_DEFAULTS)) {
      expect({ name, value: normalize(value) }).toEqual({ name, value: tokens.get(name) });
    }
  });
});
