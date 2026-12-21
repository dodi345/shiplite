import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    // node:sqlite masih ExperimentalWarning di Node 24; sama seperti perintah start.
    execArgv: ["--disable-warning=ExperimentalWarning"],
  },
});
