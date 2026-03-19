export type Selector = string | string[];

export interface BrowserSession {
  goto(url: string, options?: { waitUntil?: "domcontentloaded" | "load" | "networkidle" }): Promise<void>;
  waitFor(selector: Selector, options?: { timeoutMs?: number; state?: "attached" | "visible" }): Promise<void>;
  isVisible(selector: Selector, options?: { timeoutMs?: number }): Promise<boolean>;
  count(selector: Selector, options?: { timeoutMs?: number }): Promise<number>;
  allTextContents(selector: Selector, options?: { timeoutMs?: number }): Promise<string[]>;
  saveStorageState(storageStatePath: string): Promise<void>;
  fill(selector: Selector, value: string, options?: { timeoutMs?: number }): Promise<void>;
  click(selector: Selector, options?: { timeoutMs?: number }): Promise<void>;
  press(selector: Selector, key: string, options?: { timeoutMs?: number }): Promise<void>;
  textContent(selector: Selector, options?: { timeoutMs?: number }): Promise<string | null>;
  screenshot(filePath: string, options?: { fullPage?: boolean }): Promise<void>;
  url(): string;
  title(): Promise<string>;
  close(): Promise<void>;
}

export interface LaunchOptions {
  headless: boolean;
  slowMoMs?: number;
  timeoutMs?: number;
  storageStatePath?: string;
  userDataDir?: string;
  traceDir?: string;
  runId?: string;
  readOnlyNetwork?: boolean;
  allowNonGetRequests?: boolean;
}

export interface BrowserAdapter {
  launch(options: LaunchOptions): Promise<BrowserSession>;
}

