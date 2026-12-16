import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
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
    const header = [
      { offset: 1, text: "Clip" },
      { offset: 8, text: "Frames" },
    ];
    expect(parseBlocks("| Clip | Frames |")).toEqual([
      { kind: "table", line: 0, end: 0, header: null, align: [], rows: [{ line: 0, cells: header }] },
    ]);
    expect(parseBlocks("Clips:\n| Clip | Frames |\n|:--|--:|\n| Idle | **121** |\n\n| other |")).toEqual([
      { kind: "paragraph", line: 0, text: "Clips:" },
      {
        kind: "table",
        line: 1,
        end: 3,
        header,
        align: ["left", "right"],
        rows: [
          {
            line: 3,
            cells: [
              { offset: 1, text: "Idle" },
              { offset: 8, text: "**121**" },
            ],
          },
        ],
      },
      {
        kind: "table",
        line: 5,
        end: 5,
        header: null,
        align: [],
        rows: [{ line: 5, cells: [{ offset: 1, text: "other" }] }],
      },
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
  it("keeps repeated lines, code pieces and table cells mounted as their source grows", () => {
    const errors = vi.spyOn(console, "error");
    try {
      const { container, rerender } = render(<Markdown text={"**same**\n**same**\n**sa"} />);
      const lines = container.querySelectorAll("strong");
      rerender(<Markdown text={"**same**\n**same**\n**same**"} />);
      const grown = container.querySelectorAll("strong");
      expect(grown).toHaveLength(3);
      expect(grown[0]).toBe(lines[0]);
      expect(grown[1]).toBe(lines[1]);

      const table = "| same | same |\n| --- | ---: |\n| same | sa";
      rerender(<Markdown text={table} />);
      const cells = container.querySelectorAll("th, td");
      expect(cells).toHaveLength(4);
      rerender(<Markdown text={`${table}me |\n| same | same |`} />);
      const next = container.querySelectorAll("th, td");
      expect(next).toHaveLength(6);
      for (const [index, cell] of cells.entries()) expect(next[index]).toBe(cell);
      expect(next[3]?.textContent).toBe("same");

      const fence = `~~~\n${"same\n".repeat(80)}sa`;
      rerender(<Markdown text={fence} />);
      const pieces = Array.from(container.querySelector("pre code")?.childNodes ?? []);
      expect(pieces).toHaveLength(3);
      rerender(<Markdown text={`${fence}me\n~~~`} />);
      const code = container.querySelector("pre code");
      expect(code?.textContent).toBe(`${"same\n".repeat(80)}same`);
      for (const [index, piece] of pieces.entries()) expect(code?.childNodes[index]).toBe(piece);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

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
