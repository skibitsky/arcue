/**
 * The computers blender.org builds Blender 5 for, as Node names them. It has no build for macOS on Intel or Linux on
 * Arm.
 */
export const BLENDER_PLATFORMS = ["darwin-arm64", "linux-x64", "win32-arm64", "win32-x64"] as const;

export type BlenderPlatform = (typeof BLENDER_PLATFORMS)[number];

/** How blender.org names each platform's portable download, such as `blender-5.2.6-linux-x64.tar.xz`. */
export const BLENDER_FILES: Record<BlenderPlatform, { name: string; extension: ".dmg" | ".tar.xz" | ".zip" }> = {
  "darwin-arm64": { name: "macos-arm64", extension: ".dmg" },
  "linux-x64": { name: "linux-x64", extension: ".tar.xz" },
  "win32-arm64": { name: "windows-arm64", extension: ".zip" },
  "win32-x64": { name: "windows-x64", extension: ".zip" },
};

export interface BlenderFile {
  /** The download on blender.org. */
  url: string;
  /** Its SHA-256, as blender.org publishes it beside the download. */
  sha256: string;
  /** How many bytes it takes. */
  bytes: number;
}

export interface BlenderRelease {
  version: string;
  files: Record<BlenderPlatform, BlenderFile>;
}

/**
 * The Blender Arcue downloads when the person has none: the latest of the long-term support series. Change it only
 * with `pnpm --filter @arcue/platform-node pin-blender <version>`.
 */
export const BLENDER_RELEASE: BlenderRelease = {
  version: "5.2.6",
  files: {
    "darwin-arm64": {
      url: "https://download.blender.org/release/Blender5.2/blender-5.2.6-macos-arm64.dmg",
      sha256: "443a85db32d012141f7420a656f6eea6199a93e29fa32d306de087bb4b48abde",
      bytes: 346317787,
    },
    "linux-x64": {
      url: "https://download.blender.org/release/Blender5.2/blender-5.2.6-linux-x64.tar.xz",
      sha256: "cb46b4a3f2cb033e4a1813d024ca5b184bd8738194e5aca8e6d313cd8a4cde4e",
      bytes: 384196244,
    },
    "win32-arm64": {
      url: "https://download.blender.org/release/Blender5.2/blender-5.2.6-windows-arm64.zip",
      sha256: "8f53dbbbbae93344e283a7e8e083cdcb25f17fead12dd4517810db0ea6de4c11",
      bytes: 274089715,
    },
    "win32-x64": {
      url: "https://download.blender.org/release/Blender5.2/blender-5.2.6-windows-x64.zip",
      sha256: "005457c5228eb777adadc3587a8d8eef864cac730b92001f6cffd1918c1f033e",
      bytes: 405737032,
    },
  },
};
