import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { grownBlocks, Markdown, parseBlocks } from "./markdown";

describe("parseBlocks", () => {
  it("reads paragraphs, headings, lists, quotes, rules and code", () => {
    const text = [
      "## Plan",
      "First line",
      "goes on.",
      "",
      "- one",
      "  more of one",
      "- two",
      "1. first",
      "> quoted",
      "> still",
      "---",
      "```ts",
      "const a = 1;",
      "```",
    ].join("\n");
    expect(parseBlocks(text)).toEqual([
      { kind: "heading", line: 0, text: "Plan" },
      { kind: "paragraph", line: 1, text: "First line\ngoes on." },
      {
        kind: "list",
        line: 4,
        ordered: false,
        items: [
          { line: 4, text: "one more of one" },
          { line: 6, text: "two" },
        ],
      },
      { kind: "list", line: 7, ordered: true, items: [{ line: 7, text: "first" }] },
      { kind: "quote", line: 8, text: "quoted still" },
      { kind: "rule", line: 10 },
      { kind: "code", line: 11, text: "const a = 1;" },
    ]);
  });

  it("parses text that grows a few characters at a time as it parses the whole text", () => {
    const text = [
      "## Plan",
      "First line",
      "goes on.",
      "",
      "- one",
      "  more of one",
      "- two",
      "1. first",
      "2. second",
      "> quoted",
      "> still",
      "---",
      "```ts",
      ...Array.from({ length: 90 }, (_, index) => `const a${index} = ${index};`),
      "```",
      "Done, **mostly**.",
      "| Clip | Frames |",
      "| --- | ---: |",
      "| Idle | 121 |",
      "| Walk | 33 |",
      "",
      "| loose | row |",
      "- last",
    ].join("\n");
    for (const step of [1, 3, 7, 50]) {
      let parsed: { text: string; blocks: ReturnType<typeof parseBlocks> } | null = null;
      for (let end = 0; end <= text.length; end += step) {
        const part = text.slice(0, end);
        const blocks = grownBlocks(parsed, part);
        expect(blocks).toEqual(parseBlocks(part));
        parsed = { text: part, blocks };
      }
    }
  });

  it("reads a table, with a header once its separator row comes", () => {
    expect(parseBlocks("| Clip | Frames |")).toEqual([
      { kind: "table", line: 0, end: 0, header: null, align: [], rows: [{ line: 0, cells: ["Clip", "Frames"] }] },
    ]);
    expect(parseBlocks("Clips:\n| Clip | Frames |\n|:--|--:|\n| Idle | **121** |\n\n| other |")).toEqual([
      { kind: "paragraph", line: 0, text: "Clips:" },
      {
        kind: "table",
        line: 1,
        end: 3,
        header: ["Clip", "Frames"],
        align: ["left", "right"],
        rows: [{ line: 3, cells: ["Idle", "**121**"] }],
      },
      { kind: "table", line: 5, end: 5, header: null, align: [], rows: [{ line: 5, cells: ["other"] }] },
    ]);
    const { container } = render(<Markdown text={"| Clip | Frames |\n| --- | --- |\n| Idle | **121** |"} />);
    expect([...container.querySelectorAll("th")].map((cell) => cell.textContent)).toEqual(["Clip", "Frames"]);
    expect(container.querySelector("td strong")?.textContent).toBe("121");
  });

  it("keeps a line break inside a paragraph", () => {
    const { container } = render(<Markdown text={"Line 1\nLine 2"} />);
    expect(container.innerHTML).toBe("<p>Line 1<br>Line 2</p>");
  });

  it("draws a fence still streaming in as far as it goes", () => {
    expect(parseBlocks("Look:\n```\nline one\nline")).toEqual([
      { kind: "paragraph", line: 0, text: "Look:" },
      { kind: "code", line: 1, text: "line one\nline" },
    ]);
  });
});

describe("Markdown", () => {
  it("draws inline code, emphasis and links as text, never as HTML", () => {
    const { container } = render(
      <Markdown
        text={"Run `ls`, **bold** and _soft_, see [docs](https://example.com). <img src=x onerror=alert(1)>"}
      />,
    );
    const paragraph = container.querySelector("p");
    expect(paragraph?.querySelector("code")?.textContent).toBe("ls");
    expect(paragraph?.querySelector("strong")?.textContent).toBe("bold");
    expect(paragraph?.querySelector("em")?.textContent).toBe("soft");
    expect(paragraph?.querySelector(".md-link")?.getAttribute("title")).toBe("https://example.com");
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("a")).toBeNull();
    expect(paragraph?.textContent).toContain("<img src=x onerror=alert(1)>");
  });

  it("keeps up with long text with many unmatched marks", () => {
    const text = "`a ".repeat(4000);
    const started = performance.now();
    render(<Markdown text={text} />);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
