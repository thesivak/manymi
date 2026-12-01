import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  // Komponenty (.tsx) v testech renderujeme bez importu Reactu, stejně jako Next.
  esbuild: { jsx: "automatic" },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
});
