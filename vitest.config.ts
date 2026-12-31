import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { preserveSymlinks: true },
  test: {
    environment: "node",
    env: { NODE_ENV: "test" },
    testTimeout: 30000,
    hookTimeout: 30000,
    fileParallelism: false
  }
});
