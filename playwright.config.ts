import { defineConfig } from "@playwright/test";

// E2E_LIVE=1 runs against the real TfL feed. Otherwise a small test-only feed is used.
const live = process.env.E2E_LIVE === "1";
export default defineConfig({
  testDir: "e2e",
  retries: live ? 1 : 0,
  use: {
    baseURL: "http://127.0.0.1:8123",
    launchOptions: { executablePath: process.env.CHROMIUM_PATH || undefined },
  },
  webServer: {
    command: live ? "node src/server.ts" : "node --experimental-strip-types e2e/fixture-server.ts",
    env: { PORT: "8123" },
    url: "http://127.0.0.1:8123/health",
  },
});
