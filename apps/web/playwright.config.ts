// Screen tests (ROADMAP 5-E): the built screens against a real wrangler dev with a fresh
// local D1, no login and the fake LLM (e2e/serve.mjs). `npm run build` first.
import { defineConfig, devices } from "@playwright/test";

const port = process.env.E2E_PORT ?? "8798";

export default defineConfig({
  testDir: "e2e",
  // one service and one database for all tests: run them one after another
  workers: 1,
  fullyParallel: false,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: "retain-on-failure",
    locale: "ja-JP",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "node e2e/serve.mjs",
    url: `http://127.0.0.1:${port}/health`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    stdout: "ignore",
    stderr: "pipe",
  },
});
