// The core and the importers run in Node processes and in browser workers. Their type-checks use only the
// ECMAScript library, so DOM and Node APIs fail to compile. These are the few host globals every runtime provides.

declare class TextEncoder {
  encode(input?: string): Uint8Array;
}

declare class TextDecoder {
  constructor(label?: string, options?: { fatal?: boolean });
  decode(input?: Uint8Array): string;
}

type Transferable = object;

declare function structuredClone<Value>(value: Value, options?: { transfer?: Transferable[] }): Value;

declare const crypto: {
  getRandomValues<Bytes extends Uint8Array>(array: Bytes): Bytes;
  readonly subtle: { digest(algorithm: "SHA-256", data: Uint8Array<ArrayBuffer>): Promise<ArrayBuffer> };
};

interface AbortSignal {
  readonly aborted: boolean;
  readonly reason: unknown;
  addEventListener(type: "abort", listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: "abort", listener: () => void): void;
}

interface AbortController {
  readonly signal: AbortSignal;
  abort(reason?: unknown): void;
}

declare var AbortController: { prototype: AbortController; new (): AbortController };

// Vite and Vitest inline a file imported with `?raw` as its text, such as the skill Arcue gives agents.
declare module "*.md?raw" {
  const text: string;
  export default text;
}
