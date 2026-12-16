import { describe, expect, it } from "vitest";
import { formatJsonc, parseJsonc } from "./jsonc";

describe("parseJsonc", () => {
  it("reads line and block comments anywhere, and a comma after the last entry", () => {
    const text = `\uFEFF// Settings.
/* A block
   over lines. */
{
  // Above a key.
  "a" /* between */ : /* before */ 1 /* after */, // After a value.
  "b": [1, 2, /* in a list */ 3,],
  "c": { "d": "x", },
  "e": "Has // and /* inside, and an \\"escaped\\" quote.",
  "f": null,
  "g": -1.5e3,
} // At the end.
// Last line without a newline`;
    expect(parseJsonc(text)).toEqual({
      a: 1,
      b: [1, 2, 3],
      c: { d: "x" },
      e: 'Has // and /* inside, and an "escaped" quote.',
      f: null,
      g: -1500,
    });
  });

  it("reads plain JSON as JSON.parse does", () => {
    const value = { a: [true, false, null, 0, "é\n"], b: { c: {} }, d: [] };
    expect(parseJsonc(JSON.stringify(value, null, 2))).toEqual(value);
    expect(parseJsonc('{"a": 1, "a": 2}')).toEqual({ a: 2 });
    expect(parseJsonc("  7  ")).toBe(7);
  });

  it("keeps a __proto__ key as a plain entry", () => {
    const value = parseJsonc('{"__proto__": {"polluted": true}}') as Record<string, unknown>;
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(Object.keys(value)).toEqual(["__proto__"]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it.each([
    ["half written", '{ "a": 1'],
    ["an open comment", '{ "a": 1 } /* never closed'],
    ["two commas", '{ "a": 1,, }'],
    ["a leading comma", "[, 1]"],
    ["a missing comma", '{ "a": 1 "b": 2 }'],
    ["a key without quotes", "{ a: 1 }"],
    ["single quotes", "{ 'a': 1 }"],
    ["a leading zero", '{ "a": 01 }'],
    ["a word", '{ "a": yes }'],
    ["text after the value", '{ "a": 1 } x'],
    ["a line break in a string", '{ "a": "one\ntwo" }'],
    ["nothing", " // only a comment"],
  ])("refuses %s", (_label, text) => {
    expect(() => parseJsonc(text)).toThrow(SyntaxError);
  });
});

describe("formatJsonc", () => {
  it("writes each entry under its comment, and reads back as the values", () => {
    const long = "Says what b is, in words that take more than one line to say, so that the note wraps at a word.";
    const text = formatJsonc("The file.", [
      { key: "a", note: "Says what a is.", value: "x" },
      {
        key: "b",
        note: `${long} ${long}`,
        value: null,
        entries: [
          { key: "c", note: "Says what c is.", value: null },
          { key: "later", note: "", value: { list: [1, 2], deep: { e: true } } },
        ],
      },
      { key: "empty", note: "", value: null, entries: [] },
    ]);
    expect(text).toBe(`// The file.
{
  // Says what a is.
  "a": "x",

  // Says what b is, in words that take more than one line to say, so that the note wraps at a word. Says what b is,
  // in words that take more than one line to say, so that the note wraps at a word.
  "b": {
    // Says what c is.
    "c": null,
    "later": {
      "list": [
        1,
        2
      ],
      "deep": {
        "e": true
      }
    }
  },

  "empty": {}
}
`);
    expect(parseJsonc(text)).toEqual({ a: "x", b: { c: null, later: { list: [1, 2], deep: { e: true } } }, empty: {} });
  });
});
