/** The platforms Codex ships native builds for, as Node names them. */
export const CODEX_PLATFORMS = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-x64",
  "win32-arm64",
  "win32-x64",
] as const;

export type CodexPlatform = (typeof CODEX_PLATFORMS)[number];

export interface CodexPackage {
  /** The platform package's tarball on the npm registry. */
  url: string;
  /** Its sha512 integrity as the registry signed it. */
  integrity: string;
  /** How many bytes its files hold. */
  unpackedSize: number;
}

export interface CodexRelease {
  version: string;
  packages: Record<CodexPlatform, CodexPackage>;
}

/**
 * The Codex Arcue downloads when the person has none it can use. Change it only with
 * `pnpm --filter @arcue/platform-node pin-codex <version>`, which checks the registry's signatures.
 */
export const CODEX_RELEASE: CodexRelease = {
  version: "0.177.4",
  packages: {
    "darwin-arm64": {
      url: "https://registry.npmjs.org/@openai/codex/-/codex-0.177.4-darwin-arm64.tgz",
      integrity: "sha512-3oTLmYi96o82dAFaxdxj0k1csY1Jw4if54aIrYUB1rE5UWNPv/mLzCQW9R4HjsVkuAOn4PUltYc41IJMDBh/9Q==",
      unpackedSize: 373131134,
    },
    "darwin-x64": {
      url: "https://registry.npmjs.org/@openai/codex/-/codex-0.177.4-darwin-x64.tgz",
      integrity: "sha512-bOV0V5q7fUYrZngA2WTbhifGigA1OR4ihub5oBkiokG8uBtoeBoZm7cg4icYQPhqpcB/tuR2doKMa9xZKSFpuQ==",
      unpackedSize: 395263590,
    },
    "linux-arm64": {
      url: "https://registry.npmjs.org/@openai/codex/-/codex-0.177.4-linux-arm64.tgz",
      integrity: "sha512-vjnkpPe0ZsQRgJSin3gjQ7pxkwXwjNKl6JCVna1aATurelz76ezktRGvjhkZY+T8GK/bGsjFiBgVAtOXt1nM1Q==",
      unpackedSize: 420644740,
    },
    "linux-x64": {
      url: "https://registry.npmjs.org/@openai/codex/-/codex-0.177.4-linux-x64.tgz",
      integrity: "sha512-DRvCCqRt4krDATyxcEYVHHniCshGkSlDOAyZXp0APe1y9F3ZFlDnNKZSnGVtQVUPhjR/h5t4GeT8jCp/kUnfFw==",
      unpackedSize: 419475578,
    },
    "win32-arm64": {
      url: "https://registry.npmjs.org/@openai/codex/-/codex-0.177.4-win32-arm64.tgz",
      integrity: "sha512-c4edkyME8PO+dq1lz5W9KsEqjcnGG3YpOS/lHKqgw0G9N9YMiRkAxHGlXVcA8xpVyl1rO3hYeLrN4vDWHNdAhg==",
      unpackedSize: 424538239,
    },
    "win32-x64": {
      url: "https://registry.npmjs.org/@openai/codex/-/codex-0.177.4-win32-x64.tgz",
      integrity: "sha512-DYswDG//5F6E1/a5g16ymZV5lx5/zdhiY0tIMGqj2mYOD2/LO3/ymubqjP/HFdMfYv3Lx30mYrz8Fx/YscL+dg==",
      unpackedSize: 492126847,
    },
  },
};
