import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      "packages/*",
      "apps/*",
      "apps/cli/vitest.processes.config.ts",
      { test: { name: "architecture", include: ["scripts/*.test.ts"] } },
    ],
  },
});
