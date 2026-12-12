import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests",
  workers: 1,
  use: { channel: "msedge", baseURL: "http://localhost:1420", viewport: { width: 1050, height: 920 } },
  webServer: { command: "node node_modules/vite/bin/vite.js", url: "http://localhost:1420", reuseExistingServer: !process.env.CI },
});
