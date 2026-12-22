import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    // node:sqlite masih ExperimentalWarning di Node 24; sama seperti perintah start.
    execArgv: ["--disable-warning=ExperimentalWarning"],
    // Tes masuk menghitung scrypt berkali-kali; di mesin yang sibuk itu melewati batas bawaan 5 detik.
    testTimeout: 20_000,
  },
});
