/**
 * Parses JSON with comments, as VS Code's settings files hold: line and block comments, a comma after the last entry
 * of an object or array, and a byte order mark are allowed. Throws a SyntaxError for anything else JSON.parse refuses.
 */
export function parseJsonc(text: string): unknown {
  const reader = new JsoncReader(text.startsWith("\uFEFF") ? text.slice(1) : text);
  const value = reader.value();
  reader.end();
  return value;
}

/** An object's entry to write: its key, the note above it, and its value or its own entries. */
export interface JsoncEntry {
  key: string;
  /** Written as `//` comment lines above the entry, wrapped to fit; empty for none. */
  note: string;
  value: unknown;
  /** Written in place of `value` as an object, each entry under its note. */
  entries?: readonly JsoncEntry[];
}

const WIDTH = 116;

/** Writes an object as JSON with comments, two spaces deep, each entry under its note and the file's note on top. */
export function formatJsonc(note: string, entries: readonly JsoncEntry[]): string {
  return `${commentLines(note, "")}${objectText(entries, "", true)}\n`;
}

function objectText(entries: readonly JsoncEntry[], indent: string, spaced: boolean): string {
  if (entries.length === 0) return "{}";
  const inner = `${indent}  `;
  const parts = entries.map((entry, index) => {
    const value = entry.entries
      ? objectText(entry.entries, inner, false)
      : JSON.stringify(entry.value ?? null, null, 2).replaceAll("\n", `\n${inner}`);
    const comma = index < entries.length - 1 ? "," : "";
    return `${commentLines(entry.note, inner)}${inner}${JSON.stringify(entry.key)}: ${value}${comma}`;
  });
  return `{\n${parts.join(spaced ? "\n\n" : "\n")}\n${indent}}`;
}

function commentLines(note: string, indent: string): string {
  const width = WIDTH - indent.length - 3;
  const lines: string[] = [];
  for (const word of note.split(/\s+/).filter((part) => part.length > 0)) {
    const last = lines.length - 1;
    const line = lines[last];
    if (line !== undefined && line.length + 1 + word.length <= width) lines[last] = `${line} ${word}`;
    else lines.push(word);
  }
  return lines.map((line) => `${indent}// ${line}\n`).join("");
}

const LITERAL = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;

class JsoncReader {
  readonly #text: string;
  #at = 0;

  constructor(text: string) {
    this.#text = text;
  }

  value(): unknown {
    this.#space();
    const char = this.#text[this.#at];
    if (char === "{") return this.#object();
    if (char === "[") return this.#array();
    if (char === '"') return this.#string();
    LITERAL.lastIndex = this.#at;
    const literal = LITERAL.exec(this.#text);
    if (!literal) throw this.#error("a value");
    this.#at += literal[0].length;
    return JSON.parse(literal[0]);
  }

  end(): void {
    this.#space();
    if (this.#at < this.#text.length) throw this.#error("the end");
  }

  #object(): Record<string, unknown> {
    this.#at++;
    const entries: [string, unknown][] = [];
    for (;;) {
      this.#space();
      if (this.#text[this.#at] === "}") break;
      if (this.#text[this.#at] !== '"') throw this.#error("a key in quotes");
      const key = this.#string();
      this.#space();
      if (this.#text[this.#at] !== ":") throw this.#error('":"');
      this.#at++;
      entries.push([key, this.value()]);
      this.#space();
      if (this.#text[this.#at] === ",") this.#at++;
      else if (this.#text[this.#at] !== "}") throw this.#error('"," or "}"');
    }
    this.#at++;
    return Object.fromEntries(entries);
  }

  #array(): unknown[] {
    this.#at++;
    const items: unknown[] = [];
    for (;;) {
      this.#space();
      if (this.#text[this.#at] === "]") break;
      items.push(this.value());
      this.#space();
      if (this.#text[this.#at] === ",") this.#at++;
      else if (this.#text[this.#at] !== "]") throw this.#error('"," or "]"');
    }
    this.#at++;
    return items;
  }

  #string(): string {
    const start = this.#at;
    this.#at++;
    while (this.#at < this.#text.length && this.#text[this.#at] !== '"') {
      this.#at += this.#text[this.#at] === "\\" ? 2 : 1;
    }
    if (this.#at >= this.#text.length) throw this.#error("the end of the text in quotes");
    this.#at++;
    return JSON.parse(this.#text.slice(start, this.#at)) as string;
  }

  #space(): void {
    const text = this.#text;
    for (;;) {
      const char = text[this.#at];
      if (char === " " || char === "\t" || char === "\n" || char === "\r") this.#at++;
      else if (text.startsWith("//", this.#at)) {
        const end = text.indexOf("\n", this.#at);
        this.#at = end === -1 ? text.length : end + 1;
      } else if (text.startsWith("/*", this.#at)) {
        const end = text.indexOf("*/", this.#at + 2);
        if (end === -1) throw this.#error("the end of the comment");
        this.#at = end + 2;
      } else return;
    }
  }

  #error(expected: string): SyntaxError {
    const line = this.#text.slice(0, this.#at).split("\n").length;
    return new SyntaxError(`Expected ${expected} on line ${line}.`);
  }
}
