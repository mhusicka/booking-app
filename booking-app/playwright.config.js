// @ts-check
const { defineConfig, devices } = require('@playwright/test');

// Vlastní port, ať se netrefíme do jiné aplikace na :3000
const PORT = process.env.PLAYWRIGHT_PORT || 3100;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const CONTROL_PORT = Number(PORT) + 1;

module.exports = defineConfig({
  testDir: './tests',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  reporter: [['list']],
  outputDir: `test-results/${PORT}`,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL: BASE_URL,
    screenshot: 'only-on-failure',
    locale: 'cs-CZ',
    timezoneId: 'Europe/Prague',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  // Dočasná databáze a falešné GoPay / TTLock / Brevo
  webServer: {
    command: 'node tests/test-server.js',
    url: `http://127.0.0.1:${CONTROL_PORT}/state`,
    reuseExistingServer: false,
    timeout: 180_000,
    env: { ...process.env, PORT: String(PORT), CONTROL_PORT: String(CONTROL_PORT) },
  },
});
