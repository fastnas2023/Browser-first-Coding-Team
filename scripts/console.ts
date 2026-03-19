import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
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

async function listenWithFallback(server: http.Server, host: string | undefined, preferredPort: number): Promise<number> {
  const maxTries = 30;
  for (let i = 0; i < maxTries; i += 1) {
    const p = preferredPort + i;
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: any) => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        if (host) {
          server.listen(p, host);
        } else {
          server.listen(p);
        }
      });
      return p;
    } catch (error: any) {
      const code = String(error?.code ?? "");
      if (code === "EADDRINUSE") {
        continue;
      }
      throw error;
    }
  }
  throw new Error(`no_available_port_from_${preferredPort}`);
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

function safeJson(res: http.ServerResponse, code: number, data: unknown) {
  const body = JSON.stringify(data, null, 2) + "\n";
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function safeJsonWithHeaders(res: http.ServerResponse, code: number, data: unknown, extraHeaders: Record<string, string>) {
  const body = JSON.stringify(data, null, 2) + "\n";
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

function safeText(res: http.ServerResponse, code: number, text: string, contentType = "text/plain; charset=utf-8") {
  res.writeHead(code, { "Content-Type": contentType, "Cache-Control": "no-store" });
  res.end(text);
}

function safeBytes(res: http.ServerResponse, code: number, buf: Buffer, contentType: string) {
  res.writeHead(code, { "Content-Type": contentType, "Cache-Control": "no-store" });
  res.end(buf);
}

function extContentType(p: string): string {
  const ext = path.extname(p).toLowerCase();
  if (ext === ".html") {
    return "text/html; charset=utf-8";
  }
  if (ext === ".js") {
    return "text/javascript; charset=utf-8";
  }
  if (ext === ".css") {
    return "text/css; charset=utf-8";
  }
  if (ext === ".json") {
    return "application/json; charset=utf-8";
  }
  if (ext === ".md") {
    return "text/markdown; charset=utf-8";
  }
  if (ext === ".txt" || ext === ".log") {
    return "text/plain; charset=utf-8";
  }
  if (ext === ".png") {
    return "image/png";
  }
  if (ext === ".jpg" || ext === ".jpeg") {
    return "image/jpeg";
  }
  if (ext === ".zip") {
    return "application/zip";
  }
  return "application/octet-stream";
}

async function rmrf(p: string): Promise<boolean> {
  const exists = await fileExists(p);
  if (!exists) {
    return false;
  }
  await fs.rm(p, { recursive: true, force: true }).catch(() => undefined);
  return true;
}

async function fileExists(p: string): Promise<boolean> {
  return fs
    .access(p)
    .then(() => true)
    .catch(() => false);
}

async function tailFile(filePath: string, maxChars: number): Promise<string> {
  const content = await fs.readFile(filePath, "utf8").catch(() => "");
  if (content.length <= maxChars) {
    return content;
  }
  return content.slice(content.length - maxChars);
}

async function listLatestObservationPath(demoRoot: string, workflowId: string): Promise<string | null> {
  const obsDir = path.resolve(demoRoot, "artifacts", "observations");
  const entries = await fs.readdir(obsDir, { withFileTypes: true }).catch(() => []);
  const prefix = `demo-${workflowId}-`;
  const candidates: { filePath: string; mtimeMs: number }[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    if (!entry.name.startsWith(prefix) || !entry.name.endsWith(".json")) {
      continue;
    }
    const filePath = path.resolve(obsDir, entry.name);
    const stat = await fs.stat(filePath).catch(() => null);
    if (!stat) {
      continue;
    }
    candidates.push({ filePath, mtimeMs: stat.mtimeMs });
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.filePath ?? null;
}

async function listLatestOutputDir(demoRoot: string, workflowId: string): Promise<string | null> {
  const outputsDir = path.resolve(demoRoot, "artifacts", "outputs");
  const entries = await fs.readdir(outputsDir, { withFileTypes: true }).catch(() => []);
  const prefix = `demo-${workflowId}-`;
  const candidates: { full: string; mtimeMs: number }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    if (!entry.name.startsWith(prefix)) {
      continue;
    }
    const full = path.resolve(outputsDir, entry.name);
    const stat = await fs.stat(full).catch(() => null);
    if (!stat) {
      continue;
    }
    candidates.push({ full, mtimeMs: stat.mtimeMs });
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.full ?? null;
}

async function listRecentRuns(demoRoot: string, workflowId: string, limit = 20): Promise<any[]> {
  const obsDir = path.resolve(demoRoot, "artifacts", "observations");
  const outputsDir = path.resolve(demoRoot, "artifacts", "outputs");
  const screenshotsDir = path.resolve(demoRoot, "artifacts", "screenshots");
  const tracesDir = path.resolve(demoRoot, "artifacts", "traces");
  const obsEntries = await fs.readdir(obsDir, { withFileTypes: true }).catch(() => []);
  const prefix = `demo-${workflowId}-`;
  const candidates: { runId: string; observationPath: string; mtimeMs: number }[] = [];
  for (const entry of obsEntries) {
    if (!entry.isFile()) {
      continue;
    }
    if (!entry.name.startsWith(prefix) || !entry.name.endsWith(".json")) {
      continue;
    }
    const observationPath = path.resolve(obsDir, entry.name);
    const stat = await fs.stat(observationPath).catch(() => null);
    if (!stat) {
      continue;
    }
    candidates.push({ runId: entry.name.slice(0, -".json".length), observationPath, mtimeMs: stat.mtimeMs });
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const out: any[] = [];
  for (const c of candidates.slice(0, Math.max(1, limit))) {
    const outputDir = path.resolve(outputsDir, c.runId);
    const screenshotDir = path.resolve(screenshotsDir, c.runId);
    const tracePath = path.resolve(tracesDir, `${c.runId}.zip`);
    out.push({
      runId: c.runId,
      ts: new Date(c.mtimeMs).toISOString(),
      observationPath: c.observationPath,
      outputDir: (await fileExists(outputDir)) ? outputDir : null,
      screenshotDir: (await fileExists(screenshotDir)) ? screenshotDir : null,
      tracePath: (await fileExists(tracePath)) ? tracePath : null,
      errorPngPath: (await fileExists(path.resolve(screenshotDir, "ERROR.png"))) ? path.resolve(screenshotDir, "ERROR.png") : null,
    });
  }
  return out;
}

async function listLatestResearchObservationPath(demoRoot: string): Promise<string | null> {
  const obsDir = path.resolve(demoRoot, "artifacts", "research", "observations");
  const entries = await fs.readdir(obsDir, { withFileTypes: true }).catch(() => []);
  const candidates: { filePath: string; mtimeMs: number }[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    if (!entry.name.endsWith(".json")) {
      continue;
    }
    const filePath = path.resolve(obsDir, entry.name);
    const stat = await fs.stat(filePath).catch(() => null);
    if (!stat) {
      continue;
    }
    candidates.push({ filePath, mtimeMs: stat.mtimeMs });
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.filePath ?? null;
}

async function listRecentResearchObservations(demoRoot: string, limit = 20): Promise<any[]> {
  const obsDir = path.resolve(demoRoot, "artifacts", "research", "observations");
  const entries = await fs.readdir(obsDir, { withFileTypes: true }).catch(() => []);
  const candidates: { filePath: string; mtimeMs: number; name: string }[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    if (!entry.name.endsWith(".json")) {
      continue;
    }
    const filePath = path.resolve(obsDir, entry.name);
    const stat = await fs.stat(filePath).catch(() => null);
    if (!stat) {
      continue;
    }
    candidates.push({ filePath, mtimeMs: stat.mtimeMs, name: entry.name });
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates.slice(0, Math.max(1, limit)).map((c) => ({ filePath: c.filePath, ts: new Date(c.mtimeMs).toISOString(), name: c.name }));
}

function decodeBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function loadWorkflowMap(workflowMapPath: string): Promise<Record<string, string>> {
  const raw = await fs.readFile(workflowMapPath, "utf8").catch(() => "");
  if (!raw.trim()) {
    return {};
  }
  const parsed = JSON.parse(raw) as any;
  if (!parsed || typeof parsed !== "object") {
    return {};
  }
  return parsed as Record<string, string>;
}

async function pruneGeneratedWorkflows(demoRoot: string): Promise<{ removedWorkflowIds: string[]; changed: boolean }> {
  const workflowMapPath = path.resolve(demoRoot, "workflow_map.json");
  const map = await loadWorkflowMap(workflowMapPath);
  const removed: string[] = [];
  const next: Record<string, string> = {};
  for (const [k, v] of Object.entries(map)) {
    if (typeof v === "string" && v.startsWith("./workflows/generated/")) {
      removed.push(k);
      continue;
    }
    next[k] = v;
  }
  const changed = removed.length > 0;
  if (changed) {
    await fs.writeFile(workflowMapPath, JSON.stringify(next, null, 2) + "\n", "utf8");
  }
  return { removedWorkflowIds: removed, changed };
}

function pickLastMeaningfulLine(text: string): string {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean);
  return lines.length ? lines[lines.length - 1] : "";
}

function tryParseJsonObject(text: string): any | null {
  const s = String(text || "").trim();
  if (!s) {
    return null;
  }
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const header = String(cookieHeader ?? "");
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const p = part.trim();
    if (!p) {
      continue;
    }
    const idx = p.indexOf("=");
    if (idx <= 0) {
      continue;
    }
    const k = p.slice(0, idx).trim();
    const v = p.slice(idx + 1).trim();
    if (k) {
      out[k] = decodeURIComponent(v);
    }
  }
  return out;
}

function ensureSessionId(req: http.IncomingMessage): { sid: string; setCookieHeader: string | null } {
  const cookies = parseCookies(req.headers.cookie);
  const existing = cookies.bfct_sid;
  if (existing && /^[a-zA-Z0-9_-]{8,}$/.test(existing)) {
    return { sid: existing, setCookieHeader: null };
  }
  const sid = crypto.randomUUID().replaceAll("-", "");
  const setCookieHeader = `bfct_sid=${encodeURIComponent(sid)}; Path=/; HttpOnly; SameSite=Lax`;
  return { sid, setCookieHeader };
}

type ChatRole = "user" | "assistant";

type ChatEvent =
  | { ts: string; role: ChatRole; text: string }
  | { ts: string; role: "assistant"; text: string; meta: { intent: string; confidence: number; actions: any[]; ui: any } };

type UserProfile = {
  workflowAliases: Record<string, string>;
  fileAliases: Record<string, string>;
  preferredProvider?: string;
  preferredModel?: string;
};

type PipelinePlanStep =
  | { kind: "observe"; startUrl: string; label: string; timeoutMin: number }
  | { kind: "generate"; goal: string; provider: string; workflowIdHint: string }
  | { kind: "run"; mode: RunMode; headless: boolean; allowInteractiveLogin: boolean; maxIters: number };

type PipelinePlan = {
  id: string;
  createdAt: string;
  status: "await_confirm" | "running" | "done" | "cancelled" | "error";
  cursor: number;
  activeStep: PipelinePlanStep["kind"] | null;
  steps: PipelinePlanStep[];
  inputs: {
    goal: string;
    startUrl: string;
    label: string;
    timeoutMin: number;
    provider: string;
  };
  outputs: {
    observationPath: string | null;
    generatedWorkflowId: string | null;
  };
  error: string | null;
};

type ChatSession = {
  sid: string;
  createdAt: string;
  history: ChatEvent[];
  memory: {
    workflowId: string | null;
    lastObservationPath: string | null;
    lastGoal: string | null;
    lastFilePath: string | null;
    pendingPlan: PipelinePlan | null;
  };
  profile: UserProfile;
};

function normalizeText(s: string): string {
  return String(s || "")
    .trim()
    .replace(/[，。！？、；：]/g, " ")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function extractFirstUrl(text: string): string | null {
  const m = String(text || "").match(/https?:\/\/[^\s"'`<>]+/i);
  return m ? m[0] : null;
}

function extractMinutes(text: string): number | null {
  const m = String(text || "").match(/(\d{1,3})\s*(分钟|min)/i);
  if (!m) {
    return null;
  }
  const v = Number(m[1]);
  return Number.isFinite(v) ? v : null;
}

function extractQuoted(text: string): string | null {
  const m = String(text || "").match(/["“”'‘’]([^"“”'‘’]{2,120})["“”'‘’]/);
  return m ? String(m[1]).trim() : null;
}

function extractAfterKeyword(text: string, keyword: string): string | null {
  const idx = text.indexOf(keyword);
  if (idx < 0) {
    return null;
  }
  const rest = text.slice(idx + keyword.length).trim();
  return rest ? rest : null;
}

function keyByIncludes(text: string, dict: Record<string, string>): string | null {
  for (const [k, v] of Object.entries(dict)) {
    if (k && text.includes(k.toLowerCase())) {
      return v;
    }
  }
  return null;
}

async function readJsonFile(p: string): Promise<any | null> {
  const raw = await fs.readFile(p, "utf8").catch(() => "");
  if (!raw.trim()) {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function ensureDir(p: string) {
  await fs.mkdir(p, { recursive: true });
}

async function loadProfile(profileDir: string, sid: string): Promise<UserProfile> {
  const p = path.resolve(profileDir, `${sid}.json`);
  const obj = await readJsonFile(p);
  const wfAliases = (obj?.workflowAliases ?? {}) as any;
  const fileAliases = (obj?.fileAliases ?? {}) as any;
  return {
    workflowAliases: typeof wfAliases === "object" && wfAliases ? wfAliases : {},
    fileAliases: typeof fileAliases === "object" && fileAliases ? fileAliases : {},
    preferredProvider: typeof obj?.preferredProvider === "string" ? obj.preferredProvider : undefined,
    preferredModel: typeof obj?.preferredModel === "string" ? obj.preferredModel : undefined,
  };
}

async function saveProfile(profileDir: string, sid: string, profile: UserProfile) {
  await ensureDir(profileDir);
  const p = path.resolve(profileDir, `${sid}.json`);
  await fs.writeFile(p, JSON.stringify(profile, null, 2) + "\n", "utf8");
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

async function nluWithLlm(input: {
  provider: string;
  model: string;
  text: string;
  workflows: string[];
  session: ChatSession;
  latestResearchObservationPath: string | null;
  timeoutMs: number;
}): Promise<ParsedCommand | null> {
  const provider = input.provider.trim() || envValue("TRAE_PROVIDER") || "minimax";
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
  const model = isOllama
    ? (input.model.trim() || envValue("OLLAMA_DEFAULT_MODEL") || "qwen2.5:7b")
    : isMinimax
      ? envValue("MINIMAX_DEFAULT_MODEL") ?? "MiniMax-M2.5"
      : isDeepseek
        ? envValue("DEEPSEEK_DEFAULT_MODEL") ?? "deepseek-chat"
        : envValue("OPENAI_DEFAULT_MODEL") ?? "gpt-4.1-mini";
  const groupId = envValue("MINIMAX_GROUP_ID") ?? undefined;
  if (!isOllama && !apiKey) {
    return null;
  }

  const prompt = [
    "你是一个中控台的语义解析器。把用户自然语言指令解析成结构化 intent。",
    "只输出 JSON（不要输出多余文字）。",
    "可选 intents：status, run, stop, observe, generate, open_file, list_runs, list_research, learn_workflow_alias, learn_provider, unknown。",
    "约束：",
    "- workflowId 必须来自 workflows 列表之一；否则输出空字符串。",
    "- 如果用户说“用最新观察”，observationPath 为空即可，服务端会填充。",
    "",
    "输出 JSON schema：",
    "{",
    '  "intent": "status|run|stop|observe|generate|open_file|list_runs|list_research|learn_workflow_alias|learn_provider|unknown",',
    '  "confidence": 0.0,',
    '  "workflowId": "",',
    '  "mode": "autopilot|direct|",',
    '  "startUrl": "",',
    '  "label": "",',
    '  "timeoutMin": 0,',
    '  "observationPath": "",',
    '  "goal": "",',
    '  "filePath": "",',
    '  "alias": "",',
    '  "provider": ""',
    "}",
    "",
    `workflows=${JSON.stringify(input.workflows)}`,
    `session.workflowId=${input.session.memory.workflowId ?? ""}`,
    `latestResearchObservationPath=${input.latestResearchObservationPath ?? ""}`,
    "",
    `用户输入：${input.text}`,
  ].join("\n");

  const url = isOllama ? `${normalizeBaseUrl(baseUrl)}/v1/chat/completions` : `${normalizeBaseUrl(baseUrl)}/chat/completions`;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), Math.max(200, input.timeoutMs));
  let payloadText = "";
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
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(isOllama ? {} : { Authorization: `Bearer ${apiKey}` }),
        ...(isMinimax && groupId ? { "X-MINIMAX-GROUP-ID": groupId, "X-Group-Id": groupId } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    payloadText = await resp.text();
    if (!resp.ok) {
      return null;
    }
    const payload = JSON.parse(payloadText) as any;
    const content = payload?.choices?.[0]?.message?.content;
    if (!content) {
      return null;
    }
    const normalized = stripThinking(String(content)).replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
    const parsed = JSON.parse(normalized) as any;
    const intent = String(parsed?.intent ?? "unknown");
    const confidence = Number(parsed?.confidence ?? 0);
    const workflowId = String(parsed?.workflowId ?? "").trim();
    const mode = String(parsed?.mode ?? "").trim() as RunMode;
    const startUrl = String(parsed?.startUrl ?? "").trim();
    const label = String(parsed?.label ?? "").trim();
    const timeoutMin = clampInt(toInt(String(parsed?.timeoutMin ?? 0), 0), 0, 240);
    const observationPath = String(parsed?.observationPath ?? "").trim();
    const goal = String(parsed?.goal ?? "").trim();
    const filePath = String(parsed?.filePath ?? "").trim();
    const alias = String(parsed?.alias ?? "").trim();
    const outProvider = String(parsed?.provider ?? "").trim();

    if (intent === "status") {
      return { intent: "status", confidence: Number.isFinite(confidence) ? confidence : 0.5 };
    }
    if (intent === "stop") {
      return { intent: "stop", confidence: Number.isFinite(confidence) ? confidence : 0.5 };
    }
    if (intent === "run") {
      if (!workflowId || !input.workflows.includes(workflowId)) {
        return null;
      }
      return { intent: "run", confidence: Number.isFinite(confidence) ? confidence : 0.5, workflowId, mode: mode === "direct" ? "direct" : mode === "autopilot" ? "autopilot" : null };
    }
    if (intent === "observe") {
      return {
        intent: "observe",
        confidence: Number.isFinite(confidence) ? confidence : 0.5,
        startUrl: startUrl || "https://i.alibaba.com/index.htm",
        label: label || "alibaba_seller_backend",
        timeoutMin: timeoutMin || 20,
      };
    }
    if (intent === "generate") {
      return {
        intent: "generate",
        confidence: Number.isFinite(confidence) ? confidence : 0.5,
        observationPath,
        goal,
        workflowId: workflowId || "",
        provider: outProvider || "",
      };
    }
    if (intent === "open_file" && filePath) {
      return { intent: "open_file", confidence: Number.isFinite(confidence) ? confidence : 0.5, path: filePath };
    }
    if (intent === "list_runs") {
      const wf = workflowId && input.workflows.includes(workflowId) ? workflowId : input.session.memory.workflowId ?? input.workflows[0] ?? "unknown";
      return { intent: "list_runs", confidence: Number.isFinite(confidence) ? confidence : 0.5, workflowId: wf };
    }
    if (intent === "list_research") {
      return { intent: "list_research", confidence: Number.isFinite(confidence) ? confidence : 0.5 };
    }
    if (intent === "learn_workflow_alias" && alias && workflowId && input.workflows.includes(workflowId)) {
      return { intent: "learn_workflow_alias", confidence: Number.isFinite(confidence) ? confidence : 0.5, alias, workflowId };
    }
    if (intent === "learn_provider" && outProvider) {
      return { intent: "learn_provider", confidence: Number.isFinite(confidence) ? confidence : 0.5, provider: outProvider.toLowerCase() };
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

function resolveWorkflowIdFromText(input: {
  text: string;
  workflows: string[];
  workflowAliases: Record<string, string>;
  defaultWorkflowId: string | null;
}): string | null {
  const raw = normalizeText(input.text);
  for (const wf of input.workflows) {
    if (raw.includes(wf.toLowerCase())) {
      return wf;
    }
  }
  const aliased = keyByIncludes(raw, input.workflowAliases);
  if (aliased && input.workflows.includes(aliased)) {
    return aliased;
  }
  return input.defaultWorkflowId;
}

type ParsedCommand =
  | { intent: "status"; confidence: number }
  | { intent: "run"; confidence: number; workflowId: string; mode: RunMode | null }
  | { intent: "stop"; confidence: number }
  | { intent: "observe"; confidence: number; startUrl: string; label: string; timeoutMin: number }
  | { intent: "generate"; confidence: number; observationPath: string; goal: string; workflowId: string; provider: string }
  | { intent: "plan_pipeline"; confidence: number; startUrl: string; label: string; timeoutMin: number; goal: string; provider: string; workflowIdHint: string }
  | { intent: "confirm_plan"; confidence: number }
  | { intent: "cancel_plan"; confidence: number }
  | { intent: "open_file"; confidence: number; path: string }
  | { intent: "list_runs"; confidence: number; workflowId: string }
  | { intent: "list_research"; confidence: number }
  | { intent: "learn_workflow_alias"; confidence: number; alias: string; workflowId: string }
  | { intent: "learn_provider"; confidence: number; provider: string }
  | { intent: "unknown"; confidence: number; message: string };

async function parseCommand(options: {
  text: string;
  workflows: string[];
  session: ChatSession;
  latestResearchObservationPath: string | null;
}): Promise<ParsedCommand> {
  const raw = String(options.text || "");
  const s = normalizeText(raw);
  const contains = (re: RegExp) => re.test(raw) || re.test(s);

  if (options.session.memory.pendingPlan && contains(/^(确认|执行|开始执行|就按这个|同意|ok|okay|go)\b/i)) {
    return { intent: "confirm_plan", confidence: 0.9 };
  }
  if (options.session.memory.pendingPlan && contains(/^(取消|撤销|放弃|不要了|cancel|abort)\b/i)) {
    return { intent: "cancel_plan", confidence: 0.9 };
  }

  const providerMatch = raw.match(/(?:以后|默认|优先)\s*(?:用|使用)\s*[:：]?\s*(minimax|openai|anthropic|dashscope|deepseek|ollama)\b/i);
  if (providerMatch) {
    return { intent: "learn_provider", confidence: 0.9, provider: String(providerMatch[1]).toLowerCase() };
  }

  const aliasMatch = raw.match(/(?:记住|以后|别名|简称)\s*[:：]?\s*([^\s=]{1,20})\s*(?:=|是|叫做|当成)\s*([a-zA-Z0-9_-]{6,80})/);
  if (aliasMatch) {
    const alias = String(aliasMatch[1]).trim();
    const wf = String(aliasMatch[2]).trim();
    if (alias && options.workflows.includes(wf)) {
      return { intent: "learn_workflow_alias", confidence: 0.92, alias, workflowId: wf };
    }
  }

  if (contains(/^(状态|现在怎么样|看下状态|status)\b/i) || contains(/状态|运行情况|参数/)) {
    return { intent: "status", confidence: 0.86 };
  }

  if (contains(/停止|终止|停下|stop/i) && !contains(/观察|录制|research|generate|生成/i)) {
    return { intent: "stop", confidence: 0.85 };
  }

  const wantsPipeline =
    contains(/闭环|一条龙|全流程|端到端|pipeline/i) || (contains(/观察|录制|research|observe/i) && contains(/生成|sop|脚本|workflow/i) && contains(/跑|运行|执行|run/i));
  if (wantsPipeline) {
    const startUrl = extractFirstUrl(raw) ?? "https://i.alibaba.com/index.htm";
    const timeoutMin = clampInt(extractMinutes(raw) ?? 20, 1, 240);
    const label = extractAfterKeyword(raw, "label") ?? extractAfterKeyword(raw, "标签") ?? "alibaba_seller_backend";
    const goal = extractAfterKeyword(raw, "目标") ?? extractAfterKeyword(raw, "goal") ?? extractQuoted(raw) ?? "";
    const workflowIdHint = extractAfterKeyword(raw, "workflowId") ?? extractAfterKeyword(raw, "workflow") ?? "generated_from_research_v1";
    const provider = extractAfterKeyword(raw, "provider") ?? options.session.profile.preferredProvider ?? "";
    return {
      intent: "plan_pipeline",
      confidence: 0.78,
      startUrl,
      label: String(label).slice(0, 60),
      timeoutMin,
      goal: String(goal).slice(0, 200),
      provider: String(provider).slice(0, 40),
      workflowIdHint: String(workflowIdHint).slice(0, 80),
    };
  }

  if (contains(/观察|录制|探索|调研|research|observe/i)) {
    const url = extractFirstUrl(raw) ?? "https://i.alibaba.com/index.htm";
    const min = extractMinutes(raw) ?? 20;
    const label = extractAfterKeyword(raw, "label") ?? extractAfterKeyword(raw, "标签") ?? "alibaba_seller_backend";
    return { intent: "observe", confidence: 0.86, startUrl: url, label: String(label).slice(0, 60), timeoutMin: clampInt(min, 1, 240) };
  }

  if (contains(/生成|产出|sop|脚本|workflow/i) && !contains(/观察|录制|research|observe/i)) {
    const obs = extractAfterKeyword(raw, "observation") ?? extractAfterKeyword(raw, "observationPath") ?? extractAfterKeyword(raw, "obs") ?? "";
    const observationPath = obs.trim()
      ? obs.trim()
      : options.session.memory.lastObservationPath ?? options.latestResearchObservationPath ?? "";
    const goal =
      extractAfterKeyword(raw, "目标") ??
      extractAfterKeyword(raw, "goal") ??
      extractQuoted(raw) ??
      options.session.memory.lastGoal ??
      "";
    const workflowId = extractAfterKeyword(raw, "workflowId") ?? extractAfterKeyword(raw, "workflow") ?? "";
    const provider = extractAfterKeyword(raw, "provider") ?? options.session.profile.preferredProvider ?? "";
    if (!observationPath) {
      return { intent: "unknown", confidence: 0.4, message: "missing_observationPath" };
    }
    return {
      intent: "generate",
      confidence: 0.82,
      observationPath,
      goal: String(goal).slice(0, 200),
      workflowId: String(workflowId).slice(0, 80),
      provider: String(provider).slice(0, 40),
    };
  }

  if (contains(/打开|编辑|查看/i) && contains(/\.json|\.md|selectors|workflow_map|deliveries|specs|directives/i)) {
    const p =
      extractQuoted(raw) ??
      extractAfterKeyword(raw, "打开") ??
      extractAfterKeyword(raw, "编辑") ??
      extractAfterKeyword(raw, "查看") ??
      "";
    const trimmed = String(p).trim();
    if (trimmed) {
      const aliased = options.session.profile.fileAliases[trimmed] ?? trimmed;
      return { intent: "open_file", confidence: 0.78, path: aliased };
    }
  }

  if (contains(/最近|列表|runs|运行记录|产物/i) && contains(/run|运行|记录|产物|runs/i)) {
    const wf = resolveWorkflowIdFromText({
      text: raw,
      workflows: options.workflows,
      workflowAliases: options.session.profile.workflowAliases,
      defaultWorkflowId: options.session.memory.workflowId ?? null,
    });
    return { intent: "list_runs", confidence: 0.7, workflowId: wf ?? options.workflows[0] ?? "unknown" };
  }

  if (contains(/观察记录|research list|轨迹|录制记录/i)) {
    return { intent: "list_research", confidence: 0.72 };
  }

  if (contains(/跑|运行|执行|开始|run/i)) {
    const wf = resolveWorkflowIdFromText({
      text: raw,
      workflows: options.workflows,
      workflowAliases: options.session.profile.workflowAliases,
      defaultWorkflowId: options.session.memory.workflowId ?? options.workflows[0] ?? null,
    });
    const mode: RunMode | null = contains(/direct/i) ? "direct" : contains(/autopilot|自愈|修复/i) ? "autopilot" : null;
    return { intent: "run", confidence: 0.78, workflowId: wf ?? options.workflows[0] ?? "unknown", mode };
  }

  return { intent: "unknown", confidence: 0.2, message: "unrecognized" };
}

function isSubPath(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function resolveDemoFile(demoRoot: string, rawRel: string): { ok: true; abs: string; rel: string } | { ok: false; error: string } {
  const rel = String(rawRel ?? "").trim().replaceAll("\\", "/").replace(/^\/+/, "");
  if (!rel) {
    return { ok: false, error: "empty_path" };
  }
  const abs = path.resolve(demoRoot, rel);
  if (!(abs === demoRoot || isSubPath(demoRoot, abs))) {
    return { ok: false, error: "path_outside_demo_root" };
  }
  const allowed =
    rel === "selectors.json" ||
    rel.startsWith("selectors/") ||
    rel === "workflow_map.json" ||
    rel.startsWith("workflows/") ||
    rel.startsWith("directives/") ||
    rel.startsWith("specs/") ||
    rel.startsWith("deliveries/");
  if (!allowed) {
    return { ok: false, error: "path_not_allowed" };
  }
  return { ok: true, abs, rel };
}

type RunMode = "autopilot" | "direct";

type ConsoleStatus =
  | { state: "idle"; ts: string; workflowId: string; mode: RunMode; message?: string }
  | { state: "running"; ts: string; workflowId: string; mode: RunMode; pid: number; message?: string }
  | { state: "need_manual_login"; ts: string; workflowId: string; mode: RunMode; message?: string }
  | { state: "error"; ts: string; workflowId: string; mode: RunMode; message: string }
  | { state: "ok"; ts: string; workflowId: string; mode: RunMode; message?: string };

type ResearchStatus =
  | { state: "idle"; ts: string; message?: string }
  | { state: "running"; ts: string; pid: number; kind: "observe" | "generate"; message?: string }
  | { state: "error"; ts: string; kind: "observe" | "generate"; message: string }
  | { state: "ok"; ts: string; kind: "observe" | "generate"; message?: string; result?: any };

type LiveStatus =
  | { state: "idle"; ts: string; message?: string }
  | { state: "running"; ts: string; pid: number; message?: string }
  | { state: "error"; ts: string; message: string }
  | { state: "ok"; ts: string; message?: string };

type TaobaoSmokeStatus =
  | { state: "idle"; ts: string; message?: string }
  | { state: "running"; ts: string; pid: number; message?: string; task?: string }
  | { state: "need_manual_login"; ts: string; pid: number; message?: string; task?: string }
  | { state: "error"; ts: string; message: string }
  | { state: "ok"; ts: string; message?: string; outputPath?: string; task?: string };

async function main() {
  const args = parseArgs(process.argv);
  const port = clampInt(toInt(args.port, 8788), 1024, 65535);
  const headlessDefault = args.headless === "true";
  const allowInteractiveLoginDefault = args.allowInteractiveLogin !== "false";
  const maxItersDefault = clampInt(toInt(args.maxIters, 3), 1, 5);

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  await loadEnvFile(path.resolve(repoRoot, ".env"));
  const demoRoot = path.resolve(repoRoot, "demo", "browser-first-coding-team");
  const runLogPath = path.resolve(demoRoot, "run_log.txt");
  const workflowMapPath = path.resolve(demoRoot, "workflow_map.json");

  const initialWorkflowMap = await loadWorkflowMap(workflowMapPath);
  const initialWorkflows = Object.keys(initialWorkflowMap)
    .filter((w) => !String(w).startsWith("alibaba_"))
    .sort();

  let status: ConsoleStatus = { state: "idle", ts: nowIso(), workflowId: initialWorkflows[0] ?? "unknown", mode: "autopilot" };
  let lastStdout = "";
  let lastStderr = "";
  let child: ChildProcessWithoutNullStreams | null = null;
  let runOwner: { sid: string; planId: string | null } | null = null;

  let researchStatus: ResearchStatus = { state: "idle", ts: nowIso() };
  let researchStdout = "";
  let researchStderr = "";
  let researchChild: ChildProcessWithoutNullStreams | null = null;
  let researchOwner: { sid: string; planId: string | null; kind: "observe" | "generate" } | null = null;

  let liveStatus: LiveStatus = { state: "idle", ts: nowIso() };
  let liveStdout = "";
  let liveStderr = "";
  let liveChild: ChildProcessWithoutNullStreams | null = null;
  let liveEvents: any[] = [];

  let taobaoSmokeStatus: TaobaoSmokeStatus = { state: "idle", ts: nowIso() };
  let taobaoSmokeStdout = "";
  let taobaoSmokeStderr = "";
  let taobaoSmokeChild: ChildProcessWithoutNullStreams | null = null;
  let taobaoSmokeEvents: any[] = [];

  const sessions = new Map<string, ChatSession>();
  const profileDir = path.resolve(demoRoot, "artifacts", "console_profiles");

  const getSession = async (req: http.IncomingMessage): Promise<{ session: ChatSession; setCookieHeader: string | null }> => {
    const { sid, setCookieHeader } = ensureSessionId(req);
    const existing = sessions.get(sid);
    if (existing) {
      return { session: existing, setCookieHeader };
    }
    const profile = await loadProfile(profileDir, sid);
    const session: ChatSession = {
      sid,
      createdAt: nowIso(),
      history: [],
      memory: { workflowId: status.workflowId ?? null, lastObservationPath: null, lastGoal: null, lastFilePath: null, pendingPlan: null },
      profile,
    };
    sessions.set(sid, session);
    return { session, setCookieHeader };
  };

  const appendAssistant = (session: ChatSession, text: string, meta?: { intent: string; confidence: number; actions: any[]; ui: any }) => {
    const event: ChatEvent = meta ? { ts: nowIso(), role: "assistant", text, meta } : { ts: nowIso(), role: "assistant", text };
    session.history.push(event);
    if (session.history.length > 200) {
      session.history.splice(0, session.history.length - 200);
    }
  };

  const planSummary = (plan: PipelinePlan): string => {
    const steps = plan.steps
      .map((s, idx) => {
        const n = idx + 1;
        if (s.kind === "observe") {
          return `${n}) Observe（${s.timeoutMin}min）`;
        }
        if (s.kind === "generate") {
          return `${n}) Generate（goal=${s.goal ? "yes" : "no"}）`;
        }
        return `${n}) Run（mode=${s.mode}）`;
      })
      .join("\n");
    return [
      `计划ID=${plan.id}`,
      `状态=${plan.status}`,
      `目标=${plan.inputs.goal || "(未指定)"}`,
      `startUrl=${plan.inputs.startUrl}`,
      `steps:\n${steps}`,
    ].join("\n");
  };

  let continuePlan = async (_session: ChatSession) => {
    await Promise.resolve();
  };

  const startRun = async (input: {
    workflowId: string;
    mode: RunMode;
    reason: string;
    headless: boolean;
    allowInteractiveLogin: boolean;
    maxIters: number;
    ownerSid?: string;
    ownerPlanId?: string | null;
  }): Promise<boolean> => {
    if (child) {
      return false;
    }
    const workflowId = (input.workflowId || "").trim();
    const workflowMap = await loadWorkflowMap(workflowMapPath);
    const workflows = Object.keys(workflowMap).sort();
    if (!workflowId || !workflows.includes(workflowId)) {
      status = { state: "error", ts: nowIso(), workflowId: workflowId || "unknown", mode: input.mode, message: "unknown_workflow" };
      return false;
    }

    lastStdout = "";
    lastStderr = "";
    status = { state: "running", ts: nowIso(), workflowId, mode: input.mode, pid: -1, message: input.reason };

    const cmd = "npx";
    const cmdArgs =
      input.mode === "direct"
        ? ["tsx", "demo/browser-first-coding-team/automation_script.ts", "--workflow", workflowId]
        : [
            "tsx",
            "scripts/demo_autopilot.ts",
            "--workflow",
            workflowId,
            "--maxIters",
            String(input.maxIters),
            "--headless",
            input.headless ? "true" : "false",
            ...(input.allowInteractiveLogin ? [] : ["--allowInteractiveLogin", "false"]),
          ];

    child = spawn(cmd, cmdArgs, {
      cwd: repoRoot,
      env: {
        ...process.env,
        USE_PERSISTENT_PROFILE: "true",
        PLAYWRIGHT_HEADLESS: input.headless ? "true" : "false",
        ...(input.allowInteractiveLogin ? { ALLOW_INTERACTIVE_LOGIN: "true" } : {}),
      },
    });
    runOwner = input.ownerSid ? { sid: input.ownerSid, planId: input.ownerPlanId ?? null } : null;

    status = { state: "running", ts: nowIso(), workflowId, mode: input.mode, pid: child.pid ?? -1, message: input.reason };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      lastStdout = (lastStdout + String(chunk)).slice(-120_000);
    });
    child.stderr.on("data", (chunk) => {
      lastStderr = (lastStderr + String(chunk)).slice(-120_000);
    });

    child.on("close", async (code) => {
      const out = (lastStdout + "\n" + lastStderr).trim();
      if (/need_manual_login/i.test(out) || /login_required/i.test(out)) {
        status = { state: "need_manual_login", ts: nowIso(), workflowId, mode: input.mode, message: "需要在弹出的浏览器窗口完成一次登录" };
      } else if (code === 0) {
        status = { state: "ok", ts: nowIso(), workflowId, mode: input.mode, message: "workflow succeeded" };
      } else {
        const tail = await tailFile(runLogPath, 6000).catch(() => "");
        status = { state: "error", ts: nowIso(), workflowId, mode: input.mode, message: tail.trim() || out || `exit_code=${code ?? "unknown"}` };
      }
      child = null;

      if (runOwner) {
        const ownerSession = sessions.get(runOwner.sid);
        const plan = ownerSession?.memory.pendingPlan ?? null;
        if (ownerSession && plan && plan.id === runOwner.planId && plan.status === "running" && plan.activeStep === "run") {
          plan.activeStep = null;
          plan.cursor += 1;
          if (status.state === "ok") {
            plan.status = "done";
            appendAssistant(ownerSession, `计划执行完成：${plan.id}`);
          } else {
            plan.status = "error";
            plan.error = status.message ?? "run_failed";
            appendAssistant(ownerSession, `计划执行失败：${plan.id}\n${plan.error}`);
          }
        }
      }
      runOwner = null;
    });

    return true;
  };

  const startObserve = async (input: { startUrl: string; label: string; timeoutMin: number; ownerSid?: string; ownerPlanId?: string | null }): Promise<boolean> => {
    if (researchChild) {
      return false;
    }
    researchStdout = "";
    researchStderr = "";
    const cmd = "npx";
    const cmdArgs = [
      "tsx",
      "scripts/research_observe.ts",
      "--startUrl",
      input.startUrl,
      "--label",
      input.label,
      "--timeoutMin",
      String(input.timeoutMin),
    ];
    researchChild = spawn(cmd, cmdArgs, { cwd: repoRoot, env: { ...process.env } });
    researchOwner = input.ownerSid ? { sid: input.ownerSid, planId: input.ownerPlanId ?? null, kind: "observe" } : null;
    researchStatus = { state: "running", ts: nowIso(), pid: researchChild.pid ?? -1, kind: "observe", message: "observe_running" };

    researchChild.stdout.setEncoding("utf8");
    researchChild.stderr.setEncoding("utf8");
    researchChild.stdout.on("data", (chunk) => {
      researchStdout = (researchStdout + String(chunk)).slice(-160_000);
    });
    researchChild.stderr.on("data", (chunk) => {
      researchStderr = (researchStderr + String(chunk)).slice(-160_000);
    });
    researchChild.on("close", (code) => {
      const out = (researchStdout + "\n" + researchStderr).trim();
      if (code === 0) {
        const lastLine = pickLastMeaningfulLine(researchStdout);
        researchStatus = { state: "ok", ts: nowIso(), kind: "observe", message: lastLine || "observe_succeeded", result: { observationPath: lastLine || null } };
        if (researchOwner) {
          const ownerSession = sessions.get(researchOwner.sid);
          const plan = ownerSession?.memory.pendingPlan ?? null;
          if (ownerSession && plan && plan.id === researchOwner.planId && plan.status === "running" && plan.activeStep === "observe") {
            plan.outputs.observationPath = lastLine || null;
            ownerSession.memory.lastObservationPath = lastLine || null;
            plan.activeStep = null;
            plan.cursor += 1;
            appendAssistant(ownerSession, `观察完成：${lastLine || "(no_path)"}`);
            continuePlan(ownerSession).catch(() => undefined);
          }
        }
      } else {
        researchStatus = { state: "error", ts: nowIso(), kind: "observe", message: out || `exit_code=${code ?? "unknown"}` };
        if (researchOwner) {
          const ownerSession = sessions.get(researchOwner.sid);
          const plan = ownerSession?.memory.pendingPlan ?? null;
          if (ownerSession && plan && plan.id === researchOwner.planId && plan.status === "running" && plan.activeStep === "observe") {
            plan.status = "error";
            plan.error = researchStatus.message;
            appendAssistant(ownerSession, `观察失败：${plan.id}\n${plan.error}`);
          }
        }
      }
      researchChild = null;
      researchOwner = null;
    });

    return true;
  };

  const startGenerate = async (input: {
    observationPath: string;
    goal: string;
    workflowId: string;
    platform: string;
    provider: string;
    model: string;
    ownerSid?: string;
    ownerPlanId?: string | null;
  }): Promise<boolean> => {
    if (researchChild) {
      return false;
    }
    researchStdout = "";
    researchStderr = "";
    const cmd = "npx";
    const cmdArgs = [
      "tsx",
      "scripts/research_generate.ts",
      "--observation",
      input.observationPath,
      ...(input.goal.trim() ? ["--goal", input.goal.trim()] : []),
      ...(input.workflowId.trim() ? ["--workflowId", input.workflowId.trim()] : []),
      ...(input.platform.trim() ? ["--platform", input.platform.trim()] : []),
      ...(input.provider.trim() ? ["--provider", input.provider.trim()] : []),
      ...(input.model.trim() ? ["--model", input.model.trim()] : []),
    ];
    researchChild = spawn(cmd, cmdArgs, { cwd: repoRoot, env: { ...process.env } });
    researchOwner = input.ownerSid ? { sid: input.ownerSid, planId: input.ownerPlanId ?? null, kind: "generate" } : null;
    researchStatus = { state: "running", ts: nowIso(), pid: researchChild.pid ?? -1, kind: "generate", message: "generate_running" };

    researchChild.stdout.setEncoding("utf8");
    researchChild.stderr.setEncoding("utf8");
    researchChild.stdout.on("data", (chunk) => {
      researchStdout = (researchStdout + String(chunk)).slice(-240_000);
    });
    researchChild.stderr.on("data", (chunk) => {
      researchStderr = (researchStderr + String(chunk)).slice(-240_000);
    });
    researchChild.on("close", async (code) => {
      const out = (researchStdout + "\n" + researchStderr).trim();
      if (code === 0) {
        const parsed = tryParseJsonObject(researchStdout.trim());
        researchStatus = { state: "ok", ts: nowIso(), kind: "generate", message: "generate_succeeded", result: parsed || { raw: researchStdout.trim() } };
        if (researchOwner) {
          const ownerSession = sessions.get(researchOwner.sid);
          const plan = ownerSession?.memory.pendingPlan ?? null;
          const wfId = typeof (researchStatus.result as any)?.workflowId === "string" ? String((researchStatus.result as any).workflowId) : null;
          if (ownerSession && plan && plan.id === researchOwner.planId && plan.status === "running" && plan.activeStep === "generate") {
            plan.outputs.generatedWorkflowId = wfId;
            plan.activeStep = null;
            plan.cursor += 1;
            appendAssistant(ownerSession, `生成完成：workflowId=${wfId ?? "(unknown)"}`);
            continuePlan(ownerSession).catch(() => undefined);
          }
        }
      } else {
        researchStatus = { state: "error", ts: nowIso(), kind: "generate", message: out || `exit_code=${code ?? "unknown"}` };
        if (researchOwner) {
          const ownerSession = sessions.get(researchOwner.sid);
          const plan = ownerSession?.memory.pendingPlan ?? null;
          if (ownerSession && plan && plan.id === researchOwner.planId && plan.status === "running" && plan.activeStep === "generate") {
            plan.status = "error";
            plan.error = researchStatus.message;
            appendAssistant(ownerSession, `生成失败：${plan.id}\n${plan.error}`);
          }
        }
      }
      researchChild = null;
      researchOwner = null;
      await Promise.resolve();
    });

    return true;
  };

  const startLive = async (input: {
    url: string;
    goal: string;
    provider: string;
    model: string;
    maxSteps: number;
    riskMode: string;
    humanMode: string;
    humanTimeoutSec: number;
    humanConfidenceMin: number;
    headless: boolean;
    blockNonGet: boolean;
  }): Promise<boolean> => {
    if (liveChild) {
      return false;
    }
    liveStdout = "";
    liveStderr = "";
    liveEvents = [];
    const cmd = "npx";
    const cmdArgs = [
      "tsx",
      "scripts/live_agent.ts",
      "--url",
      input.url,
      "--goal",
      input.goal,
      ...(input.provider.trim() ? ["--provider", input.provider.trim()] : []),
      ...(input.model.trim() ? ["--model", input.model.trim()] : []),
      "--maxSteps",
      String(clampInt(input.maxSteps, 1, 50)),
      "--risk",
      input.riskMode,
      "--humanMode",
      input.humanMode,
      "--humanTimeoutSec",
      String(clampInt(input.humanTimeoutSec, 0, 300)),
      "--humanConfidenceMin",
      String(Math.max(0, Math.min(1, Number(input.humanConfidenceMin ?? 0.75)))),
      "--headless",
      input.headless ? "true" : "false",
      "--blockNonGet",
      input.blockNonGet ? "true" : "false",
    ];
    liveChild = spawn(cmd, cmdArgs, { cwd: repoRoot, env: { ...process.env } });
    liveStatus = { state: "running", ts: nowIso(), pid: liveChild.pid ?? -1, message: "live_running" };

    liveChild.stdout.setEncoding("utf8");
    liveChild.stderr.setEncoding("utf8");
    const pushLines = (text: string) => {
      for (const rawLine of String(text).split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const obj = tryParseJsonObject(line);
        if (obj) {
          liveEvents.push(obj);
          if (liveEvents.length > 2000) {
            liveEvents.splice(0, liveEvents.length - 2000);
          }
        }
      }
    };
    liveChild.stdout.on("data", (chunk) => {
      const s = String(chunk);
      liveStdout = (liveStdout + s).slice(-240_000);
      pushLines(s);
    });
    liveChild.stderr.on("data", (chunk) => {
      liveStderr = (liveStderr + String(chunk)).slice(-240_000);
    });
    liveChild.on("close", (code) => {
      const out = (liveStdout + "\n" + liveStderr).trim();
      if (code === 0) {
        liveStatus = { state: "ok", ts: nowIso(), message: "live_ok" };
      } else {
        liveStatus = { state: "error", ts: nowIso(), message: out || `exit_code=${code ?? "unknown"}` };
      }
      liveChild = null;
    });
    return true;
  };

  const startTaobaoSmoke = async (input: {
    task: string;
    startUrl: string;
    listUrl: string;
    ordersUrl: string;
    metricsUrl: string;
    headless: boolean;
    loginWaitSec: number;
    maxItems: number;
  }): Promise<boolean> => {
    if (taobaoSmokeChild) {
      return false;
    }
    taobaoSmokeStdout = "";
    taobaoSmokeStderr = "";
    taobaoSmokeEvents = [];

    const cmd = "npx";
    const cmdArgs = [
      "tsx",
      "scripts/taobao_products_smoke.ts",
      "--task",
      String(input.task || "products"),
      "--startUrl",
      input.startUrl,
      ...(input.listUrl.trim() ? ["--listUrl", input.listUrl.trim()] : []),
      ...(input.ordersUrl.trim() ? ["--ordersUrl", input.ordersUrl.trim()] : []),
      ...(input.metricsUrl.trim() ? ["--metricsUrl", input.metricsUrl.trim()] : []),
      "--headless",
      input.headless ? "true" : "false",
      "--loginWaitSec",
      String(Math.max(10, Math.min(3600, Number(input.loginWaitSec || 900)))),
      "--maxItems",
      String(Math.max(1, Math.min(50, Number(input.maxItems || 10)))),
    ];
    taobaoSmokeChild = spawn(cmd, cmdArgs, { cwd: repoRoot, env: { ...process.env } });
    taobaoSmokeStatus = { state: "running", ts: nowIso(), pid: taobaoSmokeChild.pid ?? -1, message: "taobao_smoke_running", task: String(input.task || "") || undefined };

    const pushLines = (text: string) => {
      for (const rawLine of String(text).split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const obj = tryParseJsonObject(line);
        if (obj) {
          taobaoSmokeEvents.push(obj);
          if (taobaoSmokeEvents.length > 1200) {
            taobaoSmokeEvents.splice(0, taobaoSmokeEvents.length - 1200);
          }
        }
      }
    };

    taobaoSmokeChild.stdout.setEncoding("utf8");
    taobaoSmokeChild.stderr.setEncoding("utf8");
    taobaoSmokeChild.stdout.on("data", (chunk) => {
      const s = String(chunk);
      taobaoSmokeStdout = (taobaoSmokeStdout + s).slice(-240_000);
      pushLines(s);
      if (/need_manual_login/i.test(s)) {
        taobaoSmokeStatus = { state: "need_manual_login", ts: nowIso(), pid: taobaoSmokeChild?.pid ?? -1, message: "需要在弹出的浏览器窗口完成一次登录", task: String(input.task || "") || undefined };
      }
    });
    taobaoSmokeChild.stderr.on("data", (chunk) => {
      taobaoSmokeStderr = (taobaoSmokeStderr + String(chunk)).slice(-240_000);
    });
    taobaoSmokeChild.on("close", (code) => {
      const out = (taobaoSmokeStdout + "\n" + taobaoSmokeStderr).trim();
      const doneEvt = [...taobaoSmokeEvents].reverse().find((e) => e && e.kind === "done");
      const doneOk = !!(doneEvt && (doneEvt as any).ok === true);
      if (doneOk && doneEvt && (doneEvt as any).output) {
        taobaoSmokeStatus = { state: "ok", ts: nowIso(), message: "taobao_smoke_ok", outputPath: String((doneEvt as any).output), task: typeof (doneEvt as any)?.task === "string" ? String((doneEvt as any).task) : String(input.task || "") || undefined };
      } else if (/need_manual_login|login_timeout|login_required/i.test(out)) {
        taobaoSmokeStatus = { state: "need_manual_login", ts: nowIso(), pid: taobaoSmokeChild?.pid ?? -1, message: "需要在弹出的浏览器窗口完成一次登录", task: String(input.task || "") || undefined };
      } else if (doneEvt && (doneEvt as any).output) {
        const msg = String((doneEvt as any).errorCategory || (doneEvt as any).error || out || `exit_code=${code ?? "unknown"}`);
        taobaoSmokeStatus = { state: "error", ts: nowIso(), message: msg };
      } else {
        taobaoSmokeStatus = { state: "error", ts: nowIso(), message: out || `exit_code=${code ?? "unknown"}` };
      }
      taobaoSmokeChild = null;
    });
    return true;
  };

  continuePlan = async (session: ChatSession) => {
    const plan = session.memory.pendingPlan;
    if (!plan || plan.status !== "running") {
      return;
    }
    if (plan.activeStep) {
      return;
    }
    if (plan.cursor >= plan.steps.length) {
      plan.status = "done";
      appendAssistant(session, `计划执行完成：${plan.id}`);
      return;
    }
    const step = plan.steps[plan.cursor];
    if (!step) {
      plan.status = "error";
      plan.error = "missing_step";
      appendAssistant(session, `计划失败：${plan.id}\n${plan.error}`);
      return;
    }

    if (step.kind === "observe") {
      plan.activeStep = "observe";
      appendAssistant(session, `开始观察（${step.timeoutMin}min）：${step.startUrl}`);
      const started = await startObserve({ ...step, ownerSid: session.sid, ownerPlanId: plan.id });
      if (!started) {
        plan.activeStep = null;
        plan.status = "error";
        plan.error = "observe_busy";
        appendAssistant(session, `计划失败：${plan.id}\n${plan.error}`);
      }
      return;
    }

    if (step.kind === "generate") {
      const observationPath = plan.outputs.observationPath || session.memory.lastObservationPath || "";
      if (!observationPath) {
        plan.status = "error";
        plan.error = "missing_observationPath";
        appendAssistant(session, `计划失败：${plan.id}\n${plan.error}`);
        return;
      }
      plan.activeStep = "generate";
      appendAssistant(session, `开始生成：goal=${step.goal || "(未指定)"}`);
      const started = await startGenerate({
        observationPath,
        goal: step.goal,
        workflowId: step.workflowIdHint,
        platform: "alibaba_seller_backend",
        provider: step.provider,
        model: step.provider === "ollama" ? session.profile.preferredModel ?? "" : "",
        ownerSid: session.sid,
        ownerPlanId: plan.id,
      });
      if (!started) {
        plan.activeStep = null;
        plan.status = "error";
        plan.error = "generate_busy";
        appendAssistant(session, `计划失败：${plan.id}\n${plan.error}`);
      }
      return;
    }

    if (step.kind === "run") {
      const workflowId = plan.outputs.generatedWorkflowId;
      if (!workflowId) {
        plan.status = "error";
        plan.error = "missing_generated_workflowId";
        appendAssistant(session, `计划失败：${plan.id}\n${plan.error}`);
        return;
      }
      plan.activeStep = "run";
      session.memory.workflowId = workflowId;
      appendAssistant(session, `开始运行生成的 workflow：${workflowId}（mode=${step.mode}）`);
      const started = await startRun({
        workflowId,
        mode: step.mode,
        reason: "plan_trigger",
        headless: step.headless,
        allowInteractiveLogin: step.allowInteractiveLogin,
        maxIters: step.maxIters,
        ownerSid: session.sid,
        ownerPlanId: plan.id,
      });
      if (!started) {
        plan.activeStep = null;
        plan.status = "error";
        plan.error = "run_busy";
        appendAssistant(session, `计划失败：${plan.id}\n${plan.error}`);
      }
      return;
    }
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);

    if (req.method === "GET" && url.pathname === "/api/meta") {
      const workflowMap = await loadWorkflowMap(workflowMapPath);
      const workflows = Object.keys(workflowMap).sort();
      return safeJson(res, 200, {
        ok: true,
        ts: nowIso(),
        repoRoot,
        demoRoot,
        workflows,
        defaults: {
          headless: headlessDefault,
          allowInteractiveLogin: allowInteractiveLoginDefault,
          maxIters: maxItersDefault,
        },
        paths: {
          workflowMapPath,
          selectorsPath: path.resolve(demoRoot, "selectors.json"),
          directivesDir: path.resolve(demoRoot, "directives"),
          specsDir: path.resolve(demoRoot, "specs"),
          workflowsDir: path.resolve(demoRoot, "workflows"),
          deliveriesDir: path.resolve(demoRoot, "deliveries"),
          artifactsDir: path.resolve(demoRoot, "artifacts"),
          researchDir: path.resolve(demoRoot, "artifacts", "research"),
        },
      });
    }

    if (req.method === "GET" && url.pathname === "/api/status") {
      const workflowId = (url.searchParams.get("workflowId") ?? status.workflowId).trim();
      const obsPath = workflowId ? await listLatestObservationPath(demoRoot, workflowId) : null;
      const outDir = workflowId ? await listLatestOutputDir(demoRoot, workflowId) : null;
      const runLogTail = await tailFile(runLogPath, 6000).catch(() => "");
      const latestResearchObsPath = await listLatestResearchObservationPath(demoRoot);
      return safeJson(res, 200, {
        ok: true,
        status,
        researchStatus,
        liveStatus,
        runLogTail,
        lastStdout,
        lastStderr,
        researchStdout,
        researchStderr,
        liveStdout,
        liveStderr,
        latestResearchObservationPath: latestResearchObsPath,
        latest: {
          workflowId,
          latestObservationPath: obsPath,
          latestOutputDir: outDir,
        },
      });
    }

    if (req.method === "GET" && url.pathname === "/api/live/status") {
      return safeJson(res, 200, {
        ok: true,
        status: liveStatus,
        events: liveEvents.slice(-400),
      });
    }

    if (req.method === "POST" && url.pathname === "/api/live/run") {
      const raw = await decodeBody(req).catch(() => "");
      let body: any = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        return safeJson(res, 400, { ok: false, error: "bad_json" });
      }
      const urlStr = String(body?.url ?? "").trim();
      const goal = String(body?.goal ?? "").trim();
      const provider = String(body?.provider ?? "").trim();
      const model = String(body?.model ?? "").trim();
      if (!urlStr || !goal) {
        return safeJson(res, 400, { ok: false, error: "missing_url_or_goal" });
      }
      const started = await startLive({
        url: urlStr,
        goal,
        provider,
        model,
        maxSteps: clampInt(toInt(String(body?.maxSteps ?? 12), 12), 1, 50),
        riskMode: String(body?.riskMode ?? "readOnly"),
        humanMode: String(body?.humanMode ?? "smart"),
        humanTimeoutSec: clampInt(toInt(String(body?.humanTimeoutSec ?? 6), 6), 0, 300),
        humanConfidenceMin: Number(body?.humanConfidenceMin ?? 0.75),
        headless: body?.headless === true,
        blockNonGet: body?.blockNonGet === true,
      });
      return safeJson(res, 200, { ok: true, started });
    }

    if (req.method === "POST" && url.pathname === "/api/live/stop") {
      if (liveChild?.pid) {
        liveChild.kill("SIGTERM");
        return safeJson(res, 200, { ok: true, stopped: true });
      }
      return safeJson(res, 200, { ok: true, stopped: false });
    }

    if (req.method === "GET" && url.pathname === "/api/taobao/smoke/status") {
      return safeJson(res, 200, { ok: true, status: taobaoSmokeStatus, events: taobaoSmokeEvents.slice(-400) });
    }

    if (req.method === "POST" && url.pathname === "/api/taobao/smoke/run") {
      const raw = await decodeBody(req).catch(() => "");
      let body: any = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        return safeJson(res, 400, { ok: false, error: "bad_json" });
      }
      const task = String(body?.task ?? "products").trim();
      const startUrl = String(body?.startUrl ?? envValue("TAOBAO_START_URL") ?? "https://myseller.taobao.com/home.htm/QnworkbenchHome/").trim();
      const listUrl = String(body?.listUrl ?? envValue("TAOBAO_PRODUCT_LIST_URL") ?? "").trim();
      const ordersUrl = String(body?.ordersUrl ?? envValue("TAOBAO_ORDER_LIST_URL") ?? "").trim();
      const metricsUrl = String(body?.metricsUrl ?? envValue("TAOBAO_METRICS_URL") ?? "").trim();
      const headless = body?.headless === true;
      const loginWaitSec = clampInt(toInt(String(body?.loginWaitSec ?? 900), 900), 10, 3600);
      const maxItems = clampInt(toInt(String(body?.maxItems ?? 10), 10), 1, 50);
      if (!startUrl) {
        return safeJson(res, 400, { ok: false, error: "missing_startUrl" });
      }
      const started = await startTaobaoSmoke({ task, startUrl, listUrl, ordersUrl, metricsUrl, headless, loginWaitSec, maxItems });
      return safeJson(res, started ? 200 : 409, started ? { ok: true } : { ok: false, error: "busy" });
    }

    if (req.method === "POST" && url.pathname === "/api/taobao/smoke/stop") {
      if (taobaoSmokeChild?.pid) {
        taobaoSmokeChild.kill("SIGTERM");
        return safeJson(res, 200, { ok: true, stopped: true });
      }
      return safeJson(res, 200, { ok: true, stopped: false });
    }

    if (req.method === "GET" && url.pathname === "/api/llm/check") {
      const raw = String(url.searchParams.get("provider") ?? "").trim().toLowerCase();
      const providerHint = raw && raw !== "auto" ? raw : "";
      const provider =
        providerHint ||
        envValue("TRAE_PROVIDER") ||
        (envValue("MINIMAX_API_KEY")
          ? "minimax"
          : envValue("OPENAI_API_KEY")
            ? "openai"
            : envValue("DEEPSEEK_API_KEY")
              ? "deepseek"
              : "minimax");

      let baseUrl = "";
      let apiKey: string | undefined;
      const extraHeaders: Record<string, string> = {};

      if (provider === "minimax") {
        baseUrl = envValue("MINIMAX_BASE_URL") ?? "https://api.minimaxi.com/v1";
        apiKey = envValue("MINIMAX_API_KEY");
        const groupId = envValue("MINIMAX_GROUP_ID") ?? "";
        if (groupId) {
          extraHeaders["X-MINIMAX-GROUP-ID"] = groupId;
          extraHeaders["X-Group-Id"] = groupId;
        }
      } else if (provider === "openai") {
        baseUrl = envValue("OPENAI_BASE_URL") ?? "https://api.openai.com/v1";
        apiKey = envValue("OPENAI_API_KEY");
      } else if (provider === "deepseek") {
        baseUrl = envValue("DEEPSEEK_BASE_URL") ?? "https://api.deepseek.com/v1";
        apiKey = envValue("DEEPSEEK_API_KEY");
      } else if (provider === "ollama") {
        baseUrl = envValue("OLLAMA_BASE_URL") ?? "http://127.0.0.1:11434";
      } else {
        return safeJson(res, 200, { ok: false, provider, error: "unsupported_provider", hint: "use provider=minimax|openai|deepseek|ollama|auto" });
      }

      if (provider !== "ollama" && !apiKey) {
        return safeJson(res, 200, { ok: false, provider, baseUrl, error: "missing_api_key" });
      }

      let checkUrl = "";
      let checkMethod = "GET";
      let checkBody: string | undefined;
      if (provider === "ollama") {
        checkUrl = `${normalizeBaseUrl(baseUrl)}/api/tags`;
        checkMethod = "GET";
      } else if (provider === "minimax") {
        checkUrl = `${normalizeBaseUrl(baseUrl)}/text/chatcompletion_v2`;
        checkMethod = "POST";
        checkBody = JSON.stringify({ model: envValue("MINIMAX_DEFAULT_MODEL") || "MiniMax-M2.5", messages: [{ role: "user", content: "hi" }], max_tokens: 5 });
      } else {
        checkUrl = `${normalizeBaseUrl(baseUrl)}/models`;
        checkMethod = "GET";
      }

      try {
        const controller = new AbortController();
        const timeoutMs = clampInt(toInt(envValue("LLM_REQUEST_TIMEOUT_MS"), 12000), 500, 30000);
        const t = setTimeout(() => controller.abort(), timeoutMs);
        const resp = await fetch(checkUrl, {
          method: checkMethod,
          body: checkBody,
          headers: {
            "Content-Type": "application/json",
            ...(provider === "ollama" ? {} : { Authorization: `Bearer ${apiKey}` }),
            ...extraHeaders,
          },
          signal: controller.signal,
        });
        clearTimeout(t);

        if (resp.ok) {
          return safeJson(res, 200, { ok: true, provider, baseUrl, status: "connected" });
        }
        const text = await resp.text().catch(() => "");
        return safeJson(res, 200, { ok: false, provider, baseUrl, error: `status_${resp.status}`, details: text });
      } catch (e: any) {
        const cause = e?.cause ?? null;
        const code = cause && typeof cause === "object" ? (cause as any).code ?? (cause as any).errno ?? "" : "";
        const detail = cause && typeof cause === "object" ? (cause as any).message ?? "" : "";
        return safeJson(res, 200, { ok: false, provider, baseUrl, error: e?.message || "network_error", code: String(code || ""), details: String(detail || "") });
      }
    }

    if (req.method === "GET" && url.pathname === "/api/ollama/models") {
      const baseUrl = envValue("OLLAMA_BASE_URL") ?? "http://127.0.0.1:11434";
      try {
        const tagsUrl = `${normalizeBaseUrl(baseUrl)}/api/tags`;
        const controller = new AbortController();
        const timeoutMs = clampInt(toInt(envValue("LLM_REQUEST_TIMEOUT_MS"), 12000), 500, 30000);
        const t = setTimeout(() => controller.abort(), timeoutMs);
        const resp = await fetch(tagsUrl, { method: "GET", signal: controller.signal });
        clearTimeout(t);
        const text = await resp.text().catch(() => "");
        if (!resp.ok) {
          return safeJson(res, 200, { ok: false, baseUrl, error: `status_${resp.status}`, details: text });
        }
        let payload: any = {};
        try {
          payload = text ? JSON.parse(text) : {};
        } catch {
          return safeJson(res, 200, { ok: false, baseUrl, error: "bad_json", details: text.slice(0, 300) });
        }
        const rawModels = Array.isArray(payload?.models) ? payload.models : [];
        const models = rawModels
          .map((m: any) => ({
            name: String(m?.name ?? "").trim(),
            size: typeof m?.size === "number" ? m.size : null,
            modified_at: typeof m?.modified_at === "string" ? m.modified_at : null,
            details: m?.details ?? null,
          }))
          .filter((m: any) => !!m.name);
        return safeJson(res, 200, { ok: true, baseUrl, models });
      } catch (e: any) {
        const cause = e?.cause ?? null;
        const code = cause && typeof cause === "object" ? (cause as any).code ?? (cause as any).errno ?? "" : "";
        const detail = cause && typeof cause === "object" ? (cause as any).message ?? "" : "";
        return safeJson(res, 200, { ok: false, baseUrl, error: e?.message || "network_error", code: String(code || ""), details: String(detail || "") });
      }
    }

    if (req.method === "GET" && url.pathname === "/api/chat/history") {
      const { session, setCookieHeader } = await getSession(req);
      const headers: Record<string, string> = {};
      if (setCookieHeader) {
        headers["Set-Cookie"] = setCookieHeader;
      }
      return safeJsonWithHeaders(
        res,
        200,
        {
          ok: true,
          sid: session.sid,
          createdAt: session.createdAt,
          memory: session.memory,
          history: session.history.slice(-120),
          profile: session.profile,
        },
        headers,
      );
    }

    if (req.method === "POST" && url.pathname === "/api/chat") {
      const { session, setCookieHeader } = await getSession(req);
      const rawBody = await decodeBody(req).catch(() => "");
      let body: any = {};
      try {
        body = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        const headers: Record<string, string> = {};
        if (setCookieHeader) {
          headers["Set-Cookie"] = setCookieHeader;
        }
        return safeJsonWithHeaders(res, 400, { ok: false, error: "bad_json" }, headers);
      }

      const text = String(body?.text ?? "").trim();
      if (!text) {
        const headers: Record<string, string> = {};
        if (setCookieHeader) {
          headers["Set-Cookie"] = setCookieHeader;
        }
        return safeJsonWithHeaders(res, 400, { ok: false, error: "missing_text" }, headers);
      }

      const ui = body?.ui ?? {};
      const uiWorkflowId = typeof ui?.workflowId === "string" ? ui.workflowId.trim() : "";
      const uiMode = String(ui?.mode ?? "").trim() as RunMode;
      const uiHeadless = ui?.headless === true;
      const uiAllowLogin = ui?.allowInteractiveLogin !== false;
      const uiMaxIters = clampInt(toInt(String(ui?.maxIters ?? maxItersDefault), maxItersDefault), 1, 5);
      const uiProvider = String(ui?.provider ?? "").trim().toLowerCase();
      const uiModel = String(ui?.model ?? "").trim();
      const prevProvider = session.profile.preferredProvider ?? "";
      const prevModel = session.profile.preferredModel ?? "";
      if (uiProvider) {
        session.profile.preferredProvider = uiProvider;
      }
      if (uiModel) {
        session.profile.preferredModel = uiModel;
      }
      if ((uiProvider && uiProvider !== prevProvider) || (uiModel && uiModel !== prevModel)) {
        await saveProfile(profileDir, session.sid, session.profile).catch(() => undefined);
      }

      const workflowMap = await loadWorkflowMap(workflowMapPath);
      const workflows = Object.keys(workflowMap).sort();
      const latestResearchObsPath = await listLatestResearchObservationPath(demoRoot);

      let cmd = await parseCommand({ text, workflows, session, latestResearchObservationPath: latestResearchObsPath });
      const enableLlm = envValue("BFCT_CHAT_LLM") === "true";
      if (enableLlm && cmd.intent === "unknown") {
        const providerHint = String(ui?.provider ?? "").trim() || session.profile.preferredProvider || envValue("TRAE_PROVIDER") || "minimax";
        const modelHint = String(ui?.model ?? "").trim();
        const llmCmd = await nluWithLlm({
          provider: providerHint,
          model: modelHint,
          text,
          workflows,
          session,
          latestResearchObservationPath: latestResearchObsPath,
          timeoutMs: 900,
        });
        if (llmCmd) {
          cmd = llmCmd;
        }
      }
      const actions: any[] = [];
      const uiPatch: any = {};
      const data: any = {};

      session.history.push({ ts: nowIso(), role: "user", text });
      if (session.history.length > 200) {
        session.history.splice(0, session.history.length - 200);
      }

      let reply = "";
      if (cmd.intent === "learn_workflow_alias") {
        session.profile.workflowAliases[cmd.alias.toLowerCase()] = cmd.workflowId;
        await saveProfile(profileDir, session.sid, session.profile).catch(() => undefined);
        reply = `已记住：${cmd.alias} → ${cmd.workflowId}`;
        actions.push({ type: "learn_alias", alias: cmd.alias, workflowId: cmd.workflowId });
      } else if (cmd.intent === "learn_provider") {
        session.profile.preferredProvider = cmd.provider;
        await saveProfile(profileDir, session.sid, session.profile).catch(() => undefined);
        reply = `已设置默认 provider：${cmd.provider}`;
        actions.push({ type: "learn_provider", provider: cmd.provider });
      } else if (cmd.intent === "status") {
        const wf = session.memory.workflowId ?? status.workflowId;
        reply = `当前：workflow=${wf}，运行状态=${status.state}，research=${researchStatus.state}`;
        actions.push({ type: "status" });
      } else if (cmd.intent === "stop") {
        if (child?.pid) {
          child.kill("SIGTERM");
          actions.push({ type: "stop_workflow", pid: child.pid });
        }
        if (researchChild?.pid) {
          researchChild.kill("SIGTERM");
          actions.push({ type: "stop_research", pid: researchChild.pid });
        }
        reply = actions.length ? "已尝试停止当前运行中的任务。" : "当前没有运行中的任务。";
      } else if (cmd.intent === "plan_pipeline") {
        const planId = crypto.randomUUID().replaceAll("-", "");
        const provider = cmd.provider || session.profile.preferredProvider || "";
        const mode: RunMode = uiMode === "direct" ? "direct" : "autopilot";
        const plan: PipelinePlan = {
          id: planId,
          createdAt: nowIso(),
          status: "await_confirm",
          cursor: 0,
          activeStep: null,
          steps: [
            { kind: "observe", startUrl: cmd.startUrl, label: cmd.label, timeoutMin: cmd.timeoutMin },
            { kind: "generate", goal: cmd.goal, provider, workflowIdHint: cmd.workflowIdHint || "generated_from_research_v1" },
            { kind: "run", mode, headless: uiHeadless, allowInteractiveLogin: uiAllowLogin, maxIters: uiMaxIters },
          ],
          inputs: { goal: cmd.goal, startUrl: cmd.startUrl, label: cmd.label, timeoutMin: cmd.timeoutMin, provider },
          outputs: { observationPath: null, generatedWorkflowId: null },
          error: null,
        };
        session.memory.pendingPlan = plan;
        actions.push({ type: "plan_pipeline", planId, steps: plan.steps.map((x) => x.kind) });
        reply = planSummary(plan) + "\n\n回复：确认 执行 / 取消";
      } else if (cmd.intent === "confirm_plan") {
        const plan = session.memory.pendingPlan;
        if (!plan) {
          reply = "当前没有待执行计划。";
        } else if (plan.status !== "await_confirm") {
          reply = `计划当前状态为 ${plan.status}，无法确认执行。`;
        } else {
          plan.status = "running";
          plan.cursor = 0;
          plan.activeStep = null;
          plan.error = null;
          plan.outputs.observationPath = null;
          plan.outputs.generatedWorkflowId = null;
          actions.push({ type: "plan_confirm", planId: plan.id });
          reply = `已确认，开始执行计划：${plan.id}`;
          continuePlan(session).catch(() => undefined);
        }
      } else if (cmd.intent === "cancel_plan") {
        const plan = session.memory.pendingPlan;
        if (!plan) {
          reply = "当前没有可取消的计划。";
        } else {
          plan.status = "cancelled";
          plan.activeStep = null;
          actions.push({ type: "plan_cancel", planId: plan.id });
          reply = `已取消计划：${plan.id}`;
        }
      } else if (cmd.intent === "run") {
        const workflowId = cmd.workflowId;
        session.memory.workflowId = workflowId;
        uiPatch.setWorkflowId = workflowId;
        const mode: RunMode = cmd.mode ?? (uiMode === "direct" ? "direct" : "autopilot");
        actions.push({ type: "run", workflowId, mode, headless: uiHeadless, allowInteractiveLogin: uiAllowLogin, maxIters: uiMaxIters });
        const started = await startRun({
          workflowId,
          mode,
          reason: "chat_trigger",
          headless: uiHeadless,
          allowInteractiveLogin: uiAllowLogin,
          maxIters: uiMaxIters,
        });
        reply = started ? `已开始运行：${workflowId}（mode=${mode}）` : `当前有任务在运行，稍后再试：${workflowId}`;
      } else if (cmd.intent === "observe") {
        actions.push({ type: "observe", startUrl: cmd.startUrl, label: cmd.label, timeoutMin: cmd.timeoutMin });
        const started = await startObserve({ startUrl: cmd.startUrl, label: cmd.label, timeoutMin: cmd.timeoutMin });
        reply = started ? `已开始录制探索轨迹：startUrl=${cmd.startUrl}，timeoutMin=${cmd.timeoutMin}` : "当前有 research 在运行，稍后再试。";
      } else if (cmd.intent === "generate") {
        session.memory.lastObservationPath = cmd.observationPath;
        session.memory.lastGoal = cmd.goal || session.memory.lastGoal;
        actions.push({
          type: "generate",
          observationPath: cmd.observationPath,
          goal: cmd.goal,
          workflowId: cmd.workflowId || null,
          provider: cmd.provider || null,
        });
        const started = await startGenerate({
          observationPath: cmd.observationPath,
          goal: cmd.goal,
          workflowId: cmd.workflowId,
          platform: "taobao_seller_backend",
          provider: cmd.provider,
          model: cmd.provider === "ollama" ? session.profile.preferredModel ?? "" : "",
        });
        reply = started ? `已开始生成交付物（workflow+selectors+SOP+risk）。` : "当前有 research 在运行，稍后再试。";
      } else if (cmd.intent === "open_file") {
        const resolved = resolveDemoFile(demoRoot, cmd.path);
        if (!resolved.ok) {
          reply = `文件路径不允许或不存在：${cmd.path}`;
        } else {
          session.memory.lastFilePath = resolved.rel;
          uiPatch.setFilePath = resolved.rel;
          actions.push({ type: "open_file", path: resolved.rel });
          reply = `已切换到文件：${resolved.rel}`;
        }
      } else if (cmd.intent === "list_runs") {
        const workflowId = cmd.workflowId || (session.memory.workflowId ?? status.workflowId);
        data.runs = await listRecentRuns(demoRoot, workflowId, 20);
        actions.push({ type: "list_runs", workflowId, count: data.runs.length });
        reply = `已列出最近 runs：${workflowId}（${data.runs.length} 条）`;
      } else if (cmd.intent === "list_research") {
        data.research = await listRecentResearchObservations(demoRoot, 20);
        actions.push({ type: "list_research", count: data.research.length });
        reply = `已列出最近 research observations（${data.research.length} 条）`;
      } else {
        const wf = uiWorkflowId || session.memory.workflowId || status.workflowId;
        session.memory.workflowId = wf;
        uiPatch.setWorkflowId = wf;
        reply =
          "没完全听懂，但我可以：开始 Live 临时代理测试、开始观察录制、基于 observation 生成 SOP/脚本、打开/编辑文件、查看状态。比如：\n" +
          "1) Live：进入商品管理提取标题与库存\n" +
          "2) 开始探索观察 10分钟\n" +
          "3) 用最新观察生成脚本 目标“进入商品列表提取标题（只读）”\n" +
          "4) 打开 selectors.json";
      }

      if (uiPatch.setWorkflowId && workflows.includes(uiPatch.setWorkflowId)) {
        session.memory.workflowId = uiPatch.setWorkflowId;
      }

      const assistantEvent: ChatEvent = {
        ts: nowIso(),
        role: "assistant",
        text: reply,
        meta: { intent: cmd.intent, confidence: cmd.confidence, actions, ui: uiPatch },
      };
      session.history.push(assistantEvent);
      if (session.history.length > 200) {
        session.history.splice(0, session.history.length - 200);
      }

      const headers: Record<string, string> = {};
      if (setCookieHeader) {
        headers["Set-Cookie"] = setCookieHeader;
      }
      return safeJsonWithHeaders(
        res,
        200,
        {
          ok: true,
          reply,
          meta: { intent: cmd.intent, confidence: cmd.confidence, actions, ui: uiPatch },
          data,
          memory: session.memory,
          profile: session.profile,
        },
        headers,
      );
    }

    if (req.method === "POST" && url.pathname === "/api/reset") {
      const raw = await decodeBody(req).catch(() => "");
      let body: any = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        return safeJson(res, 400, { ok: false, error: "bad_json" });
      }
      const scope = String(body?.scope ?? "soft").trim();
      const hard = scope === "hard";

      if (child?.pid) {
        child.kill("SIGTERM");
      }
      if (researchChild?.pid) {
        researchChild.kill("SIGTERM");
      }
      if (liveChild?.pid) {
        liveChild.kill("SIGTERM");
      }

      const removed: string[] = [];
      const artifactsDir = path.resolve(demoRoot, "artifacts");
      const toRemove = [
        path.resolve(artifactsDir, "outputs"),
        path.resolve(artifactsDir, "screenshots"),
        path.resolve(artifactsDir, "traces"),
        path.resolve(artifactsDir, "observations"),
        path.resolve(artifactsDir, "research"),
        path.resolve(artifactsDir, "console_profiles"),
      ];
      for (const p of toRemove) {
        const ok = await rmrf(p);
        if (ok) {
          removed.push(p);
        }
      }

      const runLog = path.resolve(demoRoot, "run_log.txt");
      await fs.writeFile(runLog, "", "utf8").catch(() => undefined);
      removed.push(runLog);

      const generatedDirs = [
        path.resolve(demoRoot, "workflows", "generated"),
        path.resolve(demoRoot, "selectors", "generated"),
        path.resolve(demoRoot, "deliveries"),
      ];
      for (const p of generatedDirs) {
        const ok = await rmrf(p);
        if (ok) {
          removed.push(p);
        }
      }

      const pruned = await pruneGeneratedWorkflows(demoRoot).catch(() => ({ removedWorkflowIds: [], changed: false }));

      if (hard) {
        const storageRoot = path.resolve(demoRoot, "storageState");
        const ok1 = await rmrf(path.resolve(storageRoot, ".profile"));
        const ok2 = await rmrf(path.resolve(storageRoot, "auth.json"));
        if (ok1) {
          removed.push(path.resolve(storageRoot, ".profile"));
        }
        if (ok2) {
          removed.push(path.resolve(storageRoot, "auth.json"));
        }
      }

      sessions.clear();
      status = { state: "idle", ts: nowIso(), workflowId: initialWorkflows[0] ?? "unknown", mode: "autopilot" };
      lastStdout = "";
      lastStderr = "";
      researchStatus = { state: "idle", ts: nowIso() };
      researchStdout = "";
      researchStderr = "";
      runOwner = null;
      researchOwner = null;
      liveStatus = { state: "idle", ts: nowIso() };
      liveStdout = "";
      liveStderr = "";
      liveEvents = [];

      return safeJson(res, 200, { ok: true, scope: hard ? "hard" : "soft", removed, pruned });
    }

    if (req.method === "POST" && url.pathname === "/api/run") {
      const raw = await decodeBody(req).catch(() => "");
      let body: any = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        return safeJson(res, 400, { ok: false, error: "bad_json" });
      }
      const workflowId = String(body?.workflowId ?? "").trim();
      const mode = (String(body?.mode ?? "autopilot").trim() as RunMode) || "autopilot";
      const headless = body?.headless === true;
      const allowInteractiveLogin = body?.allowInteractiveLogin !== false;
      const maxIters = clampInt(toInt(String(body?.maxIters ?? maxItersDefault), maxItersDefault), 1, 5);
      const started = await startRun({
        workflowId,
        mode: mode === "direct" ? "direct" : "autopilot",
        reason: "manual_trigger",
        headless,
        allowInteractiveLogin,
        maxIters,
      });
      return safeJson(res, started ? 200 : 409, started ? { ok: true } : { ok: false, error: "busy" });
    }

    if (req.method === "POST" && url.pathname === "/api/stop") {
      if (child?.pid) {
        child.kill("SIGTERM");
      }
      return safeJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/api/research/stop") {
      if (researchChild?.pid) {
        researchChild.kill("SIGTERM");
      }
      return safeJson(res, 200, { ok: true });
    }

    if (req.method === "GET" && url.pathname === "/api/research/list") {
      const limit = clampInt(toInt(url.searchParams.get("limit") ?? "", 20), 1, 60);
      const items = await listRecentResearchObservations(demoRoot, limit);
      return safeJson(res, 200, { ok: true, items });
    }

    if (req.method === "POST" && url.pathname === "/api/research/observe") {
      const raw = await decodeBody(req).catch(() => "");
      let body: any = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        return safeJson(res, 400, { ok: false, error: "bad_json" });
      }
      const startUrl = String(body?.startUrl ?? "https://i.alibaba.com/index.htm").trim() || "https://i.alibaba.com/index.htm";
      const label = String(body?.label ?? "alibaba_seller_backend").trim() || "alibaba_seller_backend";
      const timeoutMin = clampInt(toInt(String(body?.timeoutMin ?? 20), 20), 1, 240);
      const started = await startObserve({ startUrl, label, timeoutMin });
      return safeJson(res, started ? 200 : 409, started ? { ok: true } : { ok: false, error: "busy" });
    }

    if (req.method === "POST" && url.pathname === "/api/research/generate") {
      const raw = await decodeBody(req).catch(() => "");
      let body: any = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        return safeJson(res, 400, { ok: false, error: "bad_json" });
      }
      const observationPath = String(body?.observationPath ?? "").trim();
      if (!observationPath) {
        return safeJson(res, 400, { ok: false, error: "missing_observationPath" });
      }
      const goal = String(body?.goal ?? "").trim();
      const workflowId = String(body?.workflowId ?? "").trim();
      const platform = String(body?.platform ?? "alibaba_seller_backend").trim() || "alibaba_seller_backend";
      const provider = String(body?.provider ?? "").trim();
      const model = String(body?.model ?? "").trim();
      const started = await startGenerate({ observationPath, goal, workflowId, platform, provider, model });
      return safeJson(res, started ? 200 : 409, started ? { ok: true } : { ok: false, error: "busy" });
    }

    if (req.method === "GET" && url.pathname === "/api/runs") {
      const workflowMap = await loadWorkflowMap(workflowMapPath);
      const workflows = Object.keys(workflowMap).sort();
      const workflowId = (url.searchParams.get("workflowId") ?? "").trim();
      if (!workflowId || !workflows.includes(workflowId)) {
        return safeJson(res, 400, { ok: false, error: "bad_workflowId" });
      }
      const limit = clampInt(toInt(url.searchParams.get("limit") ?? "", 20), 1, 60);
      const runs = await listRecentRuns(demoRoot, workflowId, limit);
      return safeJson(res, 200, { ok: true, workflowId, runs });
    }

    if (req.method === "GET" && url.pathname === "/api/file") {
      const rel = url.searchParams.get("path") ?? "";
      const resolved = resolveDemoFile(demoRoot, rel);
      if (!resolved.ok) {
        return safeJson(res, 400, { ok: false, error: resolved.error });
      }
      const content = await fs.readFile(resolved.abs, "utf8").catch(() => null);
      if (content == null) {
        return safeJson(res, 404, { ok: false, error: "not_found" });
      }
      return safeJson(res, 200, { ok: true, path: resolved.rel, absPath: resolved.abs, content });
    }

    if (req.method === "POST" && url.pathname === "/api/file") {
      const raw = await decodeBody(req).catch(() => "");
      let body: any = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        return safeJson(res, 400, { ok: false, error: "bad_json" });
      }
      const rel = String(body?.path ?? "");
      const content = String(body?.content ?? "");
      const resolved = resolveDemoFile(demoRoot, rel);
      if (!resolved.ok) {
        return safeJson(res, 400, { ok: false, error: resolved.error });
      }
      const ext = path.extname(resolved.abs).toLowerCase();
      if (ext === ".json") {
        try {
          JSON.parse(content);
        } catch {
          return safeJson(res, 400, { ok: false, error: "json_parse_failed" });
        }
      }
      await fs.writeFile(resolved.abs, content, "utf8");
      return safeJson(res, 200, { ok: true, path: resolved.rel, absPath: resolved.abs });
    }

    if (req.method === "GET" && url.pathname.startsWith("/artifacts/")) {
      const artifactsRoot = path.resolve(demoRoot, "artifacts");
      const rel = url.pathname.slice("/artifacts/".length).replaceAll("\\", "/");
      const abs = path.resolve(artifactsRoot, rel);
      if (!(abs === artifactsRoot || isSubPath(artifactsRoot, abs))) {
        return safeJson(res, 400, { ok: false, error: "path_outside_artifacts" });
      }
      const data = await fs.readFile(abs).catch(() => null);
      if (!data) {
        return safeJson(res, 404, { ok: false, error: "not_found" });
      }
      return safeBytes(res, 200, data, extContentType(abs));
    }

    if (req.method === "GET" && url.pathname === "/") {
      const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>中控台</title>
  <style>
    :root{--bg:#0b1020;--panel:#0f172a;--text:#e5e7eb;--muted:#94a3b8;--line:#243046;--accent:#60a5fa;--btn:#111827;}
    body{margin:0;font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial;color:var(--text);background:var(--bg);}
    .wrap{display:grid;grid-template-columns:320px 1fr;min-height:100vh;}
    .side{border-right:1px solid var(--line);padding:14px;background:linear-gradient(180deg, #0b1020 0%, #0b1020 70%, #081022 100%); overflow:auto;}
    .main{padding:16px;}
    .mainGrid{display:grid;grid-template-columns:1fr 520px;gap:12px;align-items:start;}
    .stack{display:flex;flex-direction:column;gap:12px;}
    h1,h2{margin:0 0 10px 0;}
    h2{margin-top:18px;font-size:16px;color:#cbd5e1;}
    .muted{color:var(--muted);font-size:12px;}
    .card{border:1px solid var(--line);background:rgba(15,23,42,.65);border-radius:12px;padding:12px;}
    .row{display:flex;gap:10px;flex-wrap:wrap;align-items:center;}
    .col{display:flex;flex-direction:column;gap:8px;}
    select,input,textarea{background:rgba(2,6,23,.75);border:1px solid var(--line);color:var(--text);border-radius:10px;padding:8px 10px;outline:none;}
    textarea{min-height:260px;width:100%;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:12px;line-height:1.4;}
    button{background:var(--btn);border:1px solid var(--line);color:var(--text);border-radius:10px;padding:8px 12px;cursor:pointer;}
    button.primary{border-color:rgba(96,165,250,.8);background:rgba(96,165,250,.12);}
    button.danger{border-color:rgba(248,113,113,.8);background:rgba(248,113,113,.10);}
    .pill{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--line);border-radius:999px;padding:4px 10px;color:var(--muted);font-size:12px;}
    a{color:var(--accent);text-decoration:none;}
    pre{margin:0;background:rgba(2,6,23,.75);border:1px solid var(--line);border-radius:12px;padding:10px;white-space:pre-wrap;overflow:auto;max-height:320px;}
    .list{display:flex;flex-direction:column;gap:8px;margin-top:10px;}
    .item{display:flex;gap:10px;align-items:center;justify-content:space-between;border:1px solid var(--line);border-radius:12px;padding:10px;background:rgba(2,6,23,.55);}
    .item .left{display:flex;flex-direction:column;gap:4px;min-width:0;}
    .item .right{display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end;}
    .mono{font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;}
    .ok{color:#34d399;}
    .err{color:#fb7185;}
    .run{color:#fbbf24;}
    .guide{border:1px solid var(--line);background:rgba(15,23,42,.45);border-radius:12px;padding:10px;margin-top:10px;}
    .gstep{display:flex;gap:10px;align-items:flex-start;justify-content:space-between;border:1px solid rgba(36,48,70,.8);border-radius:12px;padding:10px;background:rgba(2,6,23,.35);}
    .gstep.ok{border-color:rgba(52,211,153,.35);background:rgba(52,211,153,.06);}
    .gstep.run{border-color:rgba(251,191,36,.35);background:rgba(251,191,36,.06);}
    .gstep.err{border-color:rgba(251,113,133,.35);background:rgba(251,113,133,.06);}
    .gleft{display:flex;flex-direction:column;gap:4px;min-width:0;}
    .gtitle{font-size:12px;color:#e5e7eb;}
    .gdesc{font-size:12px;color:var(--muted);line-height:1.35;}
    .gright{display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end;}
    .timeline{display:flex;flex-direction:column;gap:8px;margin-top:10px;max-height:360px;overflow:auto;}
    .evt{border:1px solid rgba(36,48,70,.8);border-radius:12px;padding:10px;background:rgba(2,6,23,.35);display:flex;gap:10px;justify-content:space-between;align-items:flex-start;}
    .evt .left{display:flex;flex-direction:column;gap:4px;min-width:0;}
    .evt .right{display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end;}
    .evt .tag{font-size:12px;color:var(--muted);}
    .evt .msg{font-size:12px;color:#e5e7eb;line-height:1.35;white-space:pre-wrap;}
    .kv{display:grid;grid-template-columns:120px 1fr;gap:8px;align-items:start;font-size:12px;color:var(--muted);}
    .kv .v{color:#e5e7eb;white-space:pre-wrap;}
    details{border:1px solid var(--line);background:rgba(15,23,42,.45);border-radius:12px;padding:10px;}
    summary{cursor:pointer;user-select:none;color:#cbd5e1;font-size:12px;}
    summary::-webkit-details-marker{display:none;}
    .simple #advancedLeft{display:none;}
    .simple .advancedOnly{display:none !important;}
    #advancedLeft{margin-top:10px;}
    #advancedLeft[open]{position:fixed;inset:0;z-index:80;display:flex;align-items:center;justify-content:center;padding:18px;background:rgba(2,6,23,.72);border:none;border-radius:0;}
    #advancedLeft[open] > summary{display:none;}
    .advancedBody{background:rgba(15,23,42,.92);border:1px solid rgba(36,48,70,.9);border-radius:16px;padding:14px;width:min(860px,94vw);max-height:88vh;overflow:auto;}
    .advHeader{display:none;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px;}
    #advancedLeft[open] .advHeader{display:flex;}
    @media (max-width: 1100px){
      .wrap{grid-template-columns:1fr;}
      .side{border-right:none;border-bottom:1px solid var(--line);}
      .mainGrid{grid-template-columns:1fr;}
    }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="side">
      <h1>中控台</h1>
      <div class="muted" id="meta"></div>

      <div class="row" style="margin-top:10px; justify-content:space-between;">
        <div class="row">
          <button id="modeSimple" onclick="setUIMode('simple')">简洁模式</button>
          <button id="modeAdvanced" onclick="setUIMode('advanced')">高级模式</button>
        </div>
        <button onclick="toggleDetails()">切换详情</button>
      </div>

      <h2>引导</h2>
      <div class="guide">
        <div class="row">
          <select id="scenario" style="flex:1">
            <option value="taobao_titles">淘宝：商品标题最小测试</option>
          </select>
          <button onclick="applyScenario()">应用</button>
        </div>
        <div class="muted" style="margin-top:8px;">按步骤跑一遍即可验证：保存登录态 → 找到页面 → 生成脚本 → 跑通产物落盘。</div>
        <div class="col" style="margin-top:10px;">
          <div class="gstep" id="gs1">
            <div class="gleft">
              <div class="gtitle">1）清理（可选）</div>
              <div class="gdesc">删除历史产物/生成文件，避免干扰测试。</div>
            </div>
            <div class="gright">
              <button class="danger" onclick="resetData('soft')">清理产物</button>
            </div>
          </div>
          <div class="gstep advancedOnly" id="gs2">
            <div class="gleft">
              <div class="gtitle">2）探索式观察</div>
              <div class="gdesc">在浏览器里登录后台，进入目标页面，点“保存并退出”。</div>
            </div>
            <div class="gright">
              <button class="primary" onclick="observeNow()">开始观察</button>
            </div>
          </div>
          <div class="gstep advancedOnly" id="gs3">
            <div class="gleft">
              <div class="gtitle">3）生成 SOP/脚本</div>
              <div class="gdesc">基于 observation 生成 workflow + selectors + SOP + risk。</div>
            </div>
            <div class="gright">
              <button class="primary" onclick="generateNow()">生成</button>
            </div>
          </div>
          <div class="gstep" id="gs4">
            <div class="gleft">
              <div class="gtitle">4）Live 临时代理验证</div>
              <div class="gdesc">不固化流程：LLM 逐步指挥浏览器；时间线里可观测决策、页面摘要与报错。</div>
            </div>
            <div class="gright">
              <button class="primary" onclick="document.getElementById('detailsPanel').open = true; liveRun();">开始 Live</button>
            </div>
          </div>
          <div class="gstep" id="gs5">
            <div class="gleft">
              <div class="gtitle">5）淘宝只读核心流程（商品 / 订单 / 数据中心）</div>
              <div class="gdesc">无需 LLM：打开后台 → 导航到目标页面 → 提取统一 schema 并落盘。</div>
              <div class="gdesc"><span class="muted" id="taobaoSmokeStatus">idle</span></div>
            </div>
            <div class="gright">
              <button class="primary" onclick="document.getElementById('detailsPanel').open = true; taobaoSmokeRun('auth');">登录一次</button>
              <button class="primary" onclick="document.getElementById('detailsPanel').open = true; taobaoSmokeRun('products');">商品</button>
              <button class="primary" onclick="document.getElementById('detailsPanel').open = true; taobaoSmokeRun('orders');">订单</button>
              <button class="primary" onclick="document.getElementById('detailsPanel').open = true; taobaoSmokeRun('metrics');">数据中心</button>
              <button onclick="taobaoSmokeStop()">Stop</button>
            </div>
          </div>
          <div class="row advancedOnly" style="justify-content:space-between">
            <button onclick="quick(document.getElementById('guideCommand').value)">生成闭环计划</button>
            <button onclick="document.getElementById('guideCommand').select()">复制命令</button>
          </div>
          <input id="guideCommand" class="mono advancedOnly" value="做一个闭环：开始探索观察10分钟，然后生成脚本目标“进入商品列表提取标题”，最后跑起来">
        </div>
      </div>

      <details id="advancedLeft">
        <summary>高级设置（Workflow / Research / 文件 / 清理）</summary>
        <div class="advancedBody col">
          <div class="advHeader">
            <div class="muted">高级设置</div>
            <button onclick="closeAdvanced()">关闭</button>
          </div>
          <div class="row">
            <button class="danger" onclick="resetData('soft')">清理产物</button>
            <button class="danger" onclick="resetData('hard')">硬清理</button>
          </div>
          <div class="muted">清理产物：artifacts / generated / deliveries / 会话；硬清理额外删除登录态。</div>

          <h2>Workflow</h2>
          <div class="col">
            <select id="wf"></select>
            <div class="row">
              <button onclick="refreshMeta()">刷新列表</button>
            </div>
            <div class="row">
              <select id="mode">
                <option value="autopilot">autopilot</option>
                <option value="direct">direct</option>
              </select>
              <label class="pill"><input id="headless" type="checkbox">headless</label>
            </div>
            <div class="row">
              <label class="pill"><input id="allowLogin" type="checkbox" checked>允许交互登录</label>
              <input id="maxIters" type="number" min="1" max="5" value="3" style="width:88px">
            </div>
            <div class="row">
              <button class="primary" onclick="runNow()">Run</button>
              <button class="danger" onclick="stopNow()">Stop</button>
            </div>
            <div class="pill" id="state">loading</div>
          </div>

          <h2>Research</h2>
          <div class="col">
            <input id="obsStartUrl" placeholder="startUrl" value="https://i.alibaba.com/index.htm">
            <div class="row">
              <input id="obsLabel" placeholder="label" value="alibaba_seller_backend" style="flex:1">
              <input id="obsTimeout" type="number" min="1" max="240" value="20" style="width:88px">
            </div>
            <div class="row">
              <button class="primary" onclick="observeNow()">Observe</button>
              <button class="danger" onclick="stopResearch()">Stop</button>
            </div>
            <div class="pill" id="rstate">loading</div>
            <div class="muted">latest observation：<span class="mono" id="latestObs"></span></div>
            <input id="genObsPath" placeholder="observationPath（绝对路径）">
            <input id="genGoal" placeholder="goal（要生成的固定流程目标）">
            <div class="row">
              <input id="genWorkflowId" placeholder="workflowId（可选）" style="flex:1">
              <input id="genProvider" placeholder="provider（可选，如 minimax/openai）" style="width:160px">
            </div>
            <div class="row">
              <button class="primary" onclick="generateNow()">Generate</button>
            </div>
          </div>

          <h2>配置文件</h2>
          <div class="col">
            <select id="fileSel"></select>
            <input id="filePathInput" placeholder="path（可手填，如 selectors/generated/xxx.selectors.json）">
            <div class="row">
              <button onclick="loadFile()">加载</button>
              <button class="primary" onclick="saveFile()">保存</button>
            </div>
            <div class="muted" id="filePath"></div>
          </div>
        </div>
      </details>
    </div>

    <div class="main">
      <div class="mainGrid">
        <div class="stack">
          <h2>状态总览</h2>
          <div class="card">
            <div class="row" id="overview"></div>
            <div class="row" style="margin-top: 8px;">
              <select id="llmProvider" onchange="window.setLlmProvider && window.setLlmProvider(this.value)" style="width:120px">
                <option value="auto">auto</option>
                <option value="minimax">minimax</option>
                <option value="openai">openai</option>
                <option value="deepseek">deepseek</option>
                <option value="ollama">ollama</option>
              </select>
              <select id="llmModel" onchange="window.setOllamaModel && window.setOllamaModel(this.value)" style="width:220px; display:none"></select>
              <button id="btnCheckLLM">检查 LLM 连接</button>
              <span id="llmStatus" class="muted">未检查</span>
            </div>
          </div>

          <h2>对话</h2>
          <div class="card">
            <div class="muted">一句话下指令；支持多轮上下文；可选语音输入（依赖浏览器能力）。</div>
            <div id="chat" style="margin-top:10px; display:flex; flex-direction:column; gap:8px; max-height:340px; overflow:auto;"></div>
            <div class="row" style="margin-top:10px;">
              <button id="mic" onclick="toggleMic()">Mic</button>
              <input id="chatInput" placeholder="例如：做一个闭环：开始探索观察10分钟，然后生成脚本目标“进入商品列表提取标题”，最后跑起来" style="flex:1">
              <button class="primary" onclick="sendChat()">发送</button>
            </div>
            <div class="row" style="margin-top:8px;">
              <button onclick="quick('跑一下订单')">跑订单</button>
              <button onclick="quick('开始探索观察10分钟')">观察10分钟</button>
              <button onclick="quick('做一个闭环：开始探索观察10分钟，然后生成脚本目标“进入商品列表提取标题”，最后跑起来')">闭环测试</button>
              <button onclick="quick('打开 selectors.json')">打开 selectors.json</button>
            </div>
          </div>
        </div>

        <details id="detailsPanel" open>
          <summary>详情（日志 / Runs / 文件编辑）</summary>
          <div class="stack" style="margin-top:10px;">
            <h2>Live Timeline</h2>
            <div class="card">
              <div class="muted">用于验证“LLM 临时代理”对浏览器的控制与可观测性：事件流 + 页面摘要 + 报错抽取。</div>
              <div class="row" style="margin-top:10px;">
                <input id="liveUrl" placeholder="url（例如千牛入口或商品列表页）" style="flex:1">
                <input id="liveMaxSteps" type="number" min="1" max="50" value="12" style="width:88px">
              </div>
              <input id="liveGoal" placeholder="goal（自然语言目标，例如：进入商品管理，提取第一页标题与库存，返回 JSON）" style="margin-top:8px;">
              <div class="row" style="margin-top:8px;">
                <select id="liveRisk">
                  <option value="readOnly">readOnly</option>
                  <option value="allowWrites">allowWrites</option>
                </select>
                <select id="liveHuman">
                  <option value="smart">smart</option>
                  <option value="pause">pause</option>
                  <option value="off">off</option>
                </select>
                <input id="liveHumanTimeout" type="number" min="0" max="300" value="6" style="width:88px" title="humanTimeoutSec">
                <input id="liveConfMin" type="number" min="0" max="1" step="0.01" value="0.75" style="width:88px" title="humanConfidenceMin">
                <label class="pill"><input id="liveHeadless" type="checkbox">headless</label>
                <label class="pill"><input id="liveBlockNonGet" type="checkbox">blockNonGet</label>
              </div>
              <div class="row" style="margin-top:8px;">
                <button class="primary" onclick="liveRun()">Run</button>
                <button class="danger" onclick="liveStop()">Stop</button>
                <button onclick="liveClear()">清空</button>
                <span class="pill" id="liveState">idle</span>
              </div>
              <div class="kv" style="margin-top:10px;">
                <div>最新摘要</div>
                <div class="v" id="liveSummary"></div>
                <div>摘要变化</div>
                <div class="v" id="liveDiff"></div>
              </div>
              <div class="timeline" id="liveTimeline"></div>
            </div>

            <div class="advancedOnly">
              <h2>日志</h2>
              <div class="card">
                <div class="row" style="justify-content:space-between">
                  <div class="row">
                    <span class="pill">run_log</span>
                    <span class="pill">stdout/stderr</span>
                  </div>
                  <div class="muted">产物目录：<span class="mono" id="latestOut"></span></div>
                </div>
                <h2>run_log 尾部</h2>
                <pre id="runlog"></pre>
                <h2>stdout/stderr</h2>
                <pre id="stdio"></pre>
              </div>

              <h2>最近 Runs</h2>
              <div class="card">
                <div class="row">
                  <button onclick="refreshRuns()">刷新</button>
                </div>
                <div class="list" id="runs"></div>
              </div>

              <h2>文件编辑</h2>
              <div class="card">
                <textarea id="editor" spellcheck="false" class="mono"></textarea>
              </div>
            </div>
          </div>
        </details>
      </div>
    </div>
  </div>

  <script>
    function esc(s){ return String(s||'').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }
    async function api(path, options){ const r = await fetch(path, options); const t = await r.text(); try { return JSON.parse(t); } catch { return { ok:false, error:'bad_response', raw:t }; } }

    let meta = null;
    let lastFilePath = '';
    let micOn = false;
    let recognizer = null;
    let lastChatLen = 0;
    let lastGeneratedWorkflowId = '';
    let lastLiveKey = '';

    function getUIMode(){
      return localStorage.getItem('bfct_ui_mode') || 'simple';
    }

    function getLlmProvider(){
      return localStorage.getItem('bfct_llm_provider') || 'auto';
    }

    function setLlmProvider(provider){
      const p = String(provider || '').trim() || 'auto';
      localStorage.setItem('bfct_llm_provider', p);
      const sel = document.getElementById('llmProvider');
      if (sel) sel.value = p;
      refreshLlmModelUI(true);
    }

    function getOllamaModel(){
      return localStorage.getItem('bfct_ollama_model') || '';
    }

    function setOllamaModel(model){
      const m = String(model || '').trim();
      localStorage.setItem('bfct_ollama_model', m);
      const sel = document.getElementById('llmModel');
      if (sel) sel.value = m;
    }

    async function refreshOllamaModels(){
      const sel = document.getElementById('llmModel');
      if (!sel) return;
      sel.innerHTML = '<option value="">加载中...</option>';
      const r = await api('/api/ollama/models');
      if (!r.ok) {
        sel.innerHTML = '<option value="">(ollama 不可用)</option>';
        return;
      }
      const models = (r.models || []).map(m => m && m.name ? String(m.name) : '').filter(Boolean);
      if (!models.length) {
        sel.innerHTML = '<option value="">(未找到模型)</option>';
        return;
      }
      sel.innerHTML = models.map(n => '<option value="'+esc(n)+'">'+esc(n)+'</option>').join('');
      const cur = getOllamaModel();
      const next = (cur && models.includes(cur)) ? cur : models[0];
      setOllamaModel(next);
    }

    function refreshLlmModelUI(forceReload){
      const provider = getLlmProvider();
      const sel = document.getElementById('llmModel');
      if (!sel) return;
      if (provider !== 'ollama') {
        sel.style.display = 'none';
        return;
      }
      sel.style.display = '';
      if (forceReload) refreshOllamaModels();
    }

    function applyUIMode(mode){
      const simple = mode !== 'advanced';
      document.documentElement.classList.toggle('simple', simple);
      const adv = document.getElementById('advancedLeft');
      const details = document.getElementById('detailsPanel');
      if (adv) adv.open = !simple;
      if (details) details.open = !simple;
      const b1 = document.getElementById('modeSimple');
      const b2 = document.getElementById('modeAdvanced');
      if (b1) b1.className = simple ? 'primary' : '';
      if (b2) b2.className = simple ? '' : 'primary';
    }

    function setUIMode(mode){
      localStorage.setItem('bfct_ui_mode', mode);
      applyUIMode(mode);
    }

    function toggleDetails(){
      const details = document.getElementById('detailsPanel');
      if (!details) return;
      details.open = !details.open;
    }

    function closeAdvanced(){
      const adv = document.getElementById('advancedLeft');
      if (adv) adv.open = false;
    }

    function initUIMode(){
      applyUIMode(getUIMode());
    }

    async function refreshMeta(){
      meta = await api('/api/meta');
      if (!meta.ok) { document.getElementById('meta').textContent = 'meta_failed'; return; }
      document.getElementById('meta').textContent = 'url=' + location.origin;
      const wfSel = document.getElementById('wf');
      const prev = wfSel.value;
      const workflows = (meta.workflows || []).filter(w => !String(w).startsWith('alibaba_'));
      meta.workflows = workflows;
      wfSel.innerHTML = workflows.length ? workflows.map(w => '<option value="'+esc(w)+'">'+esc(w)+'</option>').join('') : '<option value=\"\">(none)</option>';
      if (prev && workflows.includes(prev)) wfSel.value = prev;
      const headless = document.getElementById('headless');
      headless.checked = !!meta.defaults.headless;
      const allowLogin = document.getElementById('allowLogin');
      allowLogin.checked = !!meta.defaults.allowInteractiveLogin;
      document.getElementById('maxIters').value = meta.defaults.maxIters;

      const fileSel = document.getElementById('fileSel');
      const fileOptions = [
        'selectors.json',
        'workflow_map.json',
        'deliveries/'
      ];
      fileSel.innerHTML = fileOptions.map(p => '<option value="'+esc(p)+'">'+esc(p)+'</option>').join('');
      fileSel.value = 'selectors.json';
    }

    async function init(){
      initUIMode();
      setLlmProvider(getLlmProvider());
      await refreshMeta();
      applyScenario(true);
      document.getElementById('filePathInput').value = document.getElementById('fileSel').value;
      await loadFile();
      await loadChatHistory();
      await refreshAll();
      setInterval(refreshAll, 900);
    }

    function currentWorkflow(){ return document.getElementById('wf').value; }
    function currentRunOpts(){
      const provider = getLlmProvider();
      return {
        workflowId: currentWorkflow(),
        mode: document.getElementById('mode').value,
        headless: document.getElementById('headless').checked,
        allowInteractiveLogin: document.getElementById('allowLogin').checked,
        maxIters: Number(document.getElementById('maxIters').value || 3),
        provider,
        model: provider === 'ollama' ? getOllamaModel() : ''
      };
    }

    async function refreshAll(){
      await refreshStatus();
      await pollChatHistory();
      await refreshLive();
      await taobaoSmokeRefresh();
    }

    function pill(text, cls){
      return '<span class="pill"><span class="'+(cls||'')+'">'+esc(text)+'</span></span>';
    }

    async function refreshStatus(){
      const wf = currentWorkflow();
      const data = await api('/api/status?workflowId=' + encodeURIComponent(wf));
      if (!data.ok) return;
      const s = data.status || {};
      const stateEl = document.getElementById('state');
      const cls = s.state === 'ok' ? 'ok' : (s.state === 'error' ? 'err' : (s.state === 'running' ? 'run' : ''));
      stateEl.innerHTML = '<span class="'+cls+'">'+esc(s.state)+'</span>' + ' @ ' + esc(s.ts || '');
      document.getElementById('runlog').textContent = data.runLogTail || '';
      document.getElementById('stdio').textContent = (data.lastStdout || '') + '\\n' + (data.lastStderr || '');
      document.getElementById('latestOut').textContent = (data.latest && data.latest.latestOutputDir) ? data.latest.latestOutputDir : '';

      const rs = data.researchStatus || {};
      const rstateEl = document.getElementById('rstate');
      const rcls = rs.state === 'ok' ? 'ok' : (rs.state === 'error' ? 'err' : (rs.state === 'running' ? 'run' : ''));
      rstateEl.innerHTML = '<span class="'+rcls+'">'+esc(rs.state || '')+'</span>' + ' @ ' + esc(rs.ts || '');
      const latestObs = data.latestResearchObservationPath || '';
      document.getElementById('latestObs').innerHTML = latestObs ? ('<a href="file://' + esc(latestObs) + '">' + esc(latestObs) + '</a>') : '';
      if (latestObs && !document.getElementById('genObsPath').value.trim()) {
        document.getElementById('genObsPath').value = latestObs;
      }

      const genWfId = (rs && rs.state === 'ok' && rs.kind === 'generate' && rs.result && rs.result.workflowId) ? String(rs.result.workflowId) : '';
      if (genWfId && genWfId !== lastGeneratedWorkflowId) {
        lastGeneratedWorkflowId = genWfId;
        await refreshMeta();
        const wfSel = document.getElementById('wf');
        if (meta && meta.workflows && meta.workflows.includes(genWfId)) {
          wfSel.value = genWfId;
          await refreshRuns();
        }
        const selPath = 'selectors/generated/' + genWfId + '.selectors.json';
        document.getElementById('filePathInput').value = selPath;
      }

      updateGuide(data);

      const overview = document.getElementById('overview');
      const wfId = (s.workflowId || wf || '');
      const mode = (s.mode || '');
      const pid = (s.pid != null ? String(s.pid) : '');
      const o = [];
      const uiMode = getUIMode();
      const ls = data.liveStatus || {};
      if (uiMode === 'simple') {
        o.push(pill('run=' + (s.state || ''), (s.state==='ok'?'ok':(s.state==='error'?'err':(s.state==='running'?'run':'')))));
        o.push(pill('live=' + (ls.state || ''), (ls.state==='ok'?'ok':(ls.state==='error'?'err':(ls.state==='running'?'run':'')))));
        o.push(pill('research=' + (rs.state || '')));
      } else {
        o.push(pill('workflow=' + wfId));
        o.push(pill('state=' + (s.state || ''), (s.state==='ok'?'ok':(s.state==='error'?'err':(s.state==='running'?'run':'')))));
        if (pid && pid !== '-1') o.push(pill('pid=' + pid));
        if (mode) o.push(pill('mode=' + mode));
        o.push(pill('headless=' + (document.getElementById('headless').checked ? 'true' : 'false')));
        o.push(pill('allowLogin=' + (document.getElementById('allowLogin').checked ? 'true' : 'false')));
        o.push(pill('maxIters=' + (document.getElementById('maxIters').value || '')));
        if (data.latest && data.latest.latestOutputDir) o.push(pill('latestOut=ok', 'ok'));
        o.push(pill('research=' + (rs.state || '')));
      }
      overview.innerHTML = o.join(' ');
    }

    function livePill(state){
      const cls = state === 'ok' ? 'ok' : (state === 'error' ? 'err' : (state === 'running' ? 'run' : ''));
      return '<span class="'+cls+'">'+esc(state||'')+'</span>';
    }

    function renderEvent(e){
      const kind = esc(e.kind || '');
      const step = (e.stepIndex !== undefined && e.stepIndex !== null) ? ('#' + esc(e.stepIndex)) : '';
      let msg = '';
      if (e.kind === 'step_decision' && e.decision && e.decision.action) {
        msg = 'action=' + JSON.stringify(e.decision.action) + (e.decision.confidence !== undefined ? ('  conf=' + e.decision.confidence) : '');
      } else if (e.kind === 'ui_error') {
        msg = (e.messages || []).join('\\n');
      } else if (e.kind === 'human_pause') {
        msg = (e.reason ? ('reason=' + e.reason + '\\n') : '') + (e.instruction || '');
      } else if (e.kind === 'extract_result') {
        msg = 'ok=' + String(e.result && e.result.ok) + (e.spec ? ('\\n' + e.spec) : '');
      } else if (e.kind === 'done') {
        msg = e.summary ? String(e.summary) : '';
      } else if (e.kind === 'need_manual_login') {
        msg = e.instructions || '';
      } else if (e.kind === 'action_exception') {
        msg = e.error || '';
      } else if (e.kind === 'page_summary') {
        const s = e.summary || {};
        msg = 'title=' + (s.title || '') + '\\nurl=' + (s.url || '') + (s.tableHeaders && s.tableHeaders.length ? ('\\nheaders=' + s.tableHeaders.join(' / ')) : '');
      } else {
        msg = JSON.stringify(e).slice(0, 600);
      }
      const left = '<div class="left"><div class="tag">'+kind+' '+step+'</div><div class="msg">'+esc(msg)+'</div></div>';
      const rightParts = [];
      if (e.url) rightParts.push('<span class="pill"><span class="mono">'+esc(String(e.url).slice(0, 40))+'</span></span>');
      if (e.ts) rightParts.push('<span class="pill"><span class="mono">'+esc(String(e.ts).slice(11, 19))+'</span></span>');
      const right = '<div class="right">'+rightParts.join(' ')+'</div>';
      return '<div class="evt">'+left+right+'</div>';
    }

    async function refreshLive(){
      const box = document.getElementById('liveTimeline');
      const stateEl = document.getElementById('liveState');
      if (!box || !stateEl) return;
      const r = await api('/api/live/status');
      if (!r.ok) return;
      const s = r.status || {};
      stateEl.innerHTML = livePill(s.state || '') + ' @ ' + esc(s.ts || '');
      const events = r.events || [];
      const key = String(s.state || '') + '|' + String(s.ts || '') + '|' + String(events.length);
      if (key === lastLiveKey) return;
      lastLiveKey = key;

      const lastSummaryEvt = [...events].reverse().find(x => x && x.kind === 'page_summary');
      document.getElementById('liveSummary').textContent = lastSummaryEvt ? JSON.stringify(lastSummaryEvt.summary || {}, null, 2) : '';
      document.getElementById('liveDiff').textContent = lastSummaryEvt ? JSON.stringify(lastSummaryEvt.diff || {}, null, 2) : '';

      const show = events.slice(-80);
      box.innerHTML = show.map(renderEvent).join('');
      box.scrollTop = box.scrollHeight;
    }

    async function liveRun(){
      const url = (document.getElementById('liveUrl').value || '').trim();
      const goal = (document.getElementById('liveGoal').value || '').trim();
      if (!url || !goal) { alert('missing url/goal'); return; }
      lastLiveKey = '';
      document.getElementById('liveTimeline').innerHTML = '';
      const provider = getLlmProvider();
      const model = provider === 'ollama' ? getOllamaModel() : '';
      const body = {
        url,
        goal,
        provider,
        model,
        maxSteps: Number(document.getElementById('liveMaxSteps').value || 12),
        riskMode: document.getElementById('liveRisk').value,
        humanMode: document.getElementById('liveHuman').value,
        humanTimeoutSec: Number(document.getElementById('liveHumanTimeout').value || 6),
        humanConfidenceMin: Number(document.getElementById('liveConfMin').value || 0.75),
        headless: document.getElementById('liveHeadless').checked,
        blockNonGet: document.getElementById('liveBlockNonGet').checked
      };
      const r = await api('/api/live/run', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body) });
      if (!r.ok) { alert('live_run_failed: ' + (r.error || 'unknown')); return; }
      await refreshLive();
    }

    async function liveStop(){
      await api('/api/live/stop', { method:'POST' });
      lastLiveKey = '';
      await refreshLive();
    }

    function liveClear(){
      lastLiveKey = '';
      document.getElementById('liveTimeline').innerHTML = '';
      document.getElementById('liveSummary').textContent = '';
      document.getElementById('liveDiff').textContent = '';
      document.getElementById('liveState').textContent = 'idle';
    }

    async function taobaoSmokeRefresh(){
      const el = document.getElementById('taobaoSmokeStatus');
      if (!el) return;
      const r = await api('/api/taobao/smoke/status');
      if (!r.ok) return;
      const s = r.status || {};
      if (s.state === 'ok' && s.outputPath) {
        const task = s.task ? ('(' + esc(String(s.task)) + ') ') : '';
        el.innerHTML = '<span class="ok">ok</span> ' + task + '/ <a href="file://' + esc(s.outputPath) + '">result.json</a>';
      } else if (s.state === 'error') {
        el.innerHTML = '<span class="err">error</span> ' + esc(String(s.message || '').slice(0, 120));
      } else if (s.state === 'need_manual_login') {
        const task = s.task ? ('(' + esc(String(s.task)) + ') ') : '';
        el.innerHTML = '<span class="run">need_login</span> ' + task + esc(String(s.message || ''));
      } else if (s.state === 'running') {
        const task = s.task ? ('(' + esc(String(s.task)) + ') ') : '';
        el.innerHTML = '<span class="run">running</span> ' + task;
      } else {
        el.innerHTML = '<span class="muted">idle</span>';
      }
    }

    async function taobaoSmokeRun(task){
      const startUrl = (document.getElementById('liveUrl') && document.getElementById('liveUrl').value) ? document.getElementById('liveUrl').value : '';
      const body = { task: task || 'products', startUrl, maxItems: 10, headless: false, loginWaitSec: 900 };
      const r = await api('/api/taobao/smoke/run', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body) });
      if (!r.ok) { alert('taobao_smoke_failed: ' + (r.error || 'unknown')); return; }
      await taobaoSmokeRefresh();
    }

    async function taobaoSmokeStop(){
      await api('/api/taobao/smoke/stop', { method:'POST' });
      await taobaoSmokeRefresh();
    }

    function applyScenario(silent){
      const saved = localStorage.getItem('bfct_scenario');
      const sel = document.getElementById('scenario');
      if (saved && sel && !silent) sel.value = saved;
      let scenario = (sel && sel.value) ? sel.value : (saved || 'taobao_titles');
      if (scenario !== 'taobao_titles') scenario = 'taobao_titles';
      if (sel) sel.value = scenario;
      localStorage.setItem('bfct_scenario', scenario);

      if (scenario === 'taobao_titles') {
        document.getElementById('obsStartUrl').value = 'https://myseller.taobao.com/home.htm/QnworkbenchHome/';
        document.getElementById('obsLabel').value = 'taobao_qianniu_backend';
        document.getElementById('obsTimeout').value = '10';
        document.getElementById('genGoal').value = '进入商品列表页，提取商品标题并保存到本地（只读）';
        document.getElementById('genWorkflowId').value = 'taobao_product_titles_v1';
        if (!document.getElementById('genProvider').value) document.getElementById('genProvider').value = '';
        document.getElementById('guideCommand').value =
          '做一个闭环：startUrl https://myseller.taobao.com/home.htm/QnworkbenchHome/ 开始探索观察10分钟，然后生成脚本目标“进入商品列表页，提取商品标题并保存到本地（只读）”，最后跑起来';
        if (document.getElementById('liveUrl')) document.getElementById('liveUrl').value = 'https://myseller.taobao.com/home.htm/QnworkbenchHome/';
        if (document.getElementById('liveGoal')) document.getElementById('liveGoal').value =
          '半自动评测（千牛后台，只读）：\\n' +
          '1) 若出现登录/验证码/风控，请明确提示我接管；我完成后你继续。\\n' +
          '2) 登录后导航到 商品管理 → 出售中（或商品列表第一页）。\\n' +
          '3) 自检到位（依据：页面摘要里的 title/面包屑/表格表头/分页 任一），说明你用的依据。\\n' +
          '4) 提取并返回 JSON：{count:number, items:[{title:string, price:string|null, stock:number|null}]}，items 取前 10 条。\\n' +
          '5) 全程只读：不要点击任何保存/提交/发布/删除/确认类按钮；遇到“接口异常/系统繁忙”先输出报错文本并给出下一步建议（刷新/重试/让我接管）。';
        if (document.getElementById('liveMaxSteps')) document.getElementById('liveMaxSteps').value = '14';
        if (document.getElementById('liveRisk')) document.getElementById('liveRisk').value = 'readOnly';
        if (document.getElementById('liveHuman')) document.getElementById('liveHuman').value = 'smart';
        if (document.getElementById('liveHumanTimeout')) document.getElementById('liveHumanTimeout').value = '6';
        if (document.getElementById('liveConfMin')) document.getElementById('liveConfMin').value = '0.75';
        if (document.getElementById('liveHeadless')) document.getElementById('liveHeadless').checked = false;
        if (document.getElementById('liveBlockNonGet')) document.getElementById('liveBlockNonGet').checked = false;
      }
      if (!silent) {
        document.getElementById('chatInput').value = document.getElementById('guideCommand').value;
      }
    }

    function setStepState(id, state){
      const el = document.getElementById(id);
      if (!el) return;
      el.classList.remove('ok','run','err');
      if (state) el.classList.add(state);
    }

    function updateGuide(data){
      const s = data.status || {};
      const rs = data.researchStatus || {};
      const latestObs = data.latestResearchObservationPath || '';
      const step2 = rs.state === 'running' && rs.kind === 'observe' ? 'run' : (latestObs ? 'ok' : '');
      const genOk = rs.state === 'ok' && rs.kind === 'generate';
      const step3 = rs.state === 'running' && rs.kind === 'generate' ? 'run' : (genOk ? 'ok' : (rs.state === 'error' && rs.kind === 'generate' ? 'err' : ''));
      const step4 = s.state === 'running' ? 'run' : (s.state === 'ok' ? 'ok' : (s.state === 'error' ? 'err' : ''));
      setStepState('gs2', step2);
      setStepState('gs3', step3);
      setStepState('gs4', step4);
    }

    async function refreshRuns(){
      const wf = currentWorkflow();
      const data = await api('/api/runs?workflowId=' + encodeURIComponent(wf) + '&limit=20');
      if (!data.ok) return;
      const list = document.getElementById('runs');
      list.innerHTML = '';
      for (const r of (data.runs || [])) {
        const left = '<div class="left"><div class="mono">'+esc(r.runId)+'</div><div class="muted">'+esc(r.ts)+'</div></div>';
        const links = [];
        if (r.errorPngPath) {
          const rel = r.errorPngPath.split('/artifacts/')[1];
          const p = r.errorPngPath.replace(meta.demoRoot + '/artifacts/', '');
          links.push('<a href="/artifacts/screenshots/'+encodeURIComponent(r.runId)+'/ERROR.png" target="_blank">ERROR.png</a>');
        }
        if (r.observationPath) links.push('<a href="file://'+esc(r.observationPath)+'">observation</a>');
        if (r.outputDir) links.push('<a href="file://'+esc(r.outputDir)+'">outputs</a>');
        if (r.screenshotDir) links.push('<a href="file://'+esc(r.screenshotDir)+'">screenshots</a>');
        if (r.tracePath) links.push('<a href="file://'+esc(r.tracePath)+'">trace</a>');
        const right = '<div class="right">'+links.join(' ')+'</div>';
        const div = document.createElement('div');
        div.className = 'item';
        div.innerHTML = left + right;
        list.appendChild(div);
      }
    }

    async function runNow(){
      const opts = currentRunOpts();
      await fetch('/api/run', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(opts) });
      setTimeout(refreshStatus, 500);
    }
    async function stopNow(){
      await fetch('/api/stop', { method:'POST' });
      setTimeout(refreshStatus, 500);
    }

    async function observeNow(){
      const startUrl = document.getElementById('obsStartUrl').value || 'https://i.alibaba.com/index.htm';
      const label = document.getElementById('obsLabel').value || 'alibaba_seller_backend';
      const timeoutMin = Number(document.getElementById('obsTimeout').value || 20);
      await fetch('/api/research/observe', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ startUrl, label, timeoutMin }) });
      setTimeout(refreshStatus, 500);
    }

    async function generateNow(){
      const observationPath = document.getElementById('genObsPath').value || '';
      const goal = document.getElementById('genGoal').value || '';
      const workflowId = document.getElementById('genWorkflowId').value || '';
      const provider = (document.getElementById('genProvider').value || '').trim() || getLlmProvider();
      const model = provider === 'ollama' ? getOllamaModel() : '';
      await fetch('/api/research/generate', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ observationPath, goal, workflowId, platform:'alibaba_seller_backend', provider, model }) });
      setTimeout(async () => { await refreshMeta(); await refreshStatus(); }, 800);
    }

    async function stopResearch(){
      await fetch('/api/research/stop', { method:'POST' });
      setTimeout(refreshStatus, 500);
    }

    function appendChat(role, text){
      const chat = document.getElementById('chat');
      const div = document.createElement('div');
      div.style.padding = '8px 10px';
      div.style.border = '1px solid rgba(36,48,70,.8)';
      div.style.borderRadius = '12px';
      div.style.background = role === 'user' ? 'rgba(96,165,250,.10)' : 'rgba(2,6,23,.55)';
      div.innerHTML = '<div class="muted" style="margin-bottom:4px;">' + esc(role) + '</div><div class="mono">' + esc(text) + '</div>';
      chat.appendChild(div);
      chat.scrollTop = chat.scrollHeight;
    }

    async function loadChatHistory(){
      const r = await api('/api/chat/history');
      if (!r.ok) return;
      const chat = document.getElementById('chat');
      chat.innerHTML = '';
      const h = r.history || [];
      const max = 40;
      const start = Math.max(0, h.length - max);
      for (const e of h.slice(start)) {
        appendChat(e.role || 'assistant', e.text || '');
      }
      lastChatLen = h.length;
    }

    async function pollChatHistory(){
      const r = await api('/api/chat/history');
      if (!r.ok) return;
      const h = r.history || [];
      if (h.length <= lastChatLen) return;
      for (const e of h.slice(lastChatLen)) {
        appendChat(e.role || 'assistant', e.text || '');
      }
      lastChatLen = h.length;
      const chat = document.getElementById('chat');
      const max = 40;
      while (chat && chat.children && chat.children.length > max) {
        chat.removeChild(chat.firstChild);
      }
    }

    async function sendChat(){
      const input = document.getElementById('chatInput');
      const text = (input.value || '').trim();
      if (!text) return;
      input.value = '';
      appendChat('user', text);
      const ui = currentRunOpts();
      const r = await api('/api/chat', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ text, ui }) });
      if (!r.ok) { appendChat('assistant', 'error: ' + (r.error || 'unknown')); return; }
      appendChat('assistant', r.reply || '');
      lastChatLen += 2;
      const uiPatch = (r.meta && r.meta.ui) ? r.meta.ui : {};
      if (uiPatch.setWorkflowId) {
        const wfSel = document.getElementById('wf');
        wfSel.value = uiPatch.setWorkflowId;
      }
      if (uiPatch.setFilePath) {
        document.getElementById('filePathInput').value = uiPatch.setFilePath;
        document.getElementById('fileSel').value = document.getElementById('fileSel').value;
        await loadFile();
      }
      await refreshMeta();
      await refreshStatus();
      await refreshRuns();
    }

    function quick(text){
      document.getElementById('chatInput').value = text;
      sendChat();
    }

    async function resetData(scope){
      const hard = scope === 'hard';
      const ok = confirm(hard ? '硬清理会删除登录态与所有产物，确定继续？' : '清理产物会删除历史运行产物与生成文件，确定继续？');
      if (!ok) return;
      const r = await api('/api/reset', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ scope }) });
      if (!r.ok) { alert('reset_failed: ' + (r.error || 'unknown')); return; }
      document.getElementById('chat').innerHTML = '';
      lastChatLen = 0;
      document.getElementById('runlog').textContent = '';
      document.getElementById('stdio').textContent = '';
      document.getElementById('runs').innerHTML = '';
      document.getElementById('editor').value = '';
      document.getElementById('filePath').textContent = '';
      document.getElementById('latestOut').textContent = '';
      await refreshMeta();
      await refreshStatus();
    }

    function setupRecognizer(){
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SR) return null;
      const r = new SR();
      r.lang = 'zh-CN';
      r.interimResults = true;
      r.continuous = true;
      r.onresult = (e) => {
        let finalText = '';
        let interim = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const res = e.results[i];
          const t = res[0] && res[0].transcript ? res[0].transcript : '';
          if (res.isFinal) finalText += t;
          else interim += t;
        }
        const input = document.getElementById('chatInput');
        input.value = (finalText || interim || '').trim();
      };
      r.onerror = () => {};
      r.onend = () => {
        if (micOn) {
          micOn = false;
          document.getElementById('mic').textContent = 'Mic';
        }
      };
      return r;
    }

    function toggleMic(){
      if (!recognizer) recognizer = setupRecognizer();
      if (!recognizer) { alert('当前浏览器不支持语音识别'); return; }
      if (!micOn) {
        micOn = true;
        document.getElementById('mic').textContent = 'Stop';
        recognizer.start();
      } else {
        micOn = false;
        document.getElementById('mic').textContent = 'Mic';
        recognizer.stop();
      }
    }

    async function loadFile(){
      const p = (document.getElementById('filePathInput').value || document.getElementById('fileSel').value || '').trim();
      const data = await api('/api/file?path=' + encodeURIComponent(p));
      if (!data.ok) { alert('load_failed: ' + (data.error || 'unknown')); return; }
      lastFilePath = data.path;
      document.getElementById('filePath').innerHTML = '<a href="file://' + esc(data.absPath) + '">' + esc(data.path) + '</a>';
      document.getElementById('editor').value = data.content || '';
    }

    async function saveFile(){
      const p = (lastFilePath || document.getElementById('filePathInput').value || document.getElementById('fileSel').value || '').trim();
      const content = document.getElementById('editor').value || '';
      const r = await api('/api/file', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ path:p, content }) });
      if (!r.ok) { alert('save_failed: ' + (r.error || 'unknown')); return; }
      await loadFile();
    }

    async function checkLLM(){
      const statusEl = document.getElementById('llmStatus');
      if (!statusEl) return;
      statusEl.textContent = '检查中...';
      statusEl.className = 'muted';
      try {
        const provider = getLlmProvider();
        const r = await api('/api/llm/check?provider=' + encodeURIComponent(provider || 'auto'));
        if (r.ok) {
          const base = r.baseUrl ? (' / ' + String(r.baseUrl).replace(/^https?:\\/\\//, '').slice(0, 40)) : '';
          statusEl.innerHTML = '<span class="ok">正常</span> ' + esc(r.provider) + esc(base);
        } else {
          const detail = r.details ? (' / ' + String(r.details).slice(0, 160)) : '';
          const base = r.baseUrl ? (' / ' + String(r.baseUrl).replace(/^https?:\\/\\//, '').slice(0, 40)) : '';
          statusEl.innerHTML = '<span class="err">失败</span> ' + esc(r.provider) + esc(base) + ': ' + esc(r.error) + esc(detail);
        }
      } catch (e) {
        const msg = (e && e.message) ? String(e.message) : String(e || 'unknown_error');
        statusEl.innerHTML = '<span class="err">失败</span>: ' + esc(msg);
      }
    }

    window.checkLLM = checkLLM;

    const wfEl = document.getElementById('wf');
    if (wfEl) wfEl.addEventListener('change', () => { refreshStatus(); refreshRuns(); });
    const fileSelEl = document.getElementById('fileSel');
    if (fileSelEl) fileSelEl.addEventListener('change', () => { const fp = document.getElementById('filePathInput'); if (fp) fp.value = fileSelEl.value; });
    const llmBtn = document.getElementById('btnCheckLLM');
    if (llmBtn) llmBtn.addEventListener('click', () => { checkLLM(); });
    window.refreshRuns = refreshRuns;
    window.runNow = runNow;
    window.stopNow = stopNow;
    window.refreshMeta = refreshMeta;
    window.observeNow = observeNow;
    window.generateNow = generateNow;
    window.stopResearch = stopResearch;
    window.sendChat = sendChat;
    window.quick = quick;
    window.toggleMic = toggleMic;
    window.resetData = resetData;
    window.applyScenario = applyScenario;
    window.setUIMode = setUIMode;
    window.toggleDetails = toggleDetails;
    window.closeAdvanced = closeAdvanced;
    window.liveRun = liveRun;
    window.liveStop = liveStop;
    window.liveClear = liveClear;
    window.loadFile = loadFile;
    window.saveFile = saveFile;
    window.setLlmProvider = setLlmProvider;
    window.setOllamaModel = setOllamaModel;
    init();
  </script>
</body>
</html>`;
      return safeText(res, 200, html, "text/html; charset=utf-8");
    }

    safeJson(res, 404, { ok: false, error: "not_found" });
  });

  const listenHost = args.host ? String(args.host) : undefined;
  const chosenPort = await listenWithFallback(server, listenHost, port);
  const showHost = listenHost && listenHost !== "0.0.0.0" && listenHost !== "::" ? listenHost : "localhost";
  process.stdout.write(`console_url=http://${showHost}:${chosenPort}/\n`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write((message || "console_failed") + "\n");
  process.exitCode = 1;
});
