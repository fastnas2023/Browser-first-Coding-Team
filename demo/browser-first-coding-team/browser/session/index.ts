import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { chromium, type BrowserContext, type Page } from "playwright";

function demoRootDir(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, "../..");
}

export function defaultStorageStatePath(): string {
  return path.resolve(demoRootDir(), "storageState", "auth.json");
}

export async function hasStoredAuthState(storageStatePath: string): Promise<boolean> {
  return fs
    .access(storageStatePath)
    .then(() => true)
    .catch(() => false);
}

export async function ensureStorageStateDir(storageStatePath: string): Promise<void> {
  await fs.mkdir(path.dirname(storageStatePath), { recursive: true });
}

export async function persistStorageState(context: BrowserContext, storageStatePath: string): Promise<void> {
  await ensureStorageStateDir(storageStatePath);
  await context.storageState({ path: storageStatePath });
}

export async function openManualLoginOnceAndSaveStorageState(options: {
  loginUrl: string;
  storageStatePath?: string;
  executablePath?: string;
  waitForUrlRegex?: RegExp;
  successUrl?: string;
}): Promise<{ page: Page; context: BrowserContext; storageStatePath: string }> {
  const storageStatePath = options.storageStatePath ?? defaultStorageStatePath();
  await ensureStorageStateDir(storageStatePath);

  const context = await chromium.launchPersistentContext(path.resolve(demoRootDir(), "storageState", ".profile"), {
    executablePath: options.executablePath,
    headless: false,
    viewport: null,
    ignoreDefaultArgs: ["--enable-automation"],
    args: ["--no-first-run", "--no-default-browser-check", "--disable-blink-features=AutomationControlled"],
  });

  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined, configurable: true });
  });

  const page = context.pages()[0] ?? (await context.newPage());
  page.setDefaultTimeout(30_000);

  await page.goto(options.loginUrl, { waitUntil: "domcontentloaded" });

  const waitForUrlRegex =
    options.waitForUrlRegex ?? /i\.alibaba\.com|seller\.alibaba\.com|hz-productposting\.alibaba\.com|message\.alibaba\.com/i;

  const startedAt = Date.now();
  const timeoutMs = 15 * 60_000;
  let lastNavigateAt = 0;
  while (Date.now() - startedAt < timeoutMs) {
    const currentUrl = page.url();
    const isSuccessUrl = waitForUrlRegex.test(currentUrl);
    const isNonLoginAlibaba =
      /alibaba\.com/i.test(currentUrl) && !/login\.alibaba\.com|passport\.alibaba\.com/i.test(currentUrl);

    if (isSuccessUrl || isNonLoginAlibaba) {
      break;
    }

    if (options.successUrl && Date.now() - lastNavigateAt > 20_000) {
      lastNavigateAt = Date.now();
      await page.goto(options.successUrl, { waitUntil: "domcontentloaded" }).catch(() => undefined);
    }

    await page.waitForTimeout(500);
  }

  const finalUrl = page.url();
  if (!waitForUrlRegex.test(finalUrl) && /login\.alibaba\.com|passport\.alibaba\.com/i.test(finalUrl)) {
    throw new Error(`login_timeout: still on login domain url=${finalUrl}`);
  }

  await persistStorageState(context, storageStatePath);

  return { page, context, storageStatePath };
}

