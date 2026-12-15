import { type CSSProperties, memo, type ReactNode, useRef } from "react";

/*
 * The Markdown agents write, drawn as React elements: paragraphs, headings, lists, quotes, rules, fenced code, and
 * inline code, bold, italics and links. Nothing becomes HTML, so text from an agent can never run in the window.
 * Text still streaming in, such as a fence without its end, draws as far as it goes. A line break inside a paragraph
 * stays a line break, as agents write lists of files and log lines that way.
 */

/** Each block carries the line it starts on, which names it while the text grows. */
type Block = { line: number } & (
  | { kind: "paragraph"; text: string }
  | { kind: "heading"; text: string }
  | { kind: "list"; ordered: boolean; items: { line: number; text: string }[] }
  | { kind: "quote"; text: string }
  | { kind: "code"; text: string }
  | { kind: "rule" }
  | {
      kind: "table";
      header: string[] | null;
      /** Each column's alignment, from the separator row. */
      align: ("left" | "center" | "right" | null)[];
      rows: { line: number; cells: string[] }[];
      end: number;
    }
);

const FENCE = /^\s*(```|~~~)/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*)$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const NUMBERED = /^\s*\d{1,9}[.)]\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const TABLE_ROW = /^\s{0,3}\|/;
const TABLE_SEPARATOR = /^\s{0,3}\|?(\s*:?-+:?\s*\|)+\s*(:?-+:?\s*)?$/;

function cellsOf(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

function linesOf(text: string): string[] {
  return text.replace(/\r\n?/g, "\n").split("\n");
}

export type { Block };

export function parseBlocks(text: string): Block[] {
  return parseLines(linesOf(text), 0, []);
}

/** Parses the lines from `start` on, after `blocks`, which the last of them can still grow into. */
function parseLines(lines: readonly string[], start: number, blocks: Block[]): Block[] {
  let paragraph: string[] = [];
  let paragraphLine = 0;
  const endParagraph = () => {
    if (paragraph.length > 0) blocks.push({ kind: "paragraph", line: paragraphLine, text: paragraph.join("\n") });
    paragraph = [];
  };
  for (let index = start; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const fence = FENCE.exec(line);
    if (fence) {
      endParagraph();
      const line = index;
      const code: string[] = [];
      for (index++; index < lines.length; index++) {
        const inner = lines[index] ?? "";
        if (inner.trim().startsWith(fence[1] ?? "```")) break;
        code.push(inner);
      }
      blocks.push({ kind: "code", line, text: code.join("\n") });
      continue;
    }
    if (line.trim() === "") {
      endParagraph();
      continue;
    }
    if (TABLE_ROW.test(line)) {
      endParagraph();
      const last = blocks.at(-1);
      const table = last?.kind === "table" && last.end === index - 1 ? last : null;
      if (!table) {
        const rows = [{ line: index, cells: cellsOf(line) }];
        blocks.push({ kind: "table", line: index, end: index, header: null, align: [], rows });
        continue;
      }
      if (table.header === null && table.rows.length === 1 && TABLE_SEPARATOR.test(line)) {
        table.header = table.rows[0]?.cells ?? [];
        table.align = cellsOf(line).map((cell) =>
          cell.startsWith(":") && cell.endsWith(":")
            ? "center"
            : cell.endsWith(":")
              ? "right"
              : cell.startsWith(":")
                ? "left"
                : null,
        );
        table.rows = [];
      } else table.rows.push({ line: index, cells: cellsOf(line) });
      table.end = index;
      continue;
    }
    if (RULE.test(line)) {
      endParagraph();
      blocks.push({ kind: "rule", line: index });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      endParagraph();
      blocks.push({ kind: "heading", line: index, text: heading[1] ?? "" });
      continue;
    }
    const bullet = BULLET.exec(line);
    const numbered = bullet ? null : NUMBERED.exec(line);
    if (bullet || numbered) {
      endParagraph();
      const ordered = numbered !== null;
      const item = { line: index, text: (bullet ?? numbered)?.[1] ?? "" };
      const last = blocks.at(-1);
      if (last?.kind === "list" && last.ordered === ordered) last.items.push(item);
      else blocks.push({ kind: "list", line: index, ordered, items: [item] });
      continue;
    }
    const quote = QUOTE.exec(line);
    if (quote) {
      endParagraph();
      const last = blocks.at(-1);
      if (last?.kind === "quote") last.text += ` ${quote[1] ?? ""}`;
      else blocks.push({ kind: "quote", line: index, text: quote[1] ?? "" });
      continue;
    }
    const last = blocks.at(-1);
    const lastItem = last?.kind === "list" ? last.items.at(-1) : undefined;
    if (paragraph.length === 0 && lastItem && /^\s{2,}\S/.test(line)) {
      lastItem.text += ` ${line.trim()}`;
      continue;
    }
    if (paragraph.length === 0) paragraphLine = index;
    paragraph.push(line.trim());
  }
  endParagraph();
  return blocks;
}

const INLINE =
  /(`+)([\s\S]*?)\1|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\s][^*]*)\*|(?<![\w])_([^_\s][^_]*)_(?![\w])|\[([^[\]]+)\]\(([^()\s[\]]+)\)/g;

export function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (const match of text.matchAll(INLINE)) {
    const start = match.index ?? 0;
    if (start > last) nodes.push(text.slice(last, start));
    const [, ticks, code, bold, boldUnderscore, italic, italicUnderscore, label, href] = match;
    if (ticks !== undefined) nodes.push(<code key={key++}>{code?.trim()}</code>);
    else if (bold !== undefined || boldUnderscore !== undefined) {
      nodes.push(<strong key={key++}>{renderInline(bold ?? boldUnderscore ?? "")}</strong>);
    } else if (italic !== undefined || italicUnderscore !== undefined) {
      nodes.push(<em key={key++}>{renderInline(italic ?? italicUnderscore ?? "")}</em>);
    } else if (label !== undefined) {
      nodes.push(
        <span key={key++} className="md-link" title={href}>
          {renderInline(label)}
        </span>,
      );
    }
    last = start + match[0].length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

/**
 * Draws the text's blocks. While the text only grows, as when it streams, only its last block is parsed again, and a
 * block, line, list item or stretch of code that did not change skips its render, so each update redraws only the end.
 */
export function Markdown({ text }: { text: string }) {
  const parsed = useRef<{ text: string; blocks: Block[] } | null>(null);
  const blocks = grownBlocks(parsed.current, text);
  parsed.current = { text, blocks };
  return (
    <>
      {blocks.map((block) => (
        <MarkdownBlock key={`${block.kind}:${block.line}`} block={block} />
      ))}
    </>
  );
}

/** The blocks of `text`, parsing again only from the last block of `before` when the text grew from it. */
export function grownBlocks(before: { text: string; blocks: Block[] } | null, text: string): Block[] {
  if (before?.text === text) return before.blocks;
  const last = before?.blocks.at(-1);
  if (!before || !last || !text.startsWith(before.text) || before.text.includes("\r")) return parseBlocks(text);
  const kept = before.blocks.slice(0, -1);
  const open = kept.pop();
  return parseLines(linesOf(text), last.line, open ? [...kept, copyBlock(open)] : kept);
}

/** A copy that parsing may grow without changing the block a drawn element holds. */
function copyBlock(block: Block): Block {
  if (block.kind === "list") return { ...block, items: block.items.map((item) => ({ ...item })) };
  if (block.kind === "table") return { ...block, rows: [...block.rows] };
  return { ...block };
}

function sameBlock(a: Block, b: Block): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "list" && b.kind === "list") {
    return (
      a.ordered === b.ordered &&
      a.items.length === b.items.length &&
      a.items.every((item, index) => item.text === b.items[index]?.text)
    );
  }
  if (a.kind === "table" && b.kind === "table") {
    return JSON.stringify([a.header, a.align, a.rows]) === JSON.stringify([b.header, b.align, b.rows]);
  }
  return "text" in a && "text" in b ? a.text === b.text : true;
}

function aligned(align: "left" | "center" | "right" | null | undefined): CSSProperties | undefined {
  return align ? { textAlign: align } : undefined;
}

/** How many lines of code draw as one piece, so a growing fence redraws only its last piece. */
const CODE_PIECE_LINES = 40;

const MarkdownLine = memo(function MarkdownLine({ text, last }: { text: string; last: boolean }) {
  return (
    <>
      {renderInline(text)}
      {last ? null : <br />}
    </>
  );
});

const ListItem = memo(function ListItem({ text }: { text: string }) {
  return <li>{renderInline(text)}</li>;
});

const CodePiece = memo(function CodePiece({ text }: { text: string }) {
  return <>{text}</>;
});

function codePieces(text: string): string[] {
  const lines = text.split("\n");
  const pieces: string[] = [];
  for (let index = 0; index < lines.length; index += CODE_PIECE_LINES) {
    const end = Math.min(index + CODE_PIECE_LINES, lines.length);
    pieces.push(lines.slice(index, end).join("\n") + (end < lines.length ? "\n" : ""));
  }
  return pieces;
}

const MarkdownBlock = memo(
  function MarkdownBlock({ block }: { block: Block }) {
    switch (block.kind) {
      case "paragraph": {
        const lines = block.text.split("\n");
        return (
          <p>
            {lines.map((line, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a line's place names it while the paragraph grows.
              <MarkdownLine key={index} text={line} last={index === lines.length - 1} />
            ))}
          </p>
        );
      }
      case "heading":
        return <p className="md-heading">{renderInline(block.text)}</p>;
      case "quote":
        return <blockquote>{renderInline(block.text)}</blockquote>;
      case "rule":
        return <hr />;
      case "code":
        return (
          <pre>
            <code>
              {codePieces(block.text).map((piece, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: a piece's place names it while the code grows.
                <CodePiece key={index} text={piece} />
              ))}
            </code>
          </pre>
        );
      case "table":
        return (
          <div className="md-table">
            <table>
              {block.header ? (
                <thead>
                  <tr>
                    {block.header.map((cell, index) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: a cell's column names it.
                      <th key={index} style={aligned(block.align[index])}>
                        {renderInline(cell)}
                      </th>
                    ))}
                  </tr>
                </thead>
              ) : null}
              <tbody>
                {block.rows.map((row) => (
                  <tr key={row.line}>
                    {row.cells.map((cell, index) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: a cell's column names it.
                      <td key={index} style={aligned(block.align[index])}>
                        {renderInline(cell)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case "list": {
        const items = block.items.map((item) => <ListItem key={item.line} text={item.text} />);
        if (!block.ordered) return <ul>{items}</ul>;
        const digits = { "--list-digits": String(items.length).length } as CSSProperties;
        return <ol style={digits}>{items}</ol>;
      }
    }
  },
  (before, after) => sameBlock(before.block, after.block),
);
