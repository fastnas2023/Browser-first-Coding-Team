import { promises as fs } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { PlaywrightBrowserAdapter } from "./browser/playwright_adapter";
import { defaultStorageStatePath, hasStoredAuthState } from "./browser/session";

function tsForFile(): string {
  const iso = new Date().toISOString();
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

type WorkflowStep =
  | {
      id: string;
      type: "goto";
      urlFrom?: "startUrl";
      url?: string;
      waitUntil?: "domcontentloaded" | "load" | "networkidle";
    }
  | { id: string; type: "waitVisible"; selectorKey: string; timeoutMs?: number }
  | {
      id: string;
      type: "maybeFill";
      selectorKey: string;
      valueFromParam: string;
      skipIfEmpty?: boolean;
    }
  | { id: string; type: "maybeClick"; selectorKey: string; skipIfParamEmpty?: string }
  | { id: string; type: "waitAny"; selectorKey: string; timeoutMs?: number }
  | { id: string; type: "dumpTexts"; selectorKey: string; outputFile: string }
  | {
      id: string;
      type: "highRiskFill";
      selectorKey: string;
      valueFromParam: string;
      blockedByDefault: boolean;
      allowEnv: string;
    }
  | {
      id: string;
      type: "highRiskClick";
      selectorKey: string;
      blockedByDefault: boolean;
      allowEnv: string;
    };

interface WorkflowTemplate {
  id: string;
  name: string;
  platform: string;
  startUrl: string;
  selectorsRef: string;
  params: Record<string, string>;
  steps: WorkflowStep[];
}

class RunLogger {
  private logPath: string;
  private lines: string[] = [];

  constructor(logPath: string) {
    this.logPath = logPath;
  }

  private stamp(level: string, message: string): string {
    const ts = new Date().toISOString();
    return `[${ts}] [${level}] ${message}`;
  }

  info(message: string) {
    this.lines.push(this.stamp("INFO", message));
  }

  warn(message: string) {
    this.lines.push(this.stamp("WARN", message));
  }

  error(message: string) {
    this.lines.push(this.stamp("ERROR", message));
  }

  async flush() {
    await fs.mkdir(path.dirname(this.logPath), { recursive: true });
    await fs.writeFile(this.logPath, this.lines.join("\n") + "\n", "utf8");
  }
}

type ObservationKind = "run_start" | "step_before" | "step_after" | "blocked" | "login_detected" | "run_error" | "run_end";

class ObservationLogger {
  private filePath: string;
  private entries: any[] = [];

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  push(entry: any) {
    this.entries.push(entry);
  }

  async flush() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    await fs.writeFile(this.filePath, JSON.stringify(this.entries, null, 2) + "\n", "utf8");
  }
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

function getByDotPath(obj: unknown, dotPath: string): unknown {
  const parts = dotPath.split(".").filter(Boolean);
  let current: any = obj;
  for (const part of parts) {
    if (!current || typeof current !== "object") {
      return undefined;
    }
    current = current[part];
  }
  return current;
}

function parseHumanNumber(raw: string): number | null {
  const s = String(raw ?? "").trim();
  if (!s) {
    return null;
  }
  const cleaned = s.replace(/[,\s]/g, "");
  const m = cleaned.match(/^(-?\d+(?:\.\d+)?)([kKmMbB]|万|亿)?$/);
  if (!m) {
    return null;
  }
  const base = Number(m[1]);
  if (!Number.isFinite(base)) {
    return null;
  }
  const unit = (m[2] ?? "").toLowerCase();
  if (!unit) {
    return base;
  }
  if (unit === "k") {
    return base * 1_000;
  }
  if (unit === "m") {
    return base * 1_000_000;
  }
  if (unit === "b") {
    return base * 1_000_000_000;
  }
  if (unit === "万") {
    return base * 10_000;
  }
  if (unit === "亿") {
    return base * 100_000_000;
  }
  return null;
}

function normalizeMetricKey(input: string): string {
  return String(input ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\u00a0\s]+/g, "")
    .replace(/[()（）[\]【】{}<>《》"'“”‘’.,，:：;；/\\|·•\-_=+]/g, "");
}

function extractMetricsFromText(text: string): Array<{ label: string; value: number; raw: string }> {
  const raw = String(text ?? "").replace(/\u00a0/g, " ");
  const lines = raw
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean);
  const out: Array<{ label: string; value: number; raw: string }> = [];
  for (const line of lines) {
    const candidate = line.replace(/[：:]/g, " ");
    const m = candidate.match(/^(.{1,40}?)\s*(-?\d[\d,.\s]*)([kKmMbB]|万|亿)?\b/);
    if (!m) {
      continue;
    }
    const label = String(m[1] ?? "").trim().replace(/\s+/g, " ");
    const numRaw = `${m[2] ?? ""}${m[3] ?? ""}`.trim();
    const value = parseHumanNumber(numRaw);
    if (!label || value == null) {
      continue;
    }
    out.push({ label, value, raw: line });
  }
  return out;
}

type ExposureSchemaField = { key: string; aliases: string[] };

async function loadExposureSpec(demoRoot: string): Promise<{
  schemaVersion: number;
  schema: ExposureSchemaField[];
  derived: Array<{ key: string; formula: string }>;
  structuredOutput: string;
} | null> {
  const specPath = path.resolve(demoRoot, "specs", "exposure.json");
  const raw = await fs.readFile(specPath, "utf8").catch(() => "");
  if (!raw.trim()) {
    return null;
  }
  const parsed = JSON.parse(raw) as any;
  const extract = parsed?.extract ?? {};
  const schemaVersion = Number(extract?.schemaVersion ?? 1);
  const schema = Array.isArray(extract?.schema) ? extract.schema : [];
  const derived = Array.isArray(extract?.derived) ? extract.derived : [];
  const structuredOutput = String(extract?.structuredOutput ?? "exposure.structured.json");
  const cleanedSchema = schema
    .map((x: any) => ({
      key: String(x?.key ?? "").trim(),
      aliases: Array.isArray(x?.aliases) ? x.aliases.map((a: any) => String(a ?? "").trim()).filter(Boolean) : [],
    }))
    .filter((x: any) => x.key && x.aliases.length > 0) as ExposureSchemaField[];
  const cleanedDerived = derived
    .map((x: any) => ({ key: String(x?.key ?? "").trim(), formula: String(x?.formula ?? "").trim() }))
    .filter((x: any) => x.key && x.formula);
  return {
    schemaVersion: Number.isFinite(schemaVersion) ? schemaVersion : 1,
    schema: cleanedSchema,
    derived: cleanedDerived,
    structuredOutput: structuredOutput.trim() ? structuredOutput.trim() : "exposure.structured.json",
  };
}

function mapMetricsToSchema(metricsMap: Record<string, number>, schema: ExposureSchemaField[]): Record<string, number | null> {
  const normalizedLabelToValue: Record<string, number> = {};
  for (const [label, value] of Object.entries(metricsMap)) {
    const k = normalizeMetricKey(label);
    if (!k) {
      continue;
    }
    if (normalizedLabelToValue[k] === undefined) {
      normalizedLabelToValue[k] = value;
    }
  }

  const out: Record<string, number | null> = {};
  for (const field of schema) {
    let v: number | null = null;
    for (const alias of field.aliases) {
      const ak = normalizeMetricKey(alias);
      if (!ak) {
        continue;
      }
      const hit = normalizedLabelToValue[ak];
      if (hit !== undefined) {
        v = hit;
        break;
      }
    }
    out[field.key] = v;
  }
  return out;
}

function computeDerived(fields: Record<string, number | null>, derived: Array<{ key: string; formula: string }>): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const d of derived) {
    const f = d.formula.replace(/\s+/g, "");
    if (f === "clicks/impressions") {
      const clicks = fields.clicks ?? null;
      const impressions = fields.impressions ?? null;
      out[d.key] = clicks != null && impressions != null && impressions > 0 ? clicks / impressions : null;
      continue;
    }
    out[d.key] = null;
  }
  return out;
}

async function buildExposureStructured(input: {
  demoRoot: string;
  outputDir: string;
  runId: string;
  workflowId: string;
}): Promise<string | null> {
  const cardsPath = path.resolve(input.outputDir, "exposure.cards.json");
  const rowsPath = path.resolve(input.outputDir, "exposure.rows.json");
  const cardsRaw = await fs.readFile(cardsPath, "utf8").catch(() => "");
  const rowsRaw = await fs.readFile(rowsPath, "utf8").catch(() => "");
  if (!cardsRaw.trim() && !rowsRaw.trim()) {
    return null;
  }
  const cards = cardsRaw.trim() ? (JSON.parse(cardsRaw) as any) : null;
  const rows = rowsRaw.trim() ? (JSON.parse(rowsRaw) as any) : null;

  const cardTexts: string[] = Array.isArray(cards?.rows) ? cards.rows.map((x: any) => String(x?.text ?? "")).filter(Boolean) : [];
  const rowTexts: string[] = Array.isArray(rows?.rows) ? rows.rows.map((x: any) => String(x?.text ?? "")).filter(Boolean) : [];

  const metrics = cardTexts.flatMap((t) => extractMetricsFromText(t));
  const metricsMap: Record<string, number> = {};
  for (const m of metrics) {
    if (metricsMap[m.label] === undefined) {
      metricsMap[m.label] = m.value;
    }
  }

  const spec = await loadExposureSpec(input.demoRoot).catch(() => null);
  const schemaVersion = spec?.schemaVersion ?? 1;
  const schema = spec?.schema ?? [];
  const derivedSpec = spec?.derived ?? [];
  const fields = schema.length > 0 ? mapMetricsToSchema(metricsMap, schema) : {};
  const derived = schema.length > 0 ? computeDerived(fields, derivedSpec) : {};
  const missingKeys = schema.length > 0 ? schema.map((s) => s.key).filter((k) => fields[k] == null) : [];

  const rowNumbers = rowTexts.map((t) => {
    const found = Array.from(String(t).matchAll(/-?\d[\d,.\s]*(?:[kKmMbB]|万|亿)?/g)).map((m) => m[0] ?? "");
    const nums = found
      .map((x) => ({ raw: x, value: parseHumanNumber(x) }))
      .filter((x) => x.value != null) as Array<{ raw: string; value: number }>;
    const date = (t.match(/\b\d{4}-\d{2}-\d{2}\b/) ?? t.match(/\b\d{2}\/\d{2}\/\d{4}\b/) ?? [])[0];
    return { raw: t, date: date ?? null, numbers: nums };
  });

  const outFile = spec?.structuredOutput?.trim() ? spec.structuredOutput.trim() : "exposure.structured.json";
  const outPath = path.resolve(input.outputDir, outFile);
  await fs.writeFile(
    outPath,
    JSON.stringify(
      {
        ts: new Date().toISOString(),
        runId: input.runId,
        workflowId: input.workflowId,
        schemaVersion,
        quality: {
          cardsRowCount: Number(cards?.rowCount ?? cardTexts.length ?? 0),
          rowsRowCount: Number(rows?.rowCount ?? rowTexts.length ?? 0),
          missingKeys,
        },
        source: {
          cardsPath,
          rowsPath,
        },
        fields,
        derived,
        raw: {
          summary: metricsMap,
          metrics,
          rows: rowNumbers,
        },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  return outPath;
}

function envFlag(name: string, fallback = false): boolean {
  const raw = process.env[name];
  if (raw === undefined) {
    return fallback;
  }
  return ["1", "true", "yes", "on"].includes(raw.toLowerCase());
}

async function waitForManualLoginIfEnabled(input: {
  enabled: boolean;
  session: any;
  storageStatePath: string;
  loginIndicators: any;
  readySelectors?: any[];
  screenshotDir: string;
  stepId: string;
  observe: (x: { kind: ObservationKind; stepId?: string; stepType?: string; message?: string; screenshotPath?: string }) => Promise<void>;
  stepType: string;
}) {
  if (!input.enabled) {
    return;
  }

  const shot = path.resolve(input.screenshotDir, `MANUAL_LOGIN_REQUIRED_${input.stepId}.png`);
  await input.session.screenshot(shot, { fullPage: true }).catch(() => undefined);
  await input.observe({
    kind: "login_detected",
    stepId: input.stepId,
    stepType: input.stepType,
    message: "manual_login_required: please finish login in the opened browser window",
    screenshotPath: shot,
  });

  const startedAt = Date.now();
  const timeoutMs = 10 * 60_000;
  while (Date.now() - startedAt < timeoutMs) {
    const currentUrl = String(input.session.url?.() ?? "");
    const isLoginDomain = /login\.alibaba\.com|passport\.alibaba\.com/i.test(currentUrl);
    const onLogin = isLoginDomain
      ? true
      : await input.session.isVisible(input.loginIndicators, { timeoutMs: 800 }).catch(() => false);
    if (!onLogin) {
      const candidates = (input.readySelectors ?? []).filter(Boolean);
      if (candidates.length === 0) {
        break;
      }
      for (const candidate of candidates) {
        const ready = await input.session.isVisible(candidate, { timeoutMs: 800 }).catch(() => false);
        if (ready) {
          await input.session.saveStorageState(input.storageStatePath).catch(() => undefined);
          return;
        }
      }
    }
    await delay(1000);
  }

  await input.session.saveStorageState(input.storageStatePath).catch(() => undefined);
}

async function loadJson<T>(filePath: string): Promise<T> {
  const content = await fs.readFile(filePath, "utf8");
  return JSON.parse(content) as T;
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.mode === "buildExposureStructured") {
    const scriptDir = path.dirname(fileURLToPath(import.meta.url));
    const demoRoot = scriptDir;
    const outputDir = args.outputDir ? path.resolve(args.outputDir) : "";
    const runId = args.runId ?? path.basename(outputDir);
    const workflowId = args.workflowId ?? "alibaba_seller_exposure_v1";
    if (!outputDir) {
      throw new Error("missing_outputDir");
    }
    const out = await buildExposureStructured({ demoRoot, outputDir, runId, workflowId });
    process.stdout.write(`${out ?? ""}\n`);
    return;
  }
  const workflowId = args.workflow ?? "alibaba_seller_export_v1";
  const keyword = args.keyword ?? "";

  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const demoRoot = scriptDir;

  const workflowMapPath = path.resolve(demoRoot, "workflow_map.json");
  const workflowMap = await loadJson<Record<string, string>>(workflowMapPath);
  const workflowRel = workflowMap[workflowId];
  if (!workflowRel) {
    throw new Error(`Unknown workflow id: ${workflowId}`);
  }

  const workflowPath = path.resolve(demoRoot, workflowRel);
  const workflow = await loadJson<WorkflowTemplate>(workflowPath);
  const paramsFile = args.paramsFile?.trim() ? path.resolve(args.paramsFile.trim()) : "";
  const extraParams =
    paramsFile && (await fs.readFile(paramsFile, "utf8").catch(() => "")).trim()
      ? (JSON.parse(await fs.readFile(paramsFile, "utf8")) as Record<string, string>)
      : {};
  workflow.params = { ...workflow.params, ...extraParams, productKeyword: keyword };

  const selectorsPath = path.resolve(demoRoot, workflow.selectorsRef);
  const selectors = await loadJson<any>(selectorsPath);

  const runId = `demo-${workflow.id}-${Date.now()}`;
  const logPath = path.resolve(demoRoot, "run_log.txt");
  const logger = new RunLogger(logPath);

  logger.info(`workflow=${workflow.id}`);
  logger.info(`platform=${workflow.platform}`);
  logger.info(`startUrl=${workflow.startUrl}`);
  logger.info(`param.productKeyword=${workflow.params.productKeyword ?? ""}`);

  const storageStatePath = args.storageStatePath ?? defaultStorageStatePath();
  logger.info(`storageStatePath=${storageStatePath}`);

  const artifactsDir = path.resolve(demoRoot, "artifacts");
  const observationPath = path.resolve(artifactsDir, "observations", `${runId}.json`);
  const observations = new ObservationLogger(observationPath);

  const usePersistentProfile = envFlag("USE_PERSISTENT_PROFILE", true);
  logger.info(`usePersistentProfile=${usePersistentProfile ? "true" : "false"}`);

  const hasAuth = await hasStoredAuthState(storageStatePath);
  if (!usePersistentProfile && !hasAuth) {
    observations.push({
      ts: new Date().toISOString(),
      runId,
      workflowId: workflow.id,
      platform: workflow.platform,
      kind: "run_error",
      message: "auth_missing: storageState/auth.json 不存在；先人工登录一次并保存 storageState。",
      storageStatePath,
    });
    await observations.flush().catch(() => undefined);
    logger.warn("auth_missing: storageState/auth.json 不存在；先人工登录一次并保存 storageState。");
    logger.warn("next_step: 参考 demo/browser-first-coding-team/README.md 的“人工登录一次”步骤。");
    await logger.flush();
    process.exitCode = 2;
    return;
  }

  const screenshotDir = path.resolve(artifactsDir, "screenshots", runId);
  const traceDir = path.resolve(artifactsDir, "traces");
  const outputDir = path.resolve(artifactsDir, "outputs", runId);
  await fs.mkdir(screenshotDir, { recursive: true });
  await fs.mkdir(traceDir, { recursive: true });
  await fs.mkdir(outputDir, { recursive: true });

  const adapter = new PlaywrightBrowserAdapter();
  const allowInteractiveLogin = envFlag("ALLOW_INTERACTIVE_LOGIN", false);
  const allowNonGetRequests = envFlag("ALLOW_NON_GET_REQUESTS", false) || allowInteractiveLogin || usePersistentProfile;
  const session = await adapter.launch({
    headless: envFlag("PLAYWRIGHT_HEADLESS", false),
    timeoutMs: Number(args.timeoutMs ?? process.env.PLAYWRIGHT_TIMEOUT_MS ?? 30_000),
    slowMoMs: Number(args.slowMoMs ?? process.env.PLAYWRIGHT_SLOW_MO_MS ?? 0),
    storageStatePath: usePersistentProfile ? undefined : storageStatePath,
    userDataDir: usePersistentProfile ? path.resolve(demoRoot, "storageState", ".profile") : undefined,
    traceDir,
    runId,
    readOnlyNetwork: true,
    allowNonGetRequests,
  });

  try {
    const observe = async (input: {
      kind: ObservationKind;
      stepId?: string;
      stepType?: string;
      message?: string;
      screenshotPath?: string;
    }) => {
      const url = session.url();
      const title = await session.title().catch(() => "");

      const sellerHomeRoot = getByDotPath(selectors, "sellerHome.root");
      const sellerProductsRoot = getByDotPath(selectors, "sellerProducts.root");
      const sellerProductsRows = getByDotPath(selectors, "sellerProducts.rows");
      const sellerOrdersRoot = getByDotPath(selectors, "sellerOrders.root");
      const sellerOrdersRows = getByDotPath(selectors, "sellerOrders.rows");
      const loginIndicators = getByDotPath(selectors, "common.loginIndicators");
      const permissionIndicators = getByDotPath(selectors, "common.permissionIndicators");

      const visibility: Record<string, boolean> = {};
      const counts: Record<string, number> = {};

      if (sellerHomeRoot) {
        visibility.sellerHomeRoot = await session.isVisible(sellerHomeRoot as any, { timeoutMs: 800 });
      }
      if (sellerProductsRoot) {
        visibility.sellerProductsRoot = await session.isVisible(sellerProductsRoot as any, { timeoutMs: 800 });
      }
      if (sellerProductsRows) {
        visibility.sellerProductsRows = await session.isVisible(sellerProductsRows as any, { timeoutMs: 800 });
        counts.sellerProductsRowCount = await session.count(sellerProductsRows as any, { timeoutMs: 800 });
      }
      if (sellerOrdersRoot) {
        visibility.sellerOrdersRoot = await session.isVisible(sellerOrdersRoot as any, { timeoutMs: 800 });
      }
      if (sellerOrdersRows) {
        visibility.sellerOrdersRows = await session.isVisible(sellerOrdersRows as any, { timeoutMs: 800 });
        counts.sellerOrdersRowCount = await session.count(sellerOrdersRows as any, { timeoutMs: 800 });
      }
      if (loginIndicators) {
        visibility.loginIndicators = await session.isVisible(loginIndicators as any, { timeoutMs: 800 });
      }
      if (permissionIndicators) {
        visibility.permissionIndicators = await session.isVisible(permissionIndicators as any, { timeoutMs: 800 });
      }

      observations.push({
        ts: new Date().toISOString(),
        runId,
        workflowId: workflow.id,
        platform: workflow.platform,
        kind: input.kind,
        stepId: input.stepId,
        stepType: input.stepType,
        url,
        title,
        visibility,
        counts,
        message: input.message,
        screenshotPath: input.screenshotPath,
      });
    };

    await observe({ kind: "run_start" });

    for (const step of workflow.steps) {
      logger.info(`step.start ${step.id} (${step.type})`);
      await observe({ kind: "step_before", stepId: step.id, stepType: step.type });

      const loginIndicatorsPre = getByDotPath(selectors, "common.loginIndicators");
      const permissionIndicatorsPre = getByDotPath(selectors, "common.permissionIndicators");
      if (loginIndicatorsPre) {
        const onLoginPre = await session.isVisible(loginIndicatorsPre as any, { timeoutMs: 1500 });
        if (onLoginPre) {
          await waitForManualLoginIfEnabled({
            enabled: envFlag("ALLOW_INTERACTIVE_LOGIN", false),
            session,
            storageStatePath,
            loginIndicators: loginIndicatorsPre as any,
            readySelectors: [
              getByDotPath(selectors, "sellerHome.root") as any,
              getByDotPath(selectors, "sellerProducts.root") as any,
            ],
            screenshotDir,
            stepId: step.id,
            observe,
            stepType: step.type,
          });

          const stillOnLogin = await session.isVisible(loginIndicatorsPre as any, { timeoutMs: 1500 });
          if (stillOnLogin) {
            const shot = path.resolve(screenshotDir, `LOGIN_DETECTED_PRE_${step.id}.png`);
            const shot2 = path.resolve(screenshotDir, `LOGIN_${tsForFile()}_${safeFilePart(step.id)}.png`);
            await session.screenshot(shot2, { fullPage: true }).catch(() => undefined);
            await fs.copyFile(shot2, shot).catch(() => undefined);
            await observe({
              kind: "login_detected",
              stepId: step.id,
              stepType: step.type,
              message: "login_required: login UI detected before step execution",
              screenshotPath: shot,
            });
            throw new Error(`login_required: login UI detected before step execution (screenshot=${shot})`);
          }
        }
      }
      if (permissionIndicatorsPre) {
        const noPerm = await session.isVisible(permissionIndicatorsPre as any, { timeoutMs: 800 });
        if (noPerm) {
          const shot = path.resolve(screenshotDir, `PERMISSION_${step.id}.png`);
          const shot2 = path.resolve(screenshotDir, `PERMISSION_${tsForFile()}_${safeFilePart(step.id)}.png`);
          await session.screenshot(shot2, { fullPage: true }).catch(() => undefined);
          await fs.copyFile(shot2, shot).catch(() => undefined);
          await observe({
            kind: "run_error",
            stepId: step.id,
            stepType: step.type,
            message: `permission: insufficient_privileges (screenshot=${shot})`,
            screenshotPath: shot,
          });
          throw new Error(`permission: insufficient_privileges (screenshot=${shot})`);
        }
      }

      if (step.type === "goto") {
        const targetUrl = (step.urlFrom === "startUrl" || !step.url) ? workflow.startUrl : step.url;
        await session.goto(targetUrl, { waitUntil: step.waitUntil ?? "domcontentloaded" });
      } else if (step.type === "waitVisible") {
        const selector = getByDotPath(selectors, step.selectorKey);
        if (!selector) {
          throw new Error(`selectorKey_not_found: ${step.selectorKey}`);
        }
        await session.waitFor(selector as any, { timeoutMs: step.timeoutMs ?? 30_000, state: "visible" });
      } else if (step.type === "maybeFill") {
        const selector = getByDotPath(selectors, step.selectorKey);
        if (!selector) {
          throw new Error(`selectorKey_not_found: ${step.selectorKey}`);
        }
        const value = workflow.params[step.valueFromParam] ?? "";
        if (step.skipIfEmpty && !value.trim()) {
          logger.info(`step.skip ${step.id}: empty param ${step.valueFromParam}`);
        } else {
          await session.fill(selector as any, value);
        }
      } else if (step.type === "maybeClick") {
        const selector = getByDotPath(selectors, step.selectorKey);
        if (!selector) {
          throw new Error(`selectorKey_not_found: ${step.selectorKey}`);
        }
        const paramKey = step.skipIfParamEmpty;
        if (paramKey && !(workflow.params[paramKey] ?? "").trim()) {
          logger.info(`step.skip ${step.id}: empty param ${paramKey}`);
        } else {
          await session.click(selector as any);
        }
      } else if (step.type === "waitAny") {
        const selector = getByDotPath(selectors, step.selectorKey);
        if (!selector) {
          throw new Error(`selectorKey_not_found: ${step.selectorKey}`);
        }
        await session.waitFor(selector as any, { timeoutMs: step.timeoutMs ?? 30_000, state: "visible" });
      } else if (step.type === "dumpTexts") {
        const selector = getByDotPath(selectors, step.selectorKey);
        if (!selector) {
          throw new Error(`selectorKey_not_found: ${step.selectorKey}`);
        }
        const filePath = path.resolve(outputDir, step.outputFile);
        const texts = await session.allTextContents(selector as any, { timeoutMs: 1500 });
        await fs.writeFile(
          filePath,
          JSON.stringify(
            {
              ts: new Date().toISOString(),
              runId,
              workflowId: workflow.id,
              stepId: step.id,
              url: session.url(),
              title: await session.title().catch(() => ""),
              rowCount: texts.length,
              rows: texts.map((t) => ({ text: t })),
            },
            null,
            2,
          ) + "\n",
          "utf8",
        );
        logger.info(`dumped=${filePath}`);
      } else if (step.type === "highRiskFill") {
        const selector = getByDotPath(selectors, step.selectorKey);
        if (!selector) {
          throw new Error(`selectorKey_not_found: ${step.selectorKey}`);
        }

        const allowed = envFlag(step.allowEnv, false);
        if (step.blockedByDefault && !allowed) {
          const shot = path.resolve(screenshotDir, `BLOCKED_${step.id}.png`);
          const shot2 = path.resolve(screenshotDir, `BLOCKED_${tsForFile()}_${safeFilePart(step.id)}.png`);
          await session.screenshot(shot2, { fullPage: true }).catch(() => undefined);
          await fs.copyFile(shot2, shot).catch(() => undefined);
          await observe({
            kind: "blocked",
            stepId: step.id,
            kind: "blocked",
            stepId: step.id,
            stepType: step.type,
            message: `blocked_action: requires env ${step.allowEnv}=true`,
            screenshotPath: shot,
          });
          logger.warn(`blocked_action: ${step.id} requires env ${step.allowEnv}=true`);
          logger.warn(`screenshot=${shot}`);
          break;
        }

        const value = workflow.params[step.valueFromParam] ?? "";
        await session.fill(selector as any, value);
      } else if (step.type === "highRiskClick") {
        const selector = getByDotPath(selectors, step.selectorKey);
        if (!selector) {
          throw new Error(`selectorKey_not_found: ${step.selectorKey}`);
        }

        const allowed = envFlag(step.allowEnv, false);
        if (step.blockedByDefault && !allowed) {
          const shot = path.resolve(screenshotDir, `BLOCKED_${step.id}.png`);
          await session.screenshot(shot, { fullPage: true });
          await observe({
            kind: "blocked",
            stepId: step.id,
            stepType: step.type,
            message: `blocked_action: requires env ${step.allowEnv}=true`,
            screenshotPath: shot,
          });
          logger.warn(`blocked_action: ${step.id} requires env ${step.allowEnv}=true`);
          logger.warn(`screenshot=${shot}`);
          break;
        }

        await session.click(selector as any);
      } else {
        const neverType: never = step;
        throw new Error(`unsupported_step: ${(neverType as any).type}`);
      }

      const loginIndicators = getByDotPath(selectors, "common.loginIndicators");
      const permissionIndicators = getByDotPath(selectors, "common.permissionIndicators");
      if (loginIndicators) {
        const onLogin = await session.isVisible(loginIndicators as any, { timeoutMs: 800 });
        if (onLogin) {
          await waitForManualLoginIfEnabled({
            enabled: envFlag("ALLOW_INTERACTIVE_LOGIN", false),
            session,
            storageStatePath,
            loginIndicators: loginIndicators as any,
            readySelectors: [
              getByDotPath(selectors, "sellerHome.root") as any,
              getByDotPath(selectors, "sellerProducts.root") as any,
            ],
            screenshotDir,
            stepId: step.id,
            observe,
            stepType: step.type,
          });

          const stillOnLogin = await session.isVisible(loginIndicators as any, { timeoutMs: 800 });
          if (stillOnLogin) {
            const shot = path.resolve(screenshotDir, `LOGIN_DETECTED_${step.id}.png`);
            await session.screenshot(shot, { fullPage: true });
            await observe({
              kind: "login_detected",
              stepId: step.id,
              stepType: step.type,
              message: "login_required: redirected or login UI detected",
              screenshotPath: shot,
            });
            throw new Error(`login_required: redirected or login UI detected (screenshot=${shot})`);
          }
        }
      }

      logger.info(`step.done ${step.id}`);
      await observe({ kind: "step_after", stepId: step.id, stepType: step.type });
    }

    if (workflow.id.includes("exposure")) {
      const out = await buildExposureStructured({ demoRoot, outputDir, runId, workflowId: workflow.id }).catch(() => null);
      if (out) {
        logger.info(`structured=${out}`);
      }
    }

    logger.info(`final.url=${session.url()}`);
    logger.info(`final.title=${await session.title()}`);
    await observe({ kind: "run_end" });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const shot = path.resolve(screenshotDir, "ERROR.png");
    const shot2 = path.resolve(screenshotDir, `ERROR_${tsForFile()}_${safeFilePart(message)}.png`);
    await session.screenshot(shot2, { fullPage: true }).catch(() => undefined);
    await fs.copyFile(shot2, shot).catch(() => undefined);
    await observations
      .push({
        ts: new Date().toISOString(),
        runId,
        workflowId: workflow.id,
        platform: workflow.platform,
        kind: "run_error",
        url: session.url(),
        title: await session.title().catch(() => ""),
        message,
        screenshotPath: shot,
      });
    logger.error(`run_failed: ${message}`);
    logger.error(`screenshot=${shot}`);
    process.exitCode = 1;
  } finally {
    await session.close().catch(() => undefined);
    await logger.flush();
    await observations.flush().catch(() => undefined);
  }
}

main().catch((error) => {
  const message =
    error instanceof Error ? error.stack ?? error.message ?? "unknown_error" : error == null ? "unknown_error" : String(error);
  console.error(message || "unknown_error");
  process.exitCode = 1;
});

