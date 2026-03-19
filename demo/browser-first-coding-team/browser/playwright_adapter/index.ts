import { promises as fs } from "node:fs";
import path from "node:path";

import { chromium, type Browser, type BrowserContext, type Page, type Route } from "playwright";

import type { BrowserAdapter, BrowserSession, LaunchOptions, Selector } from "../base_adapter";

async function fileExists(filePath: string): Promise<boolean> {
  return fs
    .access(filePath)
    .then(() => true)
    .catch(() => false);
}

async function installReadOnlyNetworkGuard(
  context: BrowserContext,
  options: { enabled: boolean; allowNonGetRequests: boolean },
) {
  if (!options.enabled) {
    return;
  }

  await context.route("**/*", async (route: Route) => {
    const request = route.request();
    const method = request.method().toUpperCase();
    const isSafe = method === "GET" || method === "HEAD" || method === "OPTIONS";
    if (isSafe || options.allowNonGetRequests) {
      await route.continue();
      return;
    }

    await route.abort("blockedbyclient");
  });
}

async function resolveFirstVisibleLocator(
  page: Page,
  selector: Selector,
  timeoutMs: number,
): Promise<{ selector: string; locator: ReturnType<Page["locator"]> }> {
  const selectors = Array.isArray(selector) ? selector : [selector];

  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    for (const candidate of selectors) {
      const locator = page.locator(candidate).first();
      const visible = await locator.isVisible({ timeout: 150 }).catch(() => false);
      if (visible) {
        return { selector: candidate, locator };
      }
    }
  }

  const joined = selectors.join(" | ");
  throw new Error(`No visible selector matched within ${timeoutMs}ms: ${joined}`);
}

class PlaywrightSession implements BrowserSession {
  private browser: Browser;
  private context: BrowserContext;
  private page: Page;
  private tracePath: string | null;
  private defaultTimeoutMs: number;

  constructor(input: {
    browser: Browser;
    context: BrowserContext;
    page: Page;
    tracePath: string | null;
    defaultTimeoutMs: number;
  }) {
    this.browser = input.browser;
    this.context = input.context;
    this.page = input.page;
    this.tracePath = input.tracePath;
    this.defaultTimeoutMs = input.defaultTimeoutMs;
  }

  async goto(url: string, options?: { waitUntil?: "domcontentloaded" | "load" | "networkidle" }): Promise<void> {
    await this.page.goto(url, { waitUntil: options?.waitUntil ?? "domcontentloaded" });
  }

  async waitFor(selector: Selector, options?: { timeoutMs?: number; state?: "attached" | "visible" }): Promise<void> {
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;
    if (options?.state === "attached") {
      const selectors = Array.isArray(selector) ? selector : [selector];
      await this.page.waitForSelector(selectors.join(", "), { state: "attached", timeout: timeoutMs });
      return;
    }

    await resolveFirstVisibleLocator(this.page, selector, timeoutMs);
  }

  async isVisible(selector: Selector, options?: { timeoutMs?: number }): Promise<boolean> {
    const timeoutMs = options?.timeoutMs ?? 800;
    const selectors = Array.isArray(selector) ? selector : [selector];
    for (const candidate of selectors) {
      const visible = await this.page.locator(candidate).first().isVisible({ timeout: timeoutMs }).catch(() => false);
      if (visible) {
        return true;
      }
    }
    return false;
  }

  async count(selector: Selector, options?: { timeoutMs?: number }): Promise<number> {
    const timeoutMs = options?.timeoutMs ?? 800;
    const selectors = Array.isArray(selector) ? selector : [selector];
    for (const candidate of selectors) {
      const isAttached = await this.page
        .locator(candidate)
        .first()
        .isVisible({ timeout: timeoutMs })
        .catch(() => false);
      if (!isAttached) {
        continue;
      }

      const count = await this.page.locator(candidate).count().catch(() => 0);
      return count;
    }
    return 0;
  }

  async allTextContents(selector: Selector, options?: { timeoutMs?: number }): Promise<string[]> {
    const timeoutMs = options?.timeoutMs ?? 800;
    const selectors = Array.isArray(selector) ? selector : [selector];
    for (const candidate of selectors) {
      const count = await this.page.locator(candidate).count().catch(() => 0);
      if (count <= 0) {
        continue;
      }
      const texts = await this.page.locator(candidate).allTextContents().catch(() => []);
      if (texts.length > 0) {
        return texts;
      }
      const visible = await this.page.locator(candidate).first().isVisible({ timeout: timeoutMs }).catch(() => false);
      if (visible) {
        return [];
      }
    }
    return [];
  }

  async saveStorageState(storageStatePath: string): Promise<void> {
    await fs.mkdir(path.dirname(storageStatePath), { recursive: true });
    await this.context.storageState({ path: storageStatePath });
  }

  async fill(selector: Selector, value: string, options?: { timeoutMs?: number }): Promise<void> {
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;
    const { locator } = await resolveFirstVisibleLocator(this.page, selector, timeoutMs);
    await locator.fill(value, { timeout: timeoutMs });
  }

  async click(selector: Selector, options?: { timeoutMs?: number }): Promise<void> {
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;
    const { locator } = await resolveFirstVisibleLocator(this.page, selector, timeoutMs);
    await locator.click({ timeout: timeoutMs });
  }

  async press(selector: Selector, key: string, options?: { timeoutMs?: number }): Promise<void> {
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;
    const { locator } = await resolveFirstVisibleLocator(this.page, selector, timeoutMs);
    await locator.press(key, { timeout: timeoutMs });
  }

  async textContent(selector: Selector, options?: { timeoutMs?: number }): Promise<string | null> {
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;
    const { locator } = await resolveFirstVisibleLocator(this.page, selector, timeoutMs);
    const text = await locator.textContent({ timeout: timeoutMs }).catch(() => null);
    return text;
  }

  async screenshot(filePath: string, options?: { fullPage?: boolean }): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await this.page.screenshot({ path: filePath, fullPage: options?.fullPage ?? true });
  }

  url(): string {
    return this.page.url();
  }

  async title(): Promise<string> {
    return this.page.title();
  }

  async close(): Promise<void> {
    if (this.tracePath) {
      await fs.mkdir(path.dirname(this.tracePath), { recursive: true });
      await this.context.tracing.stop({ path: this.tracePath }).catch(() => undefined);
    }

    await this.context.close().catch(() => undefined);
    await this.browser.close().catch(() => undefined);
  }
}

export class PlaywrightBrowserAdapter implements BrowserAdapter {
  async launch(options: LaunchOptions): Promise<BrowserSession> {
    const runId = options.runId ?? `run-${Date.now()}`;
    const storageStatePath = options.storageStatePath?.trim() || undefined;
    const storageStateExists = storageStatePath ? await fileExists(storageStatePath) : false;
    if (storageStatePath) {
      await fs.mkdir(path.dirname(storageStatePath), { recursive: true });
    }

    const userDataDirBase = storageStatePath ? path.dirname(storageStatePath) : process.cwd();
    const userDataDir = options.userDataDir?.trim()
      ? path.resolve(options.userDataDir.trim())
      : storageStatePath
        ? path.resolve(userDataDirBase, ".profile")
        : path.resolve(userDataDirBase, ".runProfiles", runId);
    await fs.mkdir(userDataDir, { recursive: true });

    const context = await chromium.launchPersistentContext(userDataDir, {
      headless: options.headless,
      slowMo: options.slowMoMs ?? 0,
      ignoreDefaultArgs: ["--enable-automation"],
      args: [
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-blink-features=AutomationControlled",
        "--disable-crash-reporter",
        "--disable-breakpad",
        "--noerrdialogs",
        "--disable-features=Crashpad",
      ],
      storageState: storageStateExists ? storageStatePath : undefined,
    });
    const browser = context.browser();

    await context.addInitScript(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => undefined, configurable: true });
    });

    await installReadOnlyNetworkGuard(context, {
      enabled: options.readOnlyNetwork ?? true,
      allowNonGetRequests: options.allowNonGetRequests ?? false,
    });

    const tracePath =
      options.traceDir && options.traceDir.trim()
        ? path.resolve(options.traceDir, `${runId}.zip`)
        : null;
    if (tracePath) {
      await fs.mkdir(path.dirname(tracePath), { recursive: true });
      await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
    }

    const page = context.pages()[0] ?? (await context.newPage());
    const defaultTimeoutMs = options.timeoutMs ?? 30_000;
    page.setDefaultTimeout(defaultTimeoutMs);

    return new PlaywrightSession({ browser, context, page, tracePath, defaultTimeoutMs });
  }
}

