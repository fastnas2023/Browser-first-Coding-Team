import { chromium, type BrowserContext, type Page, type Frame } from "playwright";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promises as fs } from "node:fs";
import { loadEnvFile } from "./env";

type RiskMode = "readOnly" | "allowWrites";
type HumanMode = "off" | "pause" | "smart";

type AgentAction =
  | { type: "goto"; url: string; waitUntil?: "domcontentloaded" | "load" }
  | { type: "click"; text: string }
  | { type: "fill"; field: string; value: string }
  | { type: "wait"; ms: number }
  | { type: "extract"; spec: string }
  | { type: "done"; summary: string };

type LlmDecision = {
  ok: boolean;
  action: AgentAction;
  confidence: number;
  reasoning: string;
  needLogin?: boolean;
  risk?: { level: "low" | "medium" | "high"; reason: string };
};

type ExtractResult = {
  ok: boolean;
  data: any;
  confidence: number | null;
  reason: string;
};

type PageSummary = {
  url: string;
  title: string;
  breadcrumbs: string[];
  menu: string[];
  tableHeaders: string[];
  pagination: { text: string; current: number | null; total: number | null };
};

async function readOneLine(): Promise<string> {
  process.stdin.resume();
  process.stdin.setEncoding("utf8");
  return new Promise((resolve) => {
    const onData = (chunk: any) => {
      const text = String(chunk ?? "");
      process.stdin.off("data", onData);
      resolve(text.replace(/\r?\n/g, "").trim());
    };
    process.stdin.on("data", onData);
  });
}

async function readOneLineWithTimeout(timeoutMs: number): Promise<string | null> {
  const ms = Math.max(0, timeoutMs);
  if (ms === 0) {
    return readOneLine();
  }
  return Promise.race([
    readOneLine(),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), ms)),
  ]);
}

async function extractUiErrors(page: Page): Promise<{ messages: string[]; hit: boolean }> {
  const keywords = [
    "接口异常",
    "系统异常",
    "系统繁忙",
    "网络异常",
    "请求失败",
    "加载失败",
    "服务异常",
    "请稍后",
    "error",
    "failed",
  ];

  const frames = page.frames();
  const all: string[] = [];
  for (const frame of frames) {
    const part = await frame
      .evaluate((kw) => {
        const visible = (el: Element) => {
          const s = window.getComputedStyle(el);
          if (s.display === "none" || s.visibility === "hidden" || s.opacity === "0") return false;
          return true;
        };
        const norm = (t: string) => t.replace(/\s+/g, " ").trim();
        const hits: string[] = [];
        const seen = new Set<string>();

        const selectors = [
          "[role=alert]",
          ".ant-message",
          ".ant-notification",
          ".ant-alert",
          ".next-message",
          ".next-notification",
          ".toast",
          ".Toast",
          ".error",
          ".Error",
        ];
        const roots = selectors.flatMap((s) => Array.from(document.querySelectorAll(s)));
        for (const el of roots) {
          if (!visible(el)) continue;
          const txt = norm((el as any).innerText || el.textContent || "");
          if (!txt) continue;
          if (kw.some((k: string) => txt.toLowerCase().includes(String(k).toLowerCase()))) {
            if (!seen.has(txt)) {
              seen.add(txt);
              hits.push(txt.slice(0, 220));
            }
          }
          if (hits.length >= 8) break;
        }

        if (hits.length < 8) {
          const els = Array.from(document.querySelectorAll("div,span,p"));
          for (const el of els) {
            if (!visible(el)) continue;
            const txt = norm((el as any).innerText || el.textContent || "");
            if (!txt) continue;
            if (txt.length < 2 || txt.length > 220) continue;
            if (kw.some((k: string) => txt.toLowerCase().includes(String(k).toLowerCase()))) {
              if (!seen.has(txt)) {
                seen.add(txt);
                hits.push(txt);
              }
            }
            if (hits.length >= 8) break;
          }
        }

        return hits;
      }, keywords)
      .catch(() => []);

    if (Array.isArray(part)) {
      for (const x of part) {
        const s = String(x || "").trim();
        if (!s) continue;
        all.push(s);
        if (all.length >= 10) break;
      }
    }
    if (all.length >= 10) break;
  }

  const uniq: string[] = [];
  const seen = new Set<string>();
  for (const m of all) {
    if (seen.has(m)) continue;
    seen.add(m);
    uniq.push(m);
  }
  return { messages: uniq.slice(0, 10), hit: uniq.length > 0 };
}

async function collectPageSummary(page: Page): Promise<PageSummary> {
  const out = await page
    .evaluate(() => {
      const visible = (el: Element) => {
        const s = window.getComputedStyle(el);
        if (s.display === "none" || s.visibility === "hidden" || s.opacity === "0") return false;
        return true;
      };
      const norm = (t: string) => t.replace(/\s+/g, " ").trim();
      const uniqPush = (arr: string[], seen: Set<string>, t: string, maxLen: number) => {
        const s = norm(t);
        if (!s) return;
        const x = s.slice(0, maxLen);
        if (seen.has(x)) return;
        seen.add(x);
        arr.push(x);
      };

      const breadcrumbs: string[] = [];
      const bcSeen = new Set<string>();
      const bcSelectors = [
        ".breadcrumb",
        ".ant-breadcrumb",
        "[aria-label*=breadcrumb i]",
        "[role=navigation] .breadcrumb",
      ];
      const bcRoots = bcSelectors.flatMap((s) => Array.from(document.querySelectorAll(s)));
      for (const root of bcRoots) {
        if (!visible(root)) continue;
        const items = Array.from(root.querySelectorAll("a,span,li")).map((x) => norm((x as any).innerText || x.textContent || ""));
        for (const it of items) {
          if (!it) continue;
          uniqPush(breadcrumbs, bcSeen, it, 32);
          if (breadcrumbs.length >= 10) break;
        }
        if (breadcrumbs.length >= 10) break;
      }

      const menu: string[] = [];
      const menuSeen = new Set<string>();
      const menuRoots = Array.from(document.querySelectorAll("aside, nav, [role=navigation], .sider, .sidebar")).slice(0, 6);
      for (const root of menuRoots) {
        if (!visible(root)) continue;
        const items = Array.from(root.querySelectorAll("a,button,[role=menuitem],[role=link]"));
        for (const el of items) {
          if (!visible(el)) continue;
          const txt = norm((el as any).innerText || el.textContent || "");
          if (!txt || txt.length > 24) continue;
          uniqPush(menu, menuSeen, txt, 24);
          if (menu.length >= 40) break;
        }
        if (menu.length >= 40) break;
      }

      const tableHeaders: string[] = [];
      const thSeen = new Set<string>();
      const tables = Array.from(document.querySelectorAll("table")).slice(0, 3);
      for (const t of tables) {
        if (!visible(t)) continue;
        const ths = Array.from(t.querySelectorAll("thead th, thead td, th"));
        for (const th of ths) {
          if (!visible(th)) continue;
          const txt = norm((th as any).innerText || th.textContent || "");
          if (!txt || txt.length > 24) continue;
          uniqPush(tableHeaders, thSeen, txt, 24);
          if (tableHeaders.length >= 20) break;
        }
        if (tableHeaders.length >= 20) break;
      }

      const pageText = norm(document.body?.innerText || "");
      const pg = { text: "", current: null as number | null, total: null as number | null };
      const pgSelectors = [".pagination", ".ant-pagination", ".next-pagination", "[role=navigation] .pagination"];
      const pgRoots = pgSelectors.flatMap((s) => Array.from(document.querySelectorAll(s)));
      for (const root of pgRoots) {
        if (!visible(root)) continue;
        const txt = norm((root as any).innerText || root.textContent || "");
        if (!txt) continue;
        pg.text = txt.slice(0, 120);
        const m1 = txt.match(/(\d+)\s*\/\s*(\d+)/);
        if (m1) {
          pg.current = Number(m1[1]);
          pg.total = Number(m1[2]);
        }
        break;
      }
      if (!pg.text) {
        const m2 = pageText.match(/第\s*(\d+)\s*页[\s\S]{0,20}共\s*(\d+)\s*页/);
        if (m2) {
          pg.text = m2[0].slice(0, 120);
          pg.current = Number(m2[1]);
          pg.total = Number(m2[2]);
        }
      }

      return {
        url: location.href,
        title: document.title,
        breadcrumbs,
        menu,
        tableHeaders,
        pagination: pg,
      };
    })
    .catch(() => null);

  if (!out) {
    return { url: page.url(), title: await page.title().catch(() => ""), breadcrumbs: [], menu: [], tableHeaders: [], pagination: { text: "", current: null, total: null } };
  }
  return out as any;
}

function diffSummary(prev: PageSummary | null, next: PageSummary): any {
  if (!prev) {
    return { ok: true, changed: true, changedKeys: ["url", "title", "breadcrumbs", "menu", "tableHeaders", "pagination"] };
  }
  const changedKeys: string[] = [];
  const eqArr = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
  if (prev.url !== next.url) changedKeys.push("url");
  if (prev.title !== next.title) changedKeys.push("title");
  if (!eqArr(prev.breadcrumbs, next.breadcrumbs)) changedKeys.push("breadcrumbs");
  if (!eqArr(prev.menu, next.menu)) changedKeys.push("menu");
  if (!eqArr(prev.tableHeaders, next.tableHeaders)) changedKeys.push("tableHeaders");
  if (prev.pagination.text !== next.pagination.text) changedKeys.push("pagination");
  return { ok: true, changed: changedKeys.length > 0, changedKeys };
}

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

function safeHostname(url: string): string {
  try {
    const u = new URL(url);
    return u.hostname.replace(/[^a-zA-Z0-9._-]/g, "_") || "unknown";
  } catch {
    return "unknown";
  }
}

function tsForFile(): string {
  const iso = new Date().toISOString(); // 2026-03-17T01:02:03.123Z
  return iso.replace(/\..*Z$/, "Z").replace(/[-:]/g, "").replace("T", "-").replace("Z", "");
}

function safeFilePart(input: string): string {
  const s = String(input || "")
    .trim()
    .slice(0, 120)
    .replace(/[^\p{L}\p{N}._-]+/gu, "_")
    .replace(/^_+|_+$/g, "");
  return s || "unknown";
}

function extractBalancedJsonObject(text: string): string | null {
  const s = String(text || "");
  const start = s.indexOf("{");
  if (start < 0) {
    return null;
  }
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < s.length; i += 1) {
    const ch = s[i] ?? "";
    if (inString) {
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === "\\") {
        escape = true;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      depth += 1;
      continue;
    }
    if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return s.slice(start, i + 1);
      }
    }
  }
  return null;
}

type LlmConfig = { provider: string; model: string };

let activeLlm: LlmConfig = { provider: "minimax", model: "" };

async function llmJson(prompt: string) {
  const provider = String(activeLlm.provider || "minimax").trim().toLowerCase();
  const isMinimax = provider === "minimax";
  const isOllama = provider === "ollama";
  const isDeepseek = provider === "deepseek";

  const baseUrl = isOllama
    ? envValue("OLLAMA_BASE_URL") ?? "http://127.0.0.1:11434"
    : isMinimax
      ? envValue("MINIMAX_BASE_URL") ?? "https://api.minimaxi.com/v1"
      : isDeepseek
        ? envValue("DEEPSEEK_BASE_URL") ?? "https://api.deepseek.com/v1"
        : envValue("OPENAI_BASE_URL") ?? "https://api.openai.com/v1";

  const apiKey = isOllama ? "" : isMinimax ? envValue("MINIMAX_API_KEY") : isDeepseek ? envValue("DEEPSEEK_API_KEY") : envValue("OPENAI_API_KEY");
  const groupId = envValue("MINIMAX_GROUP_ID");
  if (!isOllama && !apiKey) {
    throw new Error(`missing_env: ${isMinimax ? "MINIMAX_API_KEY" : isDeepseek ? "DEEPSEEK_API_KEY" : "OPENAI_API_KEY"}`);
  }
  if (isMinimax && !groupId) {
    throw new Error("missing_env: MINIMAX_GROUP_ID");
  }

  const model = isOllama
    ? (activeLlm.model.trim() || envValue("OLLAMA_DEFAULT_MODEL") || "qwen2.5-coder:7b")
    : isMinimax
      ? (activeLlm.model.trim() || envValue("MINIMAX_DEFAULT_MODEL") || "MiniMax-M2.5")
      : isDeepseek
        ? (activeLlm.model.trim() || envValue("DEEPSEEK_DEFAULT_MODEL") || "deepseek-chat")
        : (activeLlm.model.trim() || envValue("OPENAI_DEFAULT_MODEL") || "gpt-4.1-mini");

  const endpoint = isOllama ? `${normalizeBaseUrl(baseUrl)}/v1/chat/completions` : `${normalizeBaseUrl(baseUrl)}/chat/completions`;
  const fetchOnce = async () => {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 60_000);
    try {
      const body: any = {
        model,
        temperature: 0.1,
        messages: [
          { role: "system", content: "Follow the output format strictly." },
          { role: "user", content: prompt },
        ],
      };
      if (!isOllama) {
        body.response_format = { type: "json_object" };
      }
      if (isMinimax) {
        body.reasoning_split = true;
      }
      return await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(isOllama ? {} : { Authorization: `Bearer ${apiKey}` }),
          ...(isMinimax && groupId ? { "X-MINIMAX-GROUP-ID": groupId, "X-Group-Id": groupId } : {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(t);
    }
  };

  let resp: Response;
  try {
    resp = await fetchOnce();
  } catch {
    await new Promise((r) => setTimeout(r, 800));
    resp = await fetchOnce();
  }

  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`llm_http_${resp.status}: ${text.slice(0, 800)}`);
  }
  const payload = JSON.parse(text) as any;
  const content = payload?.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error("llm_bad_response: missing_content");
  }
  const normalized = stripThinking(String(content)).replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
  try {
    return JSON.parse(normalized) as any;
  } catch (err) {
    const extracted = extractBalancedJsonObject(normalized);
    if (extracted) {
      return JSON.parse(extracted) as any;
    }
    throw err;
  }
}

let stdoutBroken = false;
process.stdout.on("error", (err: any) => {
  if (String(err?.code ?? "") === "EPIPE") {
    stdoutBroken = true;
    return;
  }
});

function logEvent(event: any) {
  if (stdoutBroken) {
    return;
  }
  try {
    process.stdout.write(JSON.stringify({ ts: nowIso(), ...event }) + "\n");
  } catch (err: any) {
    if (String(err?.code ?? "") === "EPIPE") {
      stdoutBroken = true;
      return;
    }
    throw err;
  }
}

function isTaobaoUrl(u: string): boolean {
  try {
    const x = new URL(u);
    return /(^|\.)taobao\.com$/i.test(x.hostname);
  } catch {
    return false;
  }
}

async function detectLogin(page: Page): Promise<boolean> {
  const url = page.url();
  if (/login|passport|signin|auth/i.test(url)) {
    return true;
  }
  const hasPwd = await page
    .locator('input[type="password"]')
    .first()
    .isVisible({ timeout: 500 })
    .catch(() => false);
  return hasPwd;
}

async function detectRiskChallenge(page: Page): Promise<boolean> {
  const url = page.url();
  if (/error\.taobao\.com/i.test(url)) return true;
  if (/captcha|verify|risk/i.test(url)) return true;
  const frames = page.frames();
  const patterns: RegExp[] = [
    /unusual\s+traffic/i,
    /slide\s+to\s+verify/i,
    /security\s+check/i,
    /请.*滑动.*验证/,
    /拖动.*滑块/,
    /安全验证/,
    /异常流量/,
    /页面无法访问/,
    /抱歉.*无法访问/,
  ];
  for (const frame of frames) {
    for (const re of patterns) {
      const ok = await frame
        .getByText(re, { exact: false })
        .first()
        .isVisible({ timeout: 250 })
        .catch(() => false);
      if (ok) return true;
    }
  }
  return false;
}

async function waitForHumanClearAuthOrRisk(page: Page, timeoutMs: number): Promise<boolean> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const onLogin = await detectLogin(page);
    const onRisk = await detectRiskChallenge(page);
    if (!onLogin && !onRisk) {
      return true;
    }
    await page.waitForTimeout(1000);
  }
  return false;
}

async function listVisibleClickableTexts(frame: Frame, limit: number): Promise<string[]> {
  const items = await frame
    .evaluate((max) => {
      const visible = (el: Element) => {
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
        if (s.length < 1 || s.length > 24) return;
        if (seen.has(s)) return;
        seen.add(s);
        out.push(s);
      };
      const candidates = Array.from(document.querySelectorAll("a, button, [role=menuitem], [role=link], [role=button]"));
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

async function listFieldHints(frame: Frame, limit: number): Promise<Array<{ label: string; placeholder: string }>> {
  const items = await frame
    .evaluate((max) => {
      const visible = (el: Element) => {
        const s = window.getComputedStyle(el);
        if (s.display === "none" || s.visibility === "hidden" || s.opacity === "0") return false;
        return true;
      };
      const norm = (t: string) => t.replace(/\s+/g, " ").trim();
      const out: Array<{ label: string; placeholder: string }> = [];
      const seen = new Set<string>();
      const inputs = Array.from(document.querySelectorAll("input, textarea"));
      for (const el of inputs) {
        if (!visible(el)) continue;
        const input = el as HTMLInputElement;
        const ph = norm(input.getAttribute("placeholder") || "");
        let label = "";
        const id = input.getAttribute("id") || "";
        if (id) {
          const lab = document.querySelector(`label[for=\"${CSS.escape(id)}\"]`);
          if (lab) label = norm((lab as any).innerText || lab.textContent || "");
        }
        const key = `${label}||${ph}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ label, placeholder: ph });
        if (out.length >= max) break;
      }
      return out;
    }, limit)
    .catch(() => []);
  return Array.isArray(items) ? items.slice(0, limit) : [];
}

function isHighRiskClickText(text: string): boolean {
  const t = text.trim();
  return /(保存|提交|发布|上架|删除|确认|付款|支付|报名|同意|开通|授权|核销|发货|退款|转账|充值)/i.test(t);
}

function shouldPauseBeforeAction(input: {
  humanMode: HumanMode;
  decision: LlmDecision;
  riskMode: RiskMode;
  humanConfidenceMin: number;
  lastActionSummary: string;
}): boolean {
  if (input.humanMode === "pause") {
    return true;
  }
  if (input.humanMode !== "smart") {
    return false;
  }
  const riskLevel = input.decision.risk?.level ?? "low";
  if (riskLevel !== "low") {
    return true;
  }
  if (typeof input.decision.confidence === "number" && input.decision.confidence < input.humanConfidenceMin) {
    return true;
  }
  if (input.lastActionSummary.includes("failed") || input.lastActionSummary.includes("blocked") || input.lastActionSummary.includes("action_exception")) {
    return true;
  }
  const a = input.decision.action;
  if (a.type === "click" && (input.riskMode === "readOnly" && isHighRiskClickText(a.text))) {
    return true;
  }
  return false;
}

async function humanPauseOnce(input: {
  stepIndex: number;
  action: AgentAction;
  reason: string;
  timeoutSec: number;
}): Promise<"exec" | "manual" | "quit"> {
  logEvent({
    kind: "human_pause",
    stepIndex: input.stepIndex,
    reason: input.reason,
    instruction: input.timeoutSec > 0 ? `回车=执行；m=我手动操作后继续；q=退出（${input.timeoutSec}s 无输入默认执行）` : "回车=执行；m=我手动操作后继续；q=退出",
    suggestedAction: input.action,
  });
  const line = await readOneLineWithTimeout(input.timeoutSec * 1000);
  const cmd = (line ?? "").toLowerCase();
  if (cmd === "q") {
    return "quit";
  }
  if (cmd === "m") {
    return "manual";
  }
  return "exec";
}

async function clickByTextInAnyFrame(page: Page, text: string, timeoutMs: number): Promise<boolean> {
  const frames = page.frames();
  for (const frame of frames) {
    const re = new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    const ok =
      (await frame
        .getByRole("link", { name: re })
        .first()
        .click({ timeout: timeoutMs })
        .then(() => true)
        .catch(() => false)) ||
      (await frame
        .getByRole("button", { name: re })
        .first()
        .click({ timeout: timeoutMs })
        .then(() => true)
        .catch(() => false)) ||
      (await frame
        .getByText(re, { exact: false })
        .first()
        .click({ timeout: timeoutMs })
        .then(() => true)
        .catch(() => false));
    if (ok) {
      return true;
    }
  }
  return false;
}

async function fillByFieldHintInAnyFrame(page: Page, field: string, value: string, timeoutMs: number): Promise<boolean> {
  const frames = page.frames();
  for (const frame of frames) {
    const re = new RegExp(field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    const ok =
      (await frame
        .getByLabel(re)
        .first()
        .fill(value, { timeout: timeoutMs })
        .then(() => true)
        .catch(() => false)) ||
      (await frame
        .getByPlaceholder(re)
        .first()
        .fill(value, { timeout: timeoutMs })
        .then(() => true)
        .catch(() => false));
    if (ok) {
      return true;
    }
  }
  return false;
}

async function extractWithLlm(input: { goal: string; url: string; pageTitle: string; pageTextSnippets: string[]; limit: number }): Promise<ExtractResult> {
  const prompt = [
    "你是网页只读信息提取器。",
    "根据 goal，从提供的页面文本片段中提取结果。不要建议点击或写入。",
    "只输出 JSON：",
    "{",
    '  "ok": boolean,',
    '  "confidence": number,',
    '  "reason": string,',
    '  "data": any',
    "}",
    "",
    `goal=${input.goal}`,
    `url=${input.url}`,
    `pageTitle=${input.pageTitle}`,
    `snippets=${JSON.stringify(input.pageTextSnippets.slice(0, input.limit))}`,
  ].join("\n");

  const parsed = await llmJson(prompt);
  return {
    ok: Boolean(parsed?.ok),
    confidence: typeof parsed?.confidence === "number" ? parsed.confidence : null,
    reason: String(parsed?.reason ?? ""),
    data: parsed?.data ?? null,
  };
}

async function collectSnippets(page: Page, limit: number): Promise<string[]> {
  const items = await page
    .evaluate((max) => {
      const norm = (t: string) => t.replace(/\s+/g, " ").trim();
      const out: string[] = [];
      const seen = new Set<string>();
      const push = (t: string) => {
        const s = norm(t);
        if (!s) return;
        if (s.length < 2 || s.length > 160) return;
        if (seen.has(s)) return;
        seen.add(s);
        out.push(s);
      };
      const els = Array.from(document.querySelectorAll("h1,h2,h3,[role=heading],table,thead,tbody,tr,td,th,li,p,span"));
      for (const el of els) {
        const txt = norm((el as any).innerText || el.textContent || "");
        if (txt) push(txt);
        if (out.length >= max) break;
      }
      if (out.length === 0) {
        const body = norm((document.body as any)?.innerText || document.body?.textContent || "");
        const parts = body
          .split(/\n|\.|\||•|·|—|–/)
          .map(norm)
          .filter((x) => x.length >= 2 && x.length <= 160);
        for (const p of parts) {
          push(p);
          if (out.length >= max) break;
        }
      }
      return out;
    }, limit)
    .catch(() => []);
  const arr = Array.isArray(items) ? items.slice(0, limit) : [];
  if (arr.length > 0) {
    return arr;
  }
  const bodyText = await page
    .locator("body")
    .innerText({ timeout: 3000 })
    .catch(() => "");
  const norm = (t: string) => String(t || "").replace(/\s+/g, " ").trim();
  const parts = bodyText
    .split(/\r?\n/)
    .map(norm)
    .filter((x) => x.length >= 2 && x.length <= 160);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const p of parts) {
    if (seen.has(p)) continue;
    seen.add(p);
    out.push(p);
    if (out.length >= limit) break;
  }
  return out;
}

async function decideNextAction(input: {
  goal: string;
  riskMode: RiskMode;
  maxSteps: number;
  stepIndex: number;
  url: string;
  pageTitle: string;
  clickables: string[];
  fields: Array<{ label: string; placeholder: string }>;
  lastActionSummary: string;
}): Promise<LlmDecision> {
  const prompt = [
    "你是一个浏览器临时代理（Live Agent）。你需要在网页上逐步完成用户目标。",
    "你只能输出一个下一步动作(action)。不要输出多余文字。",
    "",
    "动作 schema（只输出其中一种）：",
    "- goto: {\"type\":\"goto\",\"url\":\"https://...\"}",
    "- click: {\"type\":\"click\",\"text\":\"按钮或菜单文本\"}",
    "- fill: {\"type\":\"fill\",\"field\":\"字段标签或placeholder\",\"value\":\"要输入的内容\"}",
    "- wait: {\"type\":\"wait\",\"ms\":800}",
    "- extract: {\"type\":\"extract\",\"spec\":\"用一句话描述要从当前页面提取的数据结构\"}",
    "- done: {\"type\":\"done\",\"summary\":\"一句话总结完成情况\"}",
    "",
    "行为准则：",
    "- 只有在你认为已经到达目标页面并准备输出最终结果时，才使用 extract 或 done。",
    "- 不要用 extract 来探路或枚举页面结构；探路优先使用 click/goto/wait/fill。",
    "",
    "风险约束：",
    input.riskMode === "readOnly"
      ? "- 当前为只读模式：禁止点击或建议任何会提交/保存/发布/删除/支付/确认的按钮。若必须点击，请改为 extract 并说明无法安全继续。"
      : "- 当前允许写操作，但仍需谨慎，尽量先 extract 验证。",
    "",
    "输入：",
    `goal=${input.goal}`,
    `step=${input.stepIndex + 1}/${input.maxSteps}`,
    `url=${input.url}`,
    `pageTitle=${input.pageTitle}`,
    `lastAction=${input.lastActionSummary || ""}`,
    `clickables=${JSON.stringify(input.clickables.slice(0, 60))}`,
    `fields=${JSON.stringify(input.fields.slice(0, 20))}`,
    "",
    "只输出 JSON：",
    "{",
    '  "ok": true,',
    '  "action": { ... },',
    '  "confidence": 0.0,',
    '  "reasoning": "string",',
    '  "risk": {"level":"low|medium|high","reason":"string"}',
    "}",
  ].join("\n");

  const parsed = await llmJson(prompt);
  const action = parsed?.action ?? null;
  const type = typeof action?.type === "string" ? action.type : "";
  const confidence = typeof parsed?.confidence === "number" ? parsed.confidence : 0;
  const reasoning = String(parsed?.reasoning ?? "");
  const risk = parsed?.risk && typeof parsed.risk === "object" ? parsed.risk : undefined;

  if (type === "goto" && typeof action.url === "string") {
    return { ok: true, action: { type: "goto", url: String(action.url) }, confidence, reasoning, risk };
  }
  if (type === "click" && typeof action.text === "string") {
    return { ok: true, action: { type: "click", text: String(action.text) }, confidence, reasoning, risk };
  }
  if (type === "fill" && typeof action.field === "string" && typeof action.value === "string") {
    return { ok: true, action: { type: "fill", field: String(action.field), value: String(action.value) }, confidence, reasoning, risk };
  }
  if (type === "wait") {
    const ms = clampInt(toInt(String(action.ms ?? "800"), 800), 200, 10_000);
    return { ok: true, action: { type: "wait", ms }, confidence, reasoning, risk };
  }
  if (type === "extract" && typeof action.spec === "string") {
    return { ok: true, action: { type: "extract", spec: String(action.spec) }, confidence, reasoning, risk };
  }
  if (type === "done" && typeof action.summary === "string") {
    return { ok: true, action: { type: "done", summary: String(action.summary) }, confidence, reasoning, risk };
  }
  return { ok: false, action: { type: "wait", ms: 800 }, confidence: 0, reasoning: "bad_llm_action", risk: { level: "high", reason: "bad_llm_action" } };
}

async function setNetworkGuard(context: BrowserContext, input: { enabled: boolean; allowNonGetRequests: boolean }) {
  if (!input.enabled) {
    await context.unroute("**/*").catch(() => undefined);
    return;
  }
  await context.unroute("**/*").catch(() => undefined);
  await context.route("**/*", async (route) => {
    const req = route.request();
    const method = req.method().toUpperCase();
    const allow = input.allowNonGetRequests || method === "GET" || method === "HEAD" || method === "OPTIONS";
    if (!allow) {
      await route.abort().catch(() => undefined);
      return;
    }
    await route.continue().catch(() => undefined);
  });
}

async function main() {
  const args = parseArgs(process.argv);
  const url = String(args.url ?? "").trim();
  const goal = String(args.goal ?? "").trim();
  const maxSteps = clampInt(toInt(args.maxSteps, 8), 1, 30);
  const riskMode: RiskMode = args.risk === "allowWrites" ? "allowWrites" : "readOnly";
  const humanMode: HumanMode = args.humanMode === "pause" ? "pause" : args.humanMode === "smart" ? "smart" : "off";
  const humanTimeoutSec = clampInt(toInt(args.humanTimeoutSec, 0), 0, 300);
  const humanConfidenceMin = Math.max(0, Math.min(1, Number(args.humanConfidenceMin ?? 0.75)));
  const headless = args.headless === "true";
  const loginWaitMin = clampInt(toInt(args.loginWaitMin, 12), 1, 60);
  const clickableLimit = clampInt(toInt(args.clickableLimit, 60), 10, 120);
  const snippetLimit = clampInt(toInt(args.snippetLimit, 80), 20, 200);
  const fieldLimit = clampInt(toInt(args.fieldLimit, 20), 5, 60);
  const blockNonGet = args.blockNonGet === "true";

  if (!url) {
    throw new Error("missing_arg: --url");
  }
  if (!goal) {
    throw new Error("missing_arg: --goal");
  }

  await loadEnvFile(path.resolve(repoRootDir(), ".env"));

  const provider = String(args.provider ?? envValue("TRAE_PROVIDER") ?? "minimax").trim().toLowerCase();
  const model = String(args.model ?? "").trim();
  activeLlm = { provider, model };

  const missingEnv: string[] = [];
  if (provider === "minimax") {
    if (!envValue("MINIMAX_API_KEY")) missingEnv.push("MINIMAX_API_KEY");
    if (!envValue("MINIMAX_GROUP_ID")) missingEnv.push("MINIMAX_GROUP_ID");
  } else if (provider === "openai") {
    if (!envValue("OPENAI_API_KEY")) missingEnv.push("OPENAI_API_KEY");
  } else if (provider === "deepseek") {
    if (!envValue("DEEPSEEK_API_KEY")) missingEnv.push("DEEPSEEK_API_KEY");
  } else if (provider === "ollama") {
  } else {
    missingEnv.push(`unsupported_provider:${provider}`);
  }
  if (missingEnv.length > 0) {
    logEvent({ kind: "error", stage: "llm_config", message: "missing_env", missingEnv });
    process.exitCode = 2;
    return;
  }

  try {
    await llmJson('只输出 JSON：{"ok":true}');
    logEvent({ kind: "llm_ready", provider, model: activeLlm.model || null });
  } catch (e: any) {
    logEvent({ kind: "error", stage: "llm_preflight", message: e?.message || "llm_preflight_failed" });
    process.exitCode = 2;
    return;
  }

  const demoRoot = demoRootDir();
  const host = safeHostname(url);
  const isTaobao = isTaobaoUrl(url);
  const storageDir = isTaobao ? path.resolve(demoRoot, "storageState") : path.resolve(demoRoot, "storageState", "live_agent");
  const storageStatePath = isTaobao ? path.resolve(storageDir, "taobao.auth.json") : path.resolve(storageDir, `${host}.auth.json`);
  await fs.mkdir(storageDir, { recursive: true });
  const storageExists = await fs
    .access(storageStatePath)
    .then(() => true)
    .catch(() => false);

  const runId = `live-${Date.now()}`;
  const userDataDir = isTaobao
    ? path.resolve(demoRoot, "storageState", ".taobao_smoke_profile")
    : path.resolve(demoRoot, "storageState", ".runProfiles", runId);
  await fs.mkdir(userDataDir, { recursive: true });

  const ua =
    envValue("PLAYWRIGHT_USER_AGENT") ??
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36";
  const launchOpts = {
    headless,
    viewport: null as any,
    ignoreDefaultArgs: ["--enable-automation"],
    args: ["--no-first-run", "--no-default-browser-check", "--disable-blink-features=AutomationControlled"],
    storageState: storageExists ? storageStatePath : undefined,
    locale: "zh-CN",
    timezoneId: "Asia/Shanghai",
    userAgent: ua,
  };
  let context: BrowserContext;
  try {
    context = await chromium.launchPersistentContext(userDataDir, (isTaobao ? { ...launchOpts, channel: "chrome" } : launchOpts) as any);
  } catch {
    context = await chromium.launchPersistentContext(userDataDir, launchOpts as any);
  }
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined, configurable: true });
  });

  let closing = false;
  const closeContext = async () => {
    if (closing) return;
    closing = true;
    await context.close().catch(() => undefined);
  };
  process.once("SIGINT", () => {
    closeContext()
      .then(() => process.exit(130))
      .catch(() => process.exit(130));
  });

  const page = context.pages()[0] ?? (await context.newPage());
  page.setDefaultTimeout(25_000);

  await setNetworkGuard(context, { enabled: false, allowNonGetRequests: true });

  logEvent({ kind: "start", url, goal, maxSteps, riskMode, humanMode, humanTimeoutSec, humanConfidenceMin, blockNonGet, storageStatePath, storageLoaded: storageExists });

  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(600);

  if (await detectLogin(page) || (await detectRiskChallenge(page))) {
    logEvent({
      kind: "need_manual_login",
      url: page.url(),
      instructions: "请在打开的浏览器窗口完成一次登录/验证码/风控；完成后会自动继续，并保存登录态以便下次复用。",
      storageStatePath,
    });
    const ok = await waitForHumanClearAuthOrRisk(page, loginWaitMin * 60_000);
    if (!ok) {
      logEvent({ kind: "error", stage: "login_timeout", message: "need_manual_login" });
      await closeContext();
      process.exitCode = 2;
      return;
    }
    await context.storageState({ path: storageStatePath }).catch(() => undefined);
  }

  await setNetworkGuard(context, { enabled: blockNonGet && riskMode === "readOnly", allowNonGetRequests: !blockNonGet });

  let lastActionSummary = "";
  let lastSummary: PageSummary | null = null;
  for (let stepIndex = 0; stepIndex < maxSteps; stepIndex += 1) {
    const stepUrl = page.url();
    const pageTitle = await page.title().catch(() => "");

    const summary = await collectPageSummary(page);
    const summaryDiff = diffSummary(lastSummary, summary);
    logEvent({ kind: "page_summary", stepIndex, summary, diff: summaryDiff });
    lastSummary = summary;

    const clickables = await listVisibleClickableTexts(page.mainFrame(), clickableLimit);
    const fields = await listFieldHints(page.mainFrame(), fieldLimit);

    const decision = await decideNextAction({
      goal,
      riskMode,
      maxSteps,
      stepIndex,
      url: stepUrl,
      pageTitle,
      clickables,
      fields,
      lastActionSummary,
    });

    logEvent({
      kind: "step_decision",
      stepIndex,
      url: stepUrl,
      pageTitle,
      decision: { ok: decision.ok, action: decision.action, confidence: decision.confidence, reasoning: decision.reasoning, risk: decision.risk },
    });

    if (!decision.ok) {
      lastActionSummary = "llm_bad_action";
      await page.waitForTimeout(800);
      continue;
    }

    const action = decision.action;

    if (humanMode !== "off" && shouldPauseBeforeAction({ humanMode, decision, riskMode, humanConfidenceMin, lastActionSummary })) {
      const picked = await humanPauseOnce({ stepIndex, action, reason: "pre_action", timeoutSec: humanTimeoutSec });
      if (picked === "quit") {
        logEvent({ kind: "done", stepIndex, summary: "quit_by_user" });
        await closeContext();
        return;
      }
      if (picked === "manual") {
        lastActionSummary = "human_manual_step";
        await page.waitForTimeout(600);
        const uiErr = await extractUiErrors(page);
        if (uiErr.hit) {
          logEvent({ kind: "ui_error", stepIndex, url: page.url(), pageTitle: await page.title().catch(() => ""), messages: uiErr.messages });
        }
        continue;
      }
    }

    try {
      if (action.type === "goto") {
        await page.goto(action.url, { waitUntil: action.waitUntil ?? "domcontentloaded" });
        lastActionSummary = `goto:${action.url}`;
      } else if (action.type === "click") {
        if (riskMode === "readOnly" && isHighRiskClickText(action.text)) {
          logEvent({ kind: "blocked", stepIndex, action, reason: "readOnly_high_risk_click" });
          lastActionSummary = `blocked_click:${action.text}`;
        } else {
          const ok = await clickByTextInAnyFrame(page, action.text, 1800);
          lastActionSummary = ok ? `click:${action.text}` : `click_failed:${action.text}`;
          if (!ok) {
            logEvent({ kind: "action_error", stepIndex, action, error: "click_not_found" });
          }
        }
      } else if (action.type === "fill") {
        const ok = await fillByFieldHintInAnyFrame(page, action.field, action.value, 2000);
        lastActionSummary = ok ? `fill:${action.field}` : `fill_failed:${action.field}`;
        if (!ok) {
          logEvent({ kind: "action_error", stepIndex, action, error: "field_not_found" });
        }
      } else if (action.type === "wait") {
        await page.waitForTimeout(action.ms);
        lastActionSummary = `wait:${action.ms}`;
      } else if (action.type === "extract") {
        const snippets = await collectSnippets(page, snippetLimit);
        const extracted = await extractWithLlm({
          goal: action.spec,
          url: page.url(),
          pageTitle: await page.title().catch(() => ""),
          pageTextSnippets: snippets,
          limit: snippetLimit,
        });
        logEvent({ kind: "extract_result", stepIndex, spec: action.spec, result: extracted });
        if (extracted.ok) {
          logEvent({ kind: "done", stepIndex, summary: "extract_ok", result: extracted.data });
          await closeContext();
          return;
        }
        lastActionSummary = `extract_failed:${action.spec}`;
      } else if (action.type === "done") {
        logEvent({ kind: "done", stepIndex, summary: action.summary });
        await closeContext();
        return;
      }
    } catch (error: any) {
      const message = error instanceof Error ? error.message : String(error);
      logEvent({ kind: "action_exception", stepIndex, action, error: message });
      const shotName = `bfct-live-agent_${tsForFile()}_${safeFilePart(action.type)}_${safeFilePart(message)}.png`;
      const shotPath = path.resolve(os.tmpdir(), shotName);
      await page.screenshot({ path: shotPath, fullPage: true }).catch(() => undefined);
      logEvent({ kind: "error_screenshot", stepIndex, path: shotPath });
      const uiErr = await extractUiErrors(page);
      if (uiErr.hit) {
        logEvent({ kind: "ui_error", stepIndex, url: page.url(), pageTitle: await page.title().catch(() => ""), messages: uiErr.messages });
      }
    }

    const uiErr = await extractUiErrors(page);
    if (uiErr.hit) {
      logEvent({ kind: "ui_error", stepIndex, url: page.url(), pageTitle: await page.title().catch(() => ""), messages: uiErr.messages });
      if (humanMode !== "off") {
        const picked = await humanPauseOnce({ stepIndex, action: { type: "wait", ms: 800 }, reason: "ui_error_detected", timeoutSec: humanTimeoutSec });
        if (picked === "quit") {
          logEvent({ kind: "done", stepIndex, summary: "quit_by_user" });
          await closeContext();
          return;
        }
        if (picked === "manual") {
          lastActionSummary = "human_manual_fix";
          await page.waitForTimeout(600);
          await context.storageState({ path: storageStatePath }).catch(() => undefined);
        }
      }
    }

    if ((await detectLogin(page)) || (await detectRiskChallenge(page))) {
      logEvent({
        kind: "need_manual_login",
        url: page.url(),
        instructions: "检测到登录/验证码/风控，请完成一次人工验证；完成后会继续执行，并保存登录态。",
        storageStatePath,
      });
      const ok = await waitForHumanClearAuthOrRisk(page, loginWaitMin * 60_000);
      if (!ok) {
        logEvent({ kind: "error", stage: "login_timeout", message: "need_manual_login" });
        await closeContext();
        process.exitCode = 2;
        return;
      }
      await context.storageState({ path: storageStatePath }).catch(() => undefined);
      await setNetworkGuard(context, { enabled: blockNonGet && riskMode === "readOnly", allowNonGetRequests: !blockNonGet });
    }
  }

  logEvent({ kind: "done", summary: "max_steps_reached", lastActionSummary });
  await closeContext();
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  logEvent({ kind: "error", stage: "fatal", message });
  process.exitCode = 1;
});
