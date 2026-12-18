import { existsSync } from "node:fs";
import { chromium } from "playwright-core";

// The ordinary Linux shards have system Chrome, but no Playwright download.
// A configured binary is authoritative. Never turn a launch failure into a skip.
export function launchTestChromium() {
  const executablePath = process.env.FINNOR_TEST_CHROMIUM?.trim() || [
    chromium.executablePath(),
    "/usr/bin/google-chrome",
    "/opt/google/chrome/chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].find(path => existsSync(path));
  if (!executablePath) {
    throw new Error("Browser evidence requires Chromium. Install Chrome or set FINNOR_TEST_CHROMIUM.");
  }
  return chromium.launch({ executablePath, args: ["--disable-dev-shm-usage"] });
}
