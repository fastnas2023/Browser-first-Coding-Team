import { chromium, type BrowserContext, type Frame, type Page } from "playwright";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnvFile } from "./env";

type TaobaoTask = "auth" | "products" | "orders" | "metrics";

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 2; i < argv.length; i += 1) {
    const raw = argv[i] ?? "";
    if (!raw.startsWith("--")) continue;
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

function envValue(name: string): string | undefined {
  const v = process.env[name];
  return v?.trim() ? v.trim() : undefined;
}

function nowIso() {
  return new Date().toISOString();
}

function repoRootDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

function demoRootDir(): string {
  return path.resolve(repoRootDir(), "demo", "browser-first-coding-team");
}

function normalizeUrl(u: string): string {
  return String(u || "").trim();
}

function safeFilePart(s: string): string {
  const v = String(s || "").trim();
  return v.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 60) || "x";
}

async function writeJson(filePath: string, data: unknown) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function logEvent(event: any) {
  process.stdout.write(JSON.stringify({ ts: nowIso(), ...event }) + "\n");
}

function normalizeTask(raw: string | undefined): TaobaoTask {
  const v = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z]/g, "");
  if (v === "auth" || v === "login") return "auth";
  if (v === "orders" || v === "order") return "orders";
  if (v === "metrics" || v === "metric" || v === "datacenter" || v === "data") return "metrics";
  return "products";
}

function classifyFailure(input: { error: unknown; url?: string; stage?: string }): { category: string; message: string } {
  const message = input.error instanceof Error ? input.error.message : String(input.error || "unknown_error");
  const url = String(input.url || "");
  const stage = String(input.stage || "");
  if (/login|passport|signin|auth/i.test(url) || /登录|登陆/i.test(message)) return { category: "auth_required", message };
  if (/captcha|verify|risk/i.test(url) || /验证码|风控|安全校验/i.test(message)) return { category: "captcha_or_risk", message };
  if (/captcha_or_risk/.test(message)) return { category: "captcha_or_risk", message };
  if (/extract_/.test(message)) return { category: "extraction_failed", message };
  if (/timeout|timed\s*out/i.test(message)) return { category: stage ? `timeout_${stage}` : "timeout", message };
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN/i.test(message)) return { category: "network_error", message };
  return { category: "unknown", message };
}

async function isLoginPage(page: Page): Promise<boolean> {
  const url = page.url();
  if (/login|passport|signin|auth|captcha|verify/i.test(url)) return true;
  const hasPwd = await page
    .locator('input[type="password"]')
    .first()
    .isVisible({ timeout: 800 })
    .catch(() => false);
  if (hasPwd) return true;
  const title = await page.title().catch(() => "");
  if (/登录|登陆|sign\s*in|login/i.test(title)) return true;
  return false;
}

async function isRiskChallenge(page: Page): Promise<boolean> {
  const url = page.url();
  if (/error\.taobao\.com/i.test(url)) return true;
  if (/captcha|verify|risk/i.test(url)) return true;
  const frames = page.frames();
  const patterns: RegExp[] = [
    /unusual\s+traffic/i,
    /slide\s+to\s+verify/i,
    /请.*滑动.*验证/,
    /拖动.*滑块/,
    /安全验证/,
    /异常流量/,
    /页面无法访问/,
    /抱歉.*无法访问/,
  ];
  for (const f of frames) {
    for (const re of patterns) {
      const ok = await f
        .getByText(re, { exact: false })
        .first()
        .isVisible({ timeout: 250 })
        .catch(() => false);
      if (ok) return true;
    }
  }
  return false;
}

async function waitForHumanClearAuthOrRisk(page: Page, timeoutSec: number): Promise<boolean> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutSec * 1000) {
    const onLogin = await isLoginPage(page);
    const onRisk = await isRiskChallenge(page);
    if (!onLogin && !onRisk) return true;
    await page.waitForTimeout(1000);
  }
  return false;
}

async function waitForManualLogin(page: Page, timeoutSec: number): Promise<boolean> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutSec * 1000) {
    const onLogin = await isLoginPage(page);
    if (!onLogin) return true;
    await page.waitForTimeout(1000);
  }
  return false;
}

async function pickBestFrame(page: Page, task: TaobaoTask = "products"): Promise<Frame> {
  const frames = page.frames();
  let best: Frame = page.mainFrame();
  let bestScore = -1;
  for (const f of frames) {
    const tableScore =
      (await f
        .locator("table tbody tr")
        .count()
        .then((n) => Math.min(8, n))
        .catch(() => 0)) +
      (await f
        .locator("table tbody tr a")
        .count()
        .then((n) => Math.min(8, n))
        .catch(() => 0));

    const scoreProducts =
      (await f
        .locator('text=/商品管理|出售中|商品列表|宝贝管理/i')
        .first()
        .isVisible({ timeout: 250 })
        .then(() => 10)
        .catch(() => 0)) +
      (await f
        .locator('text=/商品|宝贝/i')
        .count()
        .then((n) => Math.min(6, n))
        .catch(() => 0));

    const scoreOrders =
      (await f
        .locator('text=/订单管理|交易管理|订单列表|已卖出的宝贝|发货/i')
        .first()
        .isVisible({ timeout: 250 })
        .then(() => 10)
        .catch(() => 0)) +
      (await f
        .locator('text=/订单|交易|售后/i')
        .count()
        .then((n) => Math.min(6, n))
        .catch(() => 0));

    const scoreMetrics =
      (await f
        .locator('text=/生意参谋|数据中心|经营分析|数据概览|实时数据/i')
        .first()
        .isVisible({ timeout: 250 })
        .then(() => 10)
        .catch(() => 0)) +
      (await f
        .locator('text=/访客|浏览量|支付金额|成交|转化率/i')
        .count()
        .then((n) => Math.min(6, n))
        .catch(() => 0));

    const score = (task === "orders" ? scoreOrders : task === "metrics" ? scoreMetrics : scoreProducts) + tableScore;
    if (score > bestScore) {
      best = f;
      bestScore = score;
    }
  }
  return best;
}

async function tryClickByText(frame: Frame, texts: string[]): Promise<boolean> {
  for (const t of texts) {
    const loc = frame.getByText(t, { exact: false }).first();
    const ok = await loc.isVisible({ timeout: 800 }).catch(() => false);
    if (!ok) continue;
    await loc.click({ timeout: 10_000 }).catch(() => undefined);
    await frame.page().waitForTimeout(1200);
    return true;
  }
  return false;
}

async function gotoProductList(page: Page, listUrl: string | null): Promise<void> {
  if (listUrl) {
    await page.goto(listUrl, { waitUntil: "load" });
    await page.waitForTimeout(1200);
    return;
  }
  const frame = await pickBestFrame(page, "products");
  const did1 = await tryClickByText(frame, ["商品管理", "宝贝管理", "商品"]);
  if (did1) {
    await page.waitForTimeout(1200);
  }
  const frame2 = await pickBestFrame(page, "products");
  await tryClickByText(frame2, ["出售中", "商品列表", "我的商品", "宝贝列表"]);
  await page.waitForTimeout(1500);
}

async function gotoOrderList(page: Page, ordersUrl: string | null): Promise<void> {
  if (ordersUrl) {
    await page.goto(ordersUrl, { waitUntil: "load" });
    await page.waitForTimeout(1200);
    return;
  }
  const frame = await pickBestFrame(page, "orders");
  const did1 = await tryClickByText(frame, ["订单管理", "交易管理", "订单", "交易"]);
  if (did1) {
    await page.waitForTimeout(1200);
  }
  const frame2 = await pickBestFrame(page, "orders");
  await tryClickByText(frame2, ["订单列表", "已卖出的宝贝", "待发货", "全部订单"]);
  await page.waitForTimeout(1500);
}

async function gotoMetricsHome(page: Page, metricsUrl: string | null): Promise<void> {
  if (metricsUrl) {
    await page.goto(metricsUrl, { waitUntil: "load" });
    await page.waitForTimeout(1200);
    return;
  }
  const frame = await pickBestFrame(page, "metrics");
  const did1 = await tryClickByText(frame, ["数据中心", "生意参谋", "数据", "经营分析"]);
  if (did1) {
    await page.waitForTimeout(1200);
  }
  const frame2 = await pickBestFrame(page, "metrics");
  await tryClickByText(frame2, ["数据概览", "实时数据", "经营概况", "核心指标"]);
  await page.waitForTimeout(1500);
}

async function waitForProductsReady(page: Page, timeoutMs: number): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const frame = await pickBestFrame(page, "products");
    const loadingVisible = await frame
      .locator('text=/^loading$/i')
      .first()
      .isVisible({ timeout: 500 })
      .catch(() => false);
    if (loadingVisible) {
      await page.waitForTimeout(800);
      continue;
    }

    const hasHeader = await frame
      .locator('text=/商品名称|价格|库存/')
      .first()
      .isVisible({ timeout: 800 })
      .catch(() => false);
    if (!hasHeader) {
      await page.waitForTimeout(800);
      continue;
    }

    const rows = frame.locator("table tbody tr");
    const count = await rows.count().catch(() => 0);
    if (count >= 2) {
      for (let i = 0; i < Math.min(count, 12); i += 1) {
        const row = rows.nth(i);
        const text = await row.innerText().catch(() => "");
        if (!text.trim()) continue;
        if (/商品名称\s*价格\s*库存/.test(text.replace(/\s+/g, ""))) continue;
        const hasLink = await row.locator("a").first().isVisible({ timeout: 300 }).catch(() => false);
        if (hasLink) {
          return;
        }
      }
    }

    await page.waitForTimeout(800);
  }
  throw new Error("timeout_products_ready");
}

async function waitForOrdersReady(page: Page, timeoutMs: number): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const frame = await pickBestFrame(page, "orders");
    const hasHeader = await frame
      .locator('text=/订单|买家|实付|金额|状态|下单时间/')
      .first()
      .isVisible({ timeout: 800 })
      .catch(() => false);
    if (!hasHeader) {
      await page.waitForTimeout(800);
      continue;
    }

    const rows = frame.locator("table tbody tr");
    const count = await rows.count().catch(() => 0);
    if (count >= 1) {
      for (let i = 0; i < Math.min(count, 12); i += 1) {
        const row = rows.nth(i);
        const text = await row.innerText().catch(() => "");
        if (!text.trim()) continue;
        const hasId = /\b\d{10,20}\b/.test(text.replace(/\s+/g, ""));
        const hasLink = await row.locator("a").first().isVisible({ timeout: 300 }).catch(() => false);
        if (hasId || hasLink) return;
      }
    }
    await page.waitForTimeout(800);
  }
  throw new Error("timeout_orders_ready");
}

async function waitForMetricsReady(page: Page, timeoutMs: number): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const frame = await pickBestFrame(page, "metrics");
    const hasKpi = await frame
      .locator('text=/访客|浏览量|支付金额|成交|转化率|订单数/')
      .first()
      .isVisible({ timeout: 800 })
      .catch(() => false);
    if (hasKpi) return;
    await page.waitForTimeout(900);
  }
  throw new Error("timeout_metrics_ready");
}

async function extractProducts(page: Page, limit: number): Promise<any[]> {
  const frame = await pickBestFrame(page, "products");
  const tableRows = frame.locator("table tbody tr");
  const tableCount = await tableRows.count().catch(() => 0);
  if (tableCount > 0) {
    const items: any[] = [];
    for (let i = 0; i < Math.min(tableCount, 200) && items.length < limit; i += 1) {
      const row = tableRows.nth(i);
      const text = await row.innerText().catch(() => "");
      const compact = text.replace(/\s+/g, "");
      if (!compact) continue;
      if (/商品名称价格库存累计销量30日销量质量分创建时间发布时间操作/.test(compact)) continue;
      const title = await row.locator("a").first().innerText().catch(() => "");
      const t = title.trim() || text.trim().split(/\r?\n/)[0] || "";
      if (!t || t.length < 2) continue;
      const id = (text.match(/ID[:：]\s*(\d+)/) || [])[1] || "";
      const price = (text.match(/¥\s*([0-9]+(?:\.[0-9]+)?)/) || [])[1] || "";
      const lines = text
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      const priceIdx = lines.findIndex((s) => /^¥\s*\d/.test(s));

      let stock: number | null = null;
      let soldTotal: number | null = null;
      let sold30d: number | null = null;
      if (priceIdx >= 0) {
        const nums: number[] = [];
        for (let j = priceIdx + 1; j < Math.min(lines.length, priceIdx + 10); j += 1) {
          const s = lines[j]!;
          if (/^\d{1,12}$/.test(s)) {
            nums.push(Number(s));
            continue;
          }
          if (nums.length >= 3) break;
        }
        stock = Number.isFinite(nums[0]!) ? nums[0]! : null;
        soldTotal = Number.isFinite(nums[1]!) ? nums[1]! : null;
        sold30d = Number.isFinite(nums[2]!) ? nums[2]! : null;
      }

      const status = /出售中/.test(text) ? "on_sale" : /仓库|下架/.test(text) ? "off_sale" : null;
      const times = [...text.matchAll(/\b(20\d{2}-\d{2}-\d{2}\s+\d{2}:\d{2})\b/g)].map((m) => m[1]!).slice(0, 3);
      const createdAt = times[0] ?? null;
      const updatedAt = times[1] ?? null;

      let qualityScore: number | null = null;
      const q1 = text.match(/(?:质量分|基础分)\s*[\r\n]*\s*(\d{1,3})\s*分/);
      if (q1) {
        const n = Number(q1[1]);
        if (Number.isFinite(n)) qualityScore = n;
      }

      items.push({
        title: t.slice(0, 200),
        id: id || null,
        price: price ? Number(price) : null,
        stock,
        soldTotal,
        sold30d,
        qualityScore,
        status,
        createdAt,
        updatedAt,
        raw: text.slice(0, 800),
      });
    }
    if (items.length) return items;
  }

  const selectors = [
    "tr:has(a):visible",
    "li:has(a):visible",
    "div:has(a):visible",
  ];
  for (const sel of selectors) {
    const rows = frame.locator(sel).filter({ hasText: /.+/ });
    const count = await rows.count().catch(() => 0);
    if (count <= 0) continue;
    const n = Math.min(limit * 6, Math.min(count, 120));
    const items: any[] = [];
    for (let i = 0; i < n && items.length < limit; i += 1) {
      const row = rows.nth(i);
      const title = await row.locator("a").first().innerText().catch(() => "");
      const text = await row.innerText().catch(() => "");
      const t = title.trim() || text.trim().split(/\r?\n/)[0] || "";
      if (!t || t.length < 2) continue;
      if (/商品管理|出售中|店铺|客服|订单|营销|财务|设置/.test(t)) continue;
      items.push({ title: t.slice(0, 200), raw: text.slice(0, 800) });
    }
    if (items.length) return items;
  }
  const fallback = await frame.locator("body").innerText().catch(() => "");
  return fallback
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4)
    .slice(0, limit)
    .map((s) => ({ title: s.slice(0, 200), raw: "" }));
}

async function extractOrders(page: Page, limit: number): Promise<any[]> {
  const frame = await pickBestFrame(page, "orders");
  const rows = frame.locator("table tbody tr");
  const count = await rows.count().catch(() => 0);
  const items: any[] = [];
  const n = Math.min(Math.max(count, 0), 200);
  for (let i = 0; i < n && items.length < limit; i += 1) {
    const row = rows.nth(i);
    const text = await row.innerText().catch(() => "");
    const compact = text.replace(/\s+/g, "");
    if (!compact) continue;
    if (/订单买家实付金额状态下单时间操作/.test(compact)) continue;

    const orderId = (text.match(/\b(\d{10,20})\b/) || [])[1] || "";
    const amount = (text.match(/¥\s*([0-9]+(?:\.[0-9]+)?)/) || [])[1] || "";
    const times = [...text.matchAll(/\b(20\d{2}-\d{2}-\d{2}\s+\d{2}:\d{2})\b/g)].map((m) => m[1]!).slice(0, 2);
    const createdAt = times[0] ?? null;

    const status =
      /待付款/.test(text)
        ? "pending_payment"
        : /待发货/.test(text)
          ? "pending_ship"
          : /已发货/.test(text)
            ? "shipped"
            : /交易成功|已完成/.test(text)
              ? "done"
              : /已关闭|关闭|退款成功/.test(text)
                ? "closed"
                : null;

    items.push({
      orderId: orderId || null,
      status,
      amount: amount ? Number(amount) : null,
      createdAt,
      raw: text.slice(0, 1200),
    });
  }
  if (items.length) return items;

  const fallback = await frame.locator("body").innerText().catch(() => "");
  return fallback
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4)
    .slice(0, limit)
    .map((s) => ({ orderId: null, status: null, amount: null, createdAt: null, raw: s.slice(0, 200) }));
}

function parseMetricValue(text: string): { valueNumber: number | null; unit: string | null; valueText: string } {
  const v = String(text || "").trim();
  const m = v.match(/(-?\d+(?:\.\d+)?)(万|亿|%|元|¥)?/);
  if (!m) return { valueNumber: null, unit: null, valueText: v };
  const num = Number(m[1]);
  return { valueNumber: Number.isFinite(num) ? num : null, unit: m[2] || null, valueText: v };
}

async function extractMetrics(page: Page, limit: number): Promise<any[]> {
  const frame = await pickBestFrame(page, "metrics");
  const bodyText = await frame.locator("body").innerText().catch(() => "");
  const lines = bodyText
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const keys = ["访客", "浏览量", "支付金额", "成交金额", "订单数", "转化率", "支付买家数", "加购", "收藏"];
  const items: any[] = [];
  for (const k of keys) {
    const idx = lines.findIndex((s) => s.includes(k));
    if (idx < 0) continue;
    const candidates = lines.slice(idx, idx + 6);
    const valueLine = candidates.find((s) => /(-?\d+(?:\.\d+)?)(万|亿|%|元|¥)?/.test(s) && !s.includes(k)) || "";
    const parsed = parseMetricValue(valueLine);
    items.push({ name: k, ...parsed, raw: candidates.slice(0, 6).join("\n") });
    if (items.length >= limit) break;
  }
  if (items.length) return items;
  return lines.slice(0, Math.min(limit, 20)).map((s) => ({ name: "raw", valueNumber: null, unit: null, valueText: s, raw: s }));
}

async function main() {
  const args = parseArgs(process.argv);
  const repoRoot = repoRootDir();
  await loadEnvFile(path.resolve(repoRoot, ".env"));

  const task = normalizeTask(args.task ?? envValue("TAOBAO_TASK") ?? "products");
  const startUrl =
    normalizeUrl(args.startUrl ?? envValue("TAOBAO_START_URL") ?? "https://myseller.taobao.com/home.htm/QnworkbenchHome/") ||
    "https://myseller.taobao.com/home.htm/QnworkbenchHome/";
  const defaultProductListUrl = "https://myseller.taobao.com/home.htm/SellManage/on_sale?current=1&pageSize=20";
  const productListUrl = normalizeUrl(args.listUrl ?? args.productsUrl ?? envValue("TAOBAO_PRODUCT_LIST_URL") ?? "") || defaultProductListUrl;
  const orderListUrl = normalizeUrl(args.ordersUrl ?? envValue("TAOBAO_ORDER_LIST_URL") ?? "");
  const metricsUrl = normalizeUrl(args.metricsUrl ?? envValue("TAOBAO_METRICS_URL") ?? "");
  const headless = String(args.headless ?? envValue("PLAYWRIGHT_HEADLESS") ?? "false") === "true";
  const loginWaitSec = Number(args.loginWaitSec ?? envValue("LOGIN_WAIT_SEC") ?? 900);
  const maxItems = Math.max(1, Math.min(50, Number(args.maxItems ?? 10)));
  const navTimeoutMs = Math.max(5_000, Math.min(180_000, Number(args.navTimeoutMs ?? envValue("NAV_TIMEOUT_MS") ?? 90_000)));

  const demoRoot = demoRootDir();
  const runId = `taobao-ro-${task}-${Date.now()}`;
  const startedAt = nowIso();
  const artifactsDir = path.resolve(demoRoot, "artifacts");
  const outputDir = path.resolve(artifactsDir, "outputs", runId);
  const screenshotDir = path.resolve(artifactsDir, "screenshots", runId);
  const userDataDir = path.resolve(demoRoot, "storageState", ".taobao_smoke_profile");
  const storageStatePath = path.resolve(demoRoot, "storageState", "taobao.auth.json");
  await fs.mkdir(outputDir, { recursive: true });
  await fs.mkdir(screenshotDir, { recursive: true });
  await fs.mkdir(userDataDir, { recursive: true });

  logEvent({
    kind: "start",
    runId,
    task,
    startedAt,
    headless,
    startUrl,
    productListUrl: productListUrl || null,
    orderListUrl: orderListUrl || null,
    metricsUrl: metricsUrl || null,
  });

  const hasStorage = await fs
    .access(storageStatePath)
    .then(() => true)
    .catch(() => false);

  const ua =
    envValue("PLAYWRIGHT_USER_AGENT") ??
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36";
  let context: BrowserContext;
  const launchOpts = {
    headless,
    viewport: null as any,
    ignoreDefaultArgs: ["--enable-automation"],
    args: ["--no-first-run", "--no-default-browser-check", "--disable-blink-features=AutomationControlled"],
    storageState: hasStorage ? storageStatePath : undefined,
    locale: "zh-CN",
    timezoneId: "Asia/Shanghai",
    userAgent: ua,
  };
  try {
    context = await chromium.launchPersistentContext(userDataDir, { ...launchOpts, channel: "chrome" } as any);
  } catch {
    context = await chromium.launchPersistentContext(userDataDir, launchOpts as any);
  }

  const page = context.pages()[0] ?? (await context.newPage());
  page.setDefaultNavigationTimeout(navTimeoutMs);
  page.setDefaultTimeout(navTimeoutMs);
  await page.goto(startUrl, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1200);

  const evidence: any = {
    storageStatePath,
    screenshots: {},
    url: "",
    title: "",
  };
  let takeover: any = null;

  try {
    if ((await isLoginPage(page)) || (await isRiskChallenge(page))) {
      const shot = path.resolve(screenshotDir, `LOGIN_${safeFilePart(runId)}.png`);
      evidence.screenshots.login = shot;
      await page.screenshot({ path: shot, fullPage: true }).catch(() => undefined);
      logEvent({ kind: "need_manual_login", message: "请在弹出的浏览器窗口完成登录/验证码，然后保持页面停留在卖家后台", screenshot: shot });
      takeover = { kind: "manual_auth_or_risk", timeoutSec: loginWaitSec };
      const ok = await waitForHumanClearAuthOrRisk(page, loginWaitSec);
      if (!ok) {
        const shot2 = path.resolve(screenshotDir, `LOGIN_TIMEOUT_${safeFilePart(runId)}.png`);
        evidence.screenshots.loginTimeout = shot2;
        await page.screenshot({ path: shot2, fullPage: true }).catch(() => undefined);
        const result = {
          ok: false,
          schemaVersion: "v1",
          provider: "taobao",
          task,
          runId,
          errorCategory: "auth_required",
          error: "login_timeout",
          meta: { startedAt, finishedAt: nowIso(), headless, startUrl },
          takeover,
          evidence,
        };
        const outPath = path.resolve(outputDir, "result.json");
        await writeJson(outPath, result);
        logEvent({ kind: "done", ok: false, runId, task, output: outPath, errorCategory: result.errorCategory, error: result.error });
        await context.close().catch(() => undefined);
        process.exit(2);
      }
    }

    if (task === "auth") {
      const shot3 = path.resolve(screenshotDir, `AFTER_NAV_${safeFilePart(runId)}.png`);
      evidence.screenshots.afterNav = shot3;
      await page.screenshot({ path: shot3, fullPage: true }).catch(() => undefined);
      evidence.url = page.url();
      evidence.title = await page.title().catch(() => "");

      await context.storageState({ path: storageStatePath }).catch(() => undefined);
      logEvent({ kind: "saved_storage_state", path: storageStatePath });

      const outPath = path.resolve(outputDir, "result.json");
      const result = {
        ok: true,
        schemaVersion: "v1",
        provider: "taobao",
        task,
        runId,
        meta: { startedAt, finishedAt: nowIso(), headless, startUrl },
        takeover,
        evidence,
        items: [],
      };
      await writeJson(outPath, result);
      logEvent({ kind: "done", ok: true, runId, task, url: evidence.url, title: evidence.title, count: 0, output: outPath });
      await context.close().catch(() => undefined);
      process.exit(0);
    }

    if (task === "orders") {
      await gotoOrderList(page, orderListUrl ? orderListUrl : null);
      if (await isRiskChallenge(page)) {
        if (headless) throw new Error("captcha_or_risk");
        const shot = path.resolve(screenshotDir, `RISK_${safeFilePart(runId)}.png`);
        evidence.screenshots.risk = shot;
        await page.screenshot({ path: shot, fullPage: true }).catch(() => undefined);
        logEvent({ kind: "need_manual_login", message: "检测到风控/验证码，请完成后继续（只读）", screenshot: shot });
        takeover = { kind: "manual_risk", timeoutSec: loginWaitSec };
        const ok = await waitForHumanClearAuthOrRisk(page, loginWaitSec);
        if (!ok) throw new Error("captcha_or_risk");
      }
      await waitForOrdersReady(page, Math.max(10_000, Math.min(180_000, navTimeoutMs)));
    } else if (task === "metrics") {
      await gotoMetricsHome(page, metricsUrl ? metricsUrl : null);
      if (await isRiskChallenge(page)) {
        if (headless) throw new Error("captcha_or_risk");
        const shot = path.resolve(screenshotDir, `RISK_${safeFilePart(runId)}.png`);
        evidence.screenshots.risk = shot;
        await page.screenshot({ path: shot, fullPage: true }).catch(() => undefined);
        logEvent({ kind: "need_manual_login", message: "检测到风控/验证码，请完成后继续（只读）", screenshot: shot });
        takeover = { kind: "manual_risk", timeoutSec: loginWaitSec };
        const ok = await waitForHumanClearAuthOrRisk(page, loginWaitSec);
        if (!ok) throw new Error("captcha_or_risk");
      }
      await waitForMetricsReady(page, Math.max(10_000, Math.min(180_000, navTimeoutMs)));
    } else {
      await gotoProductList(page, productListUrl ? productListUrl : null);
      if (await isRiskChallenge(page)) {
        if (headless) throw new Error("captcha_or_risk");
        const shot = path.resolve(screenshotDir, `RISK_${safeFilePart(runId)}.png`);
        evidence.screenshots.risk = shot;
        await page.screenshot({ path: shot, fullPage: true }).catch(() => undefined);
        logEvent({ kind: "need_manual_login", message: "检测到风控/验证码，请完成后继续（只读）", screenshot: shot });
        takeover = { kind: "manual_risk", timeoutSec: loginWaitSec };
        const ok = await waitForHumanClearAuthOrRisk(page, loginWaitSec);
        if (!ok) throw new Error("captcha_or_risk");
      }
      await waitForProductsReady(page, Math.max(10_000, Math.min(180_000, navTimeoutMs)));
    }

    const shot3 = path.resolve(screenshotDir, `AFTER_NAV_${safeFilePart(runId)}.png`);
    evidence.screenshots.afterNav = shot3;
    await page.screenshot({ path: shot3, fullPage: true }).catch(() => undefined);

    const items = task === "orders" ? await extractOrders(page, maxItems) : task === "metrics" ? await extractMetrics(page, maxItems) : await extractProducts(page, maxItems);
    if (task === "products") {
      const okItems = items.filter((it: any) => {
        const title = typeof it?.title === "string" ? it.title : "";
        if (!title.trim()) return false;
        if (/^商品名称$/.test(title.trim())) return false;
        if (/商品名称\s*价格\s*库存/.test(String(it?.raw || "").replace(/\s+/g, ""))) return false;
        return true;
      });
      if (okItems.length <= 0) throw new Error("extract_empty_products");
    } else if (task === "orders") {
      const okItems = items.filter((it: any) => typeof it?.orderId === "string" && it.orderId.trim().length >= 10);
      if (okItems.length <= 0) throw new Error("extract_empty_orders");
    } else {
      const okItems = items.filter((it: any) => typeof it?.name === "string" && it.name !== "raw");
      if (okItems.length <= 0) throw new Error("extract_empty_metrics");
    }
    evidence.url = page.url();
    evidence.title = await page.title().catch(() => "");

    await context.storageState({ path: storageStatePath }).catch(() => undefined);
    logEvent({ kind: "saved_storage_state", path: storageStatePath });

    const outPath = path.resolve(outputDir, "result.json");
    const result = {
      ok: true,
      schemaVersion: "v1",
      provider: "taobao",
      task,
      runId,
      meta: { startedAt, finishedAt: nowIso(), headless, startUrl },
      takeover,
      evidence,
      items,
    };
    await writeJson(outPath, result);
    logEvent({ kind: "done", ok: true, runId, task, url: evidence.url, title: evidence.title, count: items.length, output: outPath });
    await context.close().catch(() => undefined);
  } catch (e) {
    const shotE = path.resolve(screenshotDir, `ERROR_${safeFilePart(runId)}.png`);
    evidence.screenshots.error = shotE;
    await page.screenshot({ path: shotE, fullPage: true }).catch(() => undefined);
    const failure = classifyFailure({ error: e, url: page.url(), stage: task });
    const outPath = path.resolve(outputDir, "result.json");
    const result = {
      ok: false,
      schemaVersion: "v1",
      provider: "taobao",
      task,
      runId,
      errorCategory: failure.category,
      error: failure.message,
      meta: { startedAt, finishedAt: nowIso(), headless, startUrl },
      takeover,
      evidence: { ...evidence, url: page.url(), title: await page.title().catch(() => "") },
    };
    await writeJson(outPath, result);
    logEvent({ kind: "done", ok: false, runId, task, output: outPath, errorCategory: failure.category, error: failure.message });
    await context.close().catch(() => undefined);
    process.exit(1);
  }
}

main().catch((e) => {
  logEvent({ kind: "error", message: e?.message || String(e || "unknown_error") });
  process.exitCode = 1;
});
