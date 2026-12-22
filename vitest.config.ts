import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/** Empty Alchemy home, so local runs never read credentials stored in ~/.alchemy. */
const alchemyHome = fileURLToPath(new URL("./.alchemy/home", import.meta.url));

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: [
            "apps/cli/test/**/*.test.ts",
            "apps/server/test/**/*.test.ts",
            "e2e/test/**/*.test.ts",
            "packages/*/test/**/*.test.ts",
            "scripts/**/*.test.ts",
          ],
        },
      },
      {
        test: {
          name: "web",
          include: ["apps/web/test/**/*.test.ts"],
          environment: "happy-dom",
        },
      },
      {
        test: {
          name: "integration",
          include: ["infra/test/**/*.test.ts"],
          // Each file runs its own local Alchemy dev stack; run them one at a time.
          fileParallelism: false,
          testTimeout: 120_000,
          hookTimeout: 120_000,
          // Alchemy sends usage telemetry unless told not to.
          env: { ALCHEMY_TELEMETRY_DISABLED: "1", ALCHEMY_HOME: alchemyHome },
        },
      },
      {
        // Run it with `pnpm e2e`, which gives the scenarios a stage and cleans up after them.
        test: {
          name: "e2e",
          include: ["e2e/scenarios/**/*.e2e.ts"],
          // One file at a time, so that the latency scenario has the stage to itself.
          fileParallelism: false,
          testTimeout: 60_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
