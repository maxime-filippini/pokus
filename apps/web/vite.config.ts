import { defineConfig } from "vite";

export default defineConfig({
  build: { outDir: "dist" },
  optimizeDeps: {
    entries: ["src/main.ts"],
    // Pre-bundle the Effect barrels, so dev serves one copy of Effect.
    include: ["effect", "effect/ui", "effect/ui/html"],
  },
});
