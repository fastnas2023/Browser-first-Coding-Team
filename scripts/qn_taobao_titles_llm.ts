import { chromium, type Page, type Frame } from "playwright";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnvFile } from "./env";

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

function envValue(name: string): string | undefined {
  const v = process.env[name];
  return v?.trim() ? v.trim() : undefined;
}

function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

function stripThinking(text: string): string {
  return String(text || "").replace(/<think>[\s\S]*?<\/think>\s*/gi, "").trim();
}

function clampInt(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function toInt(value: string | undefined, fallback: number): number {
  const v = Number(value);
  return Number.isFinite(v) ? v : fallback;
}

function repoRootDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

function demoRootDir(): string {
  return path.resolve(repoRootDir(), "demo", "browser-first-coding-team");
}

async function fileExists(p: string): Promise<boolean> {
  const fs = await import("node:fs/promises");
  return fs
    .access(p)
    .then(() => true)
    .catch(() => false);
}

async function minimaxJson(prompt: string) {
  const baseUrl = envValue("MINIMAX_BASE_URL") ?? "https://api.minimaxi.com/v1";
  const apiKey = envValue("MINIMAX_API_KEY");
  const groupId = envValue("MINIMAX_GROUP_ID");
  const model = envValue("MINIMAX_DEFAULT_MODEL") ?? "MiniMax-M2.5";
  if (!apiKey) {
    throw new Error("missing_env: MINIMAX_API_KEY");
  }
  if (!groupId) {
    throw new Error("missing_env: MINIMAX_GROUP_ID");
  }

  const resp = await fetch(`${normalizeBaseUrl(baseUrl)}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      "X-MINIMAX-GROUP-ID": groupId,
      "X-Group-Id": groupId,
    },
    body: JSON.stringify({
      model,
      temperature: 0.1,
      response_format: { type: "json_object" },
      reasoning_split: true,
      messages: [
        { role: "system", content: "Follow the output format strictly." },
        { role: "user", content: prompt },
      ],
    }),
  });

  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`minimax_http_${resp.status}: ${text.slice(0, 800)}`);
  }
  const payload = JSON.parse(text) as any;
  const content = payload?.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error("minimax_bad_response: missing_content");
  }
  const normalized = stripThinking(String(content)).replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
  return JSON.parse(normalized) as any;
}

async function listClickableTexts(frame: Frame, limit: number): Promise<string[]> {
  const items = await frame
    .evaluate((max) => {
      const visible = (el: Element) => {
        const rect = (el as HTMLElement).getBoundingClientRect?.();
        if (!rect || rect.width <= 0 || rect.height <= 0) {
          return false;
        }
        const s = window.getComputedStyle(el);
        if (s.display === "none" || s.visibility === "hidden" || s.opacity === "0") {
          return false;
        }
        return true;
      };
      const norm = (t: string) => t.replace(/\s+/g, " ").trim();
      const out: string[] = [];
      const seen = new Set<string>();
      const push = (t: string) => {
        const s = norm(t);
        if (!s) return;
        if (s.length < 2 || s.length > 24) return;
        if (seen.has(s)) return;
        seen.add(s);
        out.push(s);
      };

      const candidates = Array.from(document.querySelectorAll("a, button, [role=menuitem], [role=link]"));
      for (const el of candidates) {
        if (!visible(el)) continue;
        const txt = norm((el as any).innerText || el.textContent || "");
        if (txt) push(txt);
        const aria = el.getAttribute("aria-label");
        if (aria) push(aria);
        const title = el.getAttribute("title");
        if (title) push(title);
        if (out.length >= max) break;
      }
      return out;
    }, limit)
    .catch(() => []);
  return Array.isArray(items) ? items.slice(0, limit) : [];
}

async function clickByTextInAnyFrame(page: Page, text: string, timeoutMs: number): Promise<boolean> {
  const frames = page.frames();
  for (const frame of frames) {
    const ok =
      (await frame
        .getByRole("link", { name: new RegExp(text, "i") })
        .first()
        .click({ timeout: Math.max(800, timeoutMs) })
        .then(() => true)
        .catch(() => false)) ||
      (await frame
        .getByRole("button", { name: new RegExp(text, "i") })
        .first()
        .click({ timeout: Math.max(800, timeoutMs) })
        .then(() => true)
        .catch(() => false)) ||
      (await frame
        .getByText(new RegExp(text, "i"), { exact: false })
        .first()
        .click({ timeout: Math.max(800, timeoutMs) })
        .then(() => true)
        .catch(() => false));
    if (ok) {
      return true;
    }
  }
  return false;
}

async function waitForPossibleNewPage(context: any, ms: number): Promise<Page | null> {
  const timeout = Math.max(0, ms);
  return new Promise((resolve) => {
    let done = false;
    const t = setTimeout(() => {
      if (done) return;
      done = true;
      resolve(null);
    }, timeout);
    context
      .waitForEvent("page", { timeout })
      .then((p: any) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        resolve(p as any);
      })
      .catch(() => undefined);
  });
}

async function detectLogin(page: Page): Promise<boolean> {
  const url = page.url();
  if (/login|passport|signin/i.test(url)) {
    return true;
  }
  const hasPwd = await page
    .locator('input[type="password"]')
    .first()
    .isVisible({ timeout: 500 })
    .catch(() => false);
  return hasPwd;
}

async function waitForManualLogin(page: Page, timeoutMs: number): Promise<boolean> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const onLogin = await detectLogin(page);
    if (!onLogin) {
      return true;
    }
    await page.waitForTimeout(1000);
  }
  return false;
}

async function navigateToProductManagement(page: Page, provider: string, maxSteps: number) {
  const prefer = ["商品管理", "宝贝管理", "商品", "宝贝", "出售中"];
  for (const t of prefer) {
    const ok = await clickByTextInAnyFrame(page, t, 1200);
    if (ok) {
      await page.waitForTimeout(800);
      return { ok: true, via: "heuristic", clicked: t, steps: 1 };
    }
  }

  for (let i = 0; i < maxSteps; i += 1) {
    const frame = page.mainFrame();
    const candidates = await listClickableTexts(frame, 80);
    const prompt = [
      "你在淘宝商家千牛后台。目标：进入“商品管理/商品列表”页面。",
      "下面是当前页面可点击的文本候选（按出现顺序，可能不完整）。",
      "请从候选里选一个最可能通向商品管理的文本，输出 JSON：",
      "{",
      '  "action": "click",',
      '  "text": "string",',
      '  "confidence": 0.0,',
      '  "reason": "string"',
      "}",
      "",
      `candidates=${JSON.stringify(candidates)}`,
    ].join("\n");
    const plan = await minimaxJson(prompt);
    const pick = String(plan?.text ?? "").trim();
    if (!pick) {
      break;
    }
    const ok = await clickByTextInAnyFrame(page, pick, 1500);
    if (!ok) {
      continue;
    }
    await page.waitForTimeout(1000);
    const url = page.url();
    if (/item|product|goods|sell|sale|auction|publish|items/i.test(url)) {
      return { ok: true, via: "llm", clicked: pick, steps: i + 1 };
    }
  }
  return { ok: false, via: "llm", clicked: null, steps: maxSteps };
}

async function collectRowCandidates(page: Page, limit: number): Promise<Array<{ title: string; rowText: string }>> {
  const data = await page
    .evaluate((max) => {
      const visible = (el: Element) => {
        const rect = (el as HTMLElement).getBoundingClientRect?.();
        if (!rect || rect.width <= 0 || rect.height <= 0) return false;
        const s = window.getComputedStyle(el);
        if (s.display === "none" || s.visibility === "hidden" || s.opacity === "0") return false;
        return true;
      };
      const norm = (t: string) => t.replace(/\s+/g, " ").trim();
      const scoreTitle = (t: string) => {
        const s = norm(t);
        if (s.length < 4 || s.length > 80) return 0;
        if (/^(更多|编辑|删除|保存|确认|取消|搜索|筛选|上一页|下一页)$/i.test(s)) return 0;
        return 1;
      };

      const titleEls = Array.from(document.querySelectorAll("a, [title], h3, h2"));
      const items: Array<{ title: string; rowText: string }> = [];
      const seen = new Set<string>();
      for (const el of titleEls) {
        if (!visible(el)) continue;
        const title = norm((el as any).innerText || el.textContent || el.getAttribute("title") || "");
        if (!scoreTitle(title)) continue;
        if (seen.has(title)) continue;
        let cur: Element | null = el;
        let row: Element | null = null;
        for (let i = 0; i < 6; i += 1) {
          if (!cur) break;
          const role = cur.getAttribute("role");
          if (cur.tagName === "TR" || role === "row") {
            row = cur;
            break;
          }
          if (cur.className && typeof cur.className === "string") {
            const cls = cur.className;
            if (/row|item|card|table/i.test(cls)) {
              row = cur;
              break;
            }
          }
          cur = cur.parentElement;
        }
        const rowText = norm((row ?? el.parentElement ?? el).textContent || "");
        items.push({ title, rowText: rowText.slice(0, 260) });
        seen.add(title);
        if (items.length >= max) break;
      }
      return items;
    }, limit)
    .catch(() => []);
  return Array.isArray(data) ? data.slice(0, limit).map((x: any) => ({ title: String(x.title || ""), rowText: String(x.rowText || "") })) : [];
}

async function extractTitlesAndQuantitiesViaLlm(input: {
  url: string;
  pageTitle: string;
  rows: Array<{ title: string; rowText: string }>;
}) {
  const prompt = [
    "你是运营后台的只读数据提取器。任务：从“商品列表第一页”提取每个商品的标题与数量。",
    "数量优先解释为“库存/数量/库存数量/可售数量”等字段，如果无法确定就填 null。",
    "只输出 JSON：",
    "{",
    '  "ok": true,',
    '  "items": [ { "title": "string", "quantity": number|null } ],',
    '  "confidence": 0.0,',
    '  "reason": "string"',
    "}",
    "",
    `url=${input.url}`,
    `pageTitle=${input.pageTitle}`,
    `rows=${JSON.stringify(input.rows.slice(0, 40))}`,
  ].join("\n");
  const parsed = await minimaxJson(prompt);
  const itemsRaw = Array.isArray(parsed?.items) ? parsed.items : [];
  const items = itemsRaw
    .map((x: any) => ({
      title: String(x?.title ?? "").replace(/\s+/g, " ").trim(),
      quantity: typeof x?.quantity === "number" && Number.isFinite(x.quantity) ? x.quantity : null,
    }))
    .filter((x: any) => x.title.length >= 2)
    .slice(0, 30);
  return {
    ok: Boolean(parsed?.ok) && items.length > 0,
    items,
    confidence: typeof parsed?.confidence === "number" ? parsed.confidence : null,
    reason: String(parsed?.reason ?? ""),
  };
}

async function main() {
  const args = parseArgs(process.argv);
  const url = String(args.url ?? "https://myseller.taobao.com/home.htm/QnworkbenchHome/").trim();
  const provider = String(args.provider ?? "minimax").trim() || "minimax";
  const maxSteps = clampInt(toInt(args.maxSteps, 6), 1, 12);
  const rowLimit = clampInt(toInt(args.rowLimit, 25), 5, 60);
  const loginWaitMin = clampInt(toInt(args.loginWaitMin, 12), 1, 30);

  await loadEnvFile(path.resolve(repoRootDir(), ".env"));

  const missingEnv: string[] = [];
  if (!envValue("MINIMAX_API_KEY")) {
    missingEnv.push("MINIMAX_API_KEY");
  }
  if (!envValue("MINIMAX_GROUP_ID")) {
    missingEnv.push("MINIMAX_GROUP_ID");
  }

  const demoRoot = demoRootDir();
  const storageStatePath = path.resolve(demoRoot, "storageState", "taobao_auth.json");
  const hasAuth = await fileExists(storageStatePath);
  const runId = `qn-${Date.now()}`;
  const userDataDir = path.resolve(demoRoot, "storageState", ".runProfiles", runId);

  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    viewport: null,
    ignoreDefaultArgs: ["--enable-automation"],
    args: ["--no-first-run", "--no-default-browser-check", "--disable-blink-features=AutomationControlled"],
    storageState: hasAuth ? storageStatePath : undefined,
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined, configurable: true });
  });

  const page = context.pages()[0] ?? (await context.newPage());
  page.setDefaultTimeout(25_000);

  let closing = false;
  const closeContext = async () => {
    if (closing) {
      return;
    }
    closing = true;
    await context.close().catch(() => undefined);
  };
  process.once("SIGINT", () => {
    closeContext()
      .then(() => process.exit(130))
      .catch(() => process.exit(130));
  });

  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(600);

  if (await detectLogin(page)) {
    process.stdout.write(
      JSON.stringify(
        {
          ok: false,
          stage: "login",
          message: "need_manual_login",
          note: hasAuth ? "stored_storage_state_might_be_expired" : "no_storage_state_found",
          storageStatePath,
          url: page.url(),
          ts: nowIso(),
        },
        null,
        2,
      ) + "\n",
    );
    const loggedIn = await waitForManualLogin(page, loginWaitMin * 60_000);
    if (!loggedIn) {
      const out = {
        ok: false,
        ts: nowIso(),
        stage: "login_timeout",
        message: "need_manual_login",
        startUrl: url,
        finalUrl: page.url(),
        pageTitle: await page.title().catch(() => ""),
        storageStatePath,
      };
      await closeContext();
      process.stdout.write(JSON.stringify(out, null, 2) + "\n");
      process.exitCode = 2;
      return;
    }
    await context.storageState({ path: storageStatePath }).catch(() => undefined);
  }

  if (missingEnv.length > 0) {
    const out = {
      ok: false,
      ts: nowIso(),
      stage: "llm_config",
      message: "missing_env",
      missingEnv,
      startUrl: url,
      finalUrl: page.url(),
      pageTitle: await page.title().catch(() => ""),
      storageStatePath,
      note: "login_state_saved_if_possible",
    };
    await closeContext();
    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    process.exitCode = 2;
    return;
  }

  const newPagePromise = waitForPossibleNewPage(context, 1200);
  const nav = await navigateToProductManagement(page, provider, maxSteps);
  const maybeNew = await newPagePromise;
  const activePage = maybeNew ?? page;
  await activePage.waitForTimeout(800);

  const rows = await collectRowCandidates(activePage, rowLimit);
  const extraction = await extractTitlesAndQuantitiesViaLlm({
    url: activePage.url(),
    pageTitle: await activePage.title().catch(() => ""),
    rows,
  });

  const out = {
    ok: extraction.ok,
    ts: nowIso(),
    startUrl: url,
    finalUrl: activePage.url(),
    pageTitle: await activePage.title().catch(() => ""),
    storageStatePath,
    navigation: nav,
    itemCount: extraction.items.length,
    items: extraction.items,
    confidence: extraction.confidence,
    reason: extraction.reason,
  };

  await closeContext();
  process.stdout.write(JSON.stringify(out, null, 2) + "\n");
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(message + "\n");
  process.exitCode = 1;
});
