import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { chromium, type BrowserContext, type Page } from "playwright";

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 2; i < argv.length; i += 1) {
    const raw = argv[i] ?? "";
    if (!raw.startsWith("--")) {
      continue;
    }
    const key = raw.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      out[key] = "true";
      continue;
    }
    out[key] = next;
    i += 1;
  }
  return out;
}

function nowIso() {
  return new Date().toISOString();
}

function toInt(value: string | undefined, fallback: number): number {
  const v = Number(value);
  return Number.isFinite(v) ? v : fallback;
}

function clampInt(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

async function ensureDir(p: string) {
  await fs.mkdir(p, { recursive: true });
}

function repoRootDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

function demoRootDir(): string {
  return path.resolve(repoRootDir(), "demo", "browser-first-coding-team");
}

async function launchContext(options: { userDataDir: string; executablePath?: string }): Promise<BrowserContext> {
  const context = await chromium.launchPersistentContext(options.userDataDir, {
    executablePath: options.executablePath,
    headless: false,
    viewport: null,
    ignoreDefaultArgs: ["--enable-automation"],
    args: ["--no-first-run", "--no-default-browser-check", "--disable-blink-features=AutomationControlled"],
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined, configurable: true });
  });
  return context;
}

async function ensurePage(context: BrowserContext): Promise<Page> {
  const page = context.pages()[0] ?? (await context.newPage());
  page.setDefaultTimeout(30_000);
  return page;
}

async function injectObserver(page: Page, hooks: { onLog: (payload: any) => void; onStop: () => void }) {
  await page.exposeBinding("bfctLog", (_source, payload) => {
    hooks.onLog(payload);
  });
  await page.exposeBinding("bfctStop", () => {
    hooks.onStop();
  });

  await page.addInitScript(() => {
    const w = window as any;
    const send = (payload: any) => {
      try {
        w.bfctLog(payload);
      } catch {}
    };
    const stop = () => {
      try {
        w.bfctStop();
      } catch {}
    };

    const esc = (value: string) => {
      const cssEscape = (globalThis as any).CSS?.escape;
      if (typeof cssEscape === "function") {
        return cssEscape(value);
      }
      return value.replace(/[^a-zA-Z0-9_-]/g, "\\$&");
    };

    const visible = (el: Element | null) => {
      if (!el) {
        return false;
      }
      const rect = (el as HTMLElement).getBoundingClientRect?.();
      if (!rect) {
        return false;
      }
      if (rect.width <= 0 || rect.height <= 0) {
        return false;
      }
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
        return false;
      }
      return true;
    };

    const normText = (t: string) => t.replace(/\s+/g, " ").trim();

    const selectorCandidates = (el: Element) => {
      const out: string[] = [];
      const tag = el.tagName.toLowerCase();
      const dt = el.getAttribute("data-testid") || el.getAttribute("data-test") || el.getAttribute("data-qa");
      if (dt) {
        out.push(`[data-testid="${esc(dt)}"]`);
        out.push(`[data-test="${esc(dt)}"]`);
        out.push(`[data-qa="${esc(dt)}"]`);
      }
      const id = (el as HTMLElement).id;
      if (id) {
        out.push(`#${esc(id)}`);
      }
      const name = el.getAttribute("name");
      if (name) {
        out.push(`${tag}[name="${esc(name)}"]`);
      }
      const aria = el.getAttribute("aria-label");
      if (aria) {
        out.push(`${tag}[aria-label="${esc(aria)}"]`);
      }
      const ph = el.getAttribute("placeholder");
      if (ph) {
        out.push(`${tag}[placeholder*="${esc(ph.slice(0, 24))}"]`);
      }
      const href = el.getAttribute("href");
      if (href && href.length < 120) {
        out.push(`${tag}[href*="${esc(href.slice(0, 40))}"]`);
      }
      const txt = normText((el as any).innerText || el.textContent || "");
      if (txt && txt.length <= 40) {
        out.push(`text="${txt.replaceAll('"', '\\"')}"`);
      }
      return Array.from(new Set(out)).filter(Boolean).slice(0, 12);
    };

    const pickActionElement = (target: Element | null) => {
      let el: Element | null = target;
      for (let i = 0; i < 6 && el; i += 1) {
        const tag = el.tagName.toLowerCase();
        const role = el.getAttribute("role") || "";
        const type = el.getAttribute("type") || "";
        if (
          tag === "a" ||
          tag === "button" ||
          tag === "select" ||
          tag === "textarea" ||
          (tag === "input" && ["button", "submit", "checkbox", "radio"].includes(type)) ||
          role.toLowerCase() === "button"
        ) {
          return el;
        }
        el = el.parentElement;
      }
      return target;
    };

    const elementPayload = (el: Element | null) => {
      if (!el) {
        return null;
      }
      const tag = el.tagName.toLowerCase();
      const rect = (el as HTMLElement).getBoundingClientRect?.();
      const txt = normText((el as any).innerText || el.textContent || "");
      const value = (el as any).value;
      return {
        tag,
        id: (el as HTMLElement).id || null,
        name: el.getAttribute("name") || null,
        type: el.getAttribute("type") || null,
        role: el.getAttribute("role") || null,
        ariaLabel: el.getAttribute("aria-label") || null,
        placeholder: el.getAttribute("placeholder") || null,
        href: el.getAttribute("href") || null,
        text: txt ? txt.slice(0, 200) : null,
        valuePreview: typeof value === "string" ? value.slice(0, 120) : null,
        rect: rect
          ? { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) }
          : null,
        selectorCandidates: selectorCandidates(el),
      };
    };

    document.addEventListener(
      "click",
      (e) => {
        const target = pickActionElement(e.target as any);
        if (!visible(target)) {
          return;
        }
        send({
          kind: "ui",
          event: "click",
          url: location.href,
          title: document.title,
          element: elementPayload(target),
        });
      },
      true,
    );

    document.addEventListener(
      "input",
      (e) => {
        const t = e.target as any;
        if (!t || !visible(t)) {
          return;
        }
        const tag = String(t.tagName || "").toLowerCase();
        if (!["input", "textarea"].includes(tag)) {
          return;
        }
        send({
          kind: "ui",
          event: "input",
          url: location.href,
          title: document.title,
          element: elementPayload(t),
        });
      },
      true,
    );

    document.addEventListener(
      "change",
      (e) => {
        const t = e.target as any;
        if (!t || !visible(t)) {
          return;
        }
        const tag = String(t.tagName || "").toLowerCase();
        if (!["select", "input"].includes(tag)) {
          return;
        }
        send({
          kind: "ui",
          event: "change",
          url: location.href,
          title: document.title,
          element: elementPayload(t),
        });
      },
      true,
    );

    document.addEventListener(
      "submit",
      (e) => {
        const t = e.target as any;
        send({
          kind: "ui",
          event: "submit",
          url: location.href,
          title: document.title,
          element: elementPayload(t),
        });
      },
      true,
    );

    document.addEventListener(
      "keydown",
      (e) => {
        const key = String((e as KeyboardEvent).key || "");
        if (!["Enter", "Escape"].includes(key)) {
          return;
        }
        send({
          kind: "ui",
          event: "keydown",
          key,
          url: location.href,
          title: document.title,
          element: elementPayload(document.activeElement),
        });
      },
      true,
    );

    const mountOverlay = () => {
      if (document.getElementById("__bfct_overlay__")) {
        return;
      }
      const box = document.createElement("div");
      box.id = "__bfct_overlay__";
      box.style.position = "fixed";
      box.style.right = "12px";
      box.style.bottom = "12px";
      box.style.zIndex = "2147483647";
      box.style.background = "rgba(2,6,23,.75)";
      box.style.border = "1px solid rgba(148,163,184,.35)";
      box.style.borderRadius = "12px";
      box.style.padding = "10px";
      box.style.backdropFilter = "blur(6px)";
      box.style.color = "#e5e7eb";
      box.style.fontFamily = "ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial";
      box.style.fontSize = "12px";
      box.style.maxWidth = "280px";

      const title = document.createElement("div");
      title.textContent = "Browser-first Research";
      title.style.fontWeight = "600";
      title.style.marginBottom = "6px";

      const hint = document.createElement("div");
      hint.textContent = "探索后点击保存并退出";
      hint.style.opacity = "0.85";
      hint.style.marginBottom = "8px";

      const btn = document.createElement("button");
      btn.textContent = "保存并退出";
      btn.style.cursor = "pointer";
      btn.style.border = "1px solid rgba(96,165,250,.55)";
      btn.style.background = "rgba(96,165,250,.12)";
      btn.style.color = "#e5e7eb";
      btn.style.borderRadius = "10px";
      btn.style.padding = "6px 10px";
      btn.onclick = () => stop();

      box.appendChild(title);
      box.appendChild(hint);
      box.appendChild(btn);
      document.documentElement.appendChild(box);
    };

    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", () => mountOverlay(), { once: true });
    } else {
      mountOverlay();
    }
  });
}

async function capturePageSnapshot(page: Page): Promise<any> {
  const payload = await page
    .evaluate(() => {
      const visible = (el: Element) => {
        const rect = (el as HTMLElement).getBoundingClientRect?.();
        if (!rect || rect.width <= 0 || rect.height <= 0) {
          return false;
        }
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
          return false;
        }
        return true;
      };
      const norm = (t: string) => t.replace(/\s+/g, " ").trim();
      const pick = (nodes: Element[], limit: number) =>
        nodes
          .filter((n) => visible(n))
          .slice(0, limit)
          .map((n) => {
            const tag = n.tagName.toLowerCase();
            const txt = norm((n as any).innerText || n.textContent || "");
            return {
              tag,
              id: (n as HTMLElement).id || null,
              role: n.getAttribute("role") || null,
              ariaLabel: n.getAttribute("aria-label") || null,
              placeholder: n.getAttribute("placeholder") || null,
              name: n.getAttribute("name") || null,
              type: n.getAttribute("type") || null,
              href: n.getAttribute("href") || null,
              text: txt ? txt.slice(0, 120) : null,
            };
          });

      const links = pick(Array.from(document.querySelectorAll("a")), 60);
      const buttons = pick(Array.from(document.querySelectorAll('button,[role="button"],input[type="button"],input[type="submit"]')), 60);
      const inputs = pick(Array.from(document.querySelectorAll("input,textarea,select")), 60);
      const tables = pick(Array.from(document.querySelectorAll("table")), 20);
      return {
        url: location.href,
        title: document.title,
        links,
        buttons,
        inputs,
        tables,
      };
    })
    .catch(() => null);
  return payload;
}

async function main() {
  const args = parseArgs(process.argv);
  const demoRoot = demoRootDir();
  const startUrl = (args.startUrl ?? "https://i.alibaba.com/index.htm").trim();
  const label = (args.label ?? "alibaba_seller_backend").trim() || "research";
  const timeoutMin = clampInt(toInt(args.timeoutMin, 20), 1, 240);
  const executablePath = args.executablePath?.trim() ? String(args.executablePath).trim() : undefined;

  const runId = `research-${Date.now()}`;
  const artifactsDir = path.resolve(demoRoot, "artifacts");
  const outDir = path.resolve(artifactsDir, "research");
  const traceDir = path.resolve(outDir, "traces");
  const shotsDir = path.resolve(outDir, "screenshots", runId);
  const obsDir = path.resolve(outDir, "observations");
  await ensureDir(traceDir);
  await ensureDir(shotsDir);
  await ensureDir(obsDir);

  const userDataDir = path.resolve(demoRoot, "storageState", ".profile");
  await ensureDir(userDataDir);

  const events: any[] = [];
  const snapshots: any[] = [];
  let stopRequested = false;

  const context = await launchContext({ userDataDir, executablePath });
  const page = await ensurePage(context);

  const tracePath = path.resolve(traceDir, `${runId}.zip`);
  await context.tracing.start({ screenshots: true, snapshots: true });

  await injectObserver(page, {
    onLog: (payload) => {
      events.push({ ts: nowIso(), ...payload });
    },
    onStop: () => {
      stopRequested = true;
    },
  });

  page.on("framenavigated", (frame) => {
    if (frame !== page.mainFrame()) {
      return;
    }
    events.push({ ts: nowIso(), kind: "nav", url: frame.url() });
  });

  await page.goto(startUrl, { waitUntil: "domcontentloaded" }).catch(() => undefined);
  events.push({ ts: nowIso(), kind: "session", event: "start", startUrl, label });

  const startedAt = Date.now();
  let lastSnapshotAt = 0;
  while (!stopRequested && Date.now() - startedAt < timeoutMin * 60_000) {
    const now = Date.now();
    if (now - lastSnapshotAt > 5000) {
      lastSnapshotAt = now;
      const snap = await capturePageSnapshot(page);
      if (snap) {
        snapshots.push({ ts: nowIso(), ...snap });
      }
    }
    const closed = page.isClosed();
    if (closed) {
      break;
    }
    await page.waitForTimeout(300);
  }

  const endUrl = page.url();
  events.push({ ts: nowIso(), kind: "session", event: "end", endUrl });
  await page.screenshot({ path: path.resolve(shotsDir, "FINAL.png"), fullPage: true }).catch(() => undefined);
  await context.tracing.stop({ path: tracePath }).catch(() => undefined);
  await context.close().catch(() => undefined);

  const output = {
    version: 1,
    kind: "research_observation",
    runId,
    label,
    tsStart: new Date(startedAt).toISOString(),
    tsEnd: nowIso(),
    startUrl,
    endUrl,
    tracePath,
    screenshotsDir: shotsDir,
    events,
    snapshots,
  };

  const outPath = path.resolve(obsDir, `${runId}.json`);
  await fs.writeFile(outPath, JSON.stringify(output, null, 2) + "\n", "utf8");
  process.stdout.write(`${outPath}\n`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write((message || "research_observe_failed") + "\n");
  process.exitCode = 1;
});
