import { setTimeout as delay } from "node:timers/promises";
import { promises as fs } from "node:fs";
import path from "node:path";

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

function envValue(name: string): string | undefined {
  const v = process.env[name];
  return v?.trim() ? v.trim() : undefined;
}

function setEnvIfMissing(key: string, value: string) {
  if (process.env[key] !== undefined) {
    return;
  }
  process.env[key] = value;
}

async function loadEnvFile(filePath: string) {
  const content = await fs.readFile(filePath, "utf8").catch(() => "");
  if (!content.trim()) {
    return;
  }

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!key) {
      continue;
    }
    setEnvIfMissing(key, value);
  }
}

function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

function stripMinimaxThinking(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>\s*/gi, "").trim();
}

async function findLatestFile(dirPath: string): Promise<string | null> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => []);
  const candidates: { filePath: string; mtimeMs: number }[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    const filePath = path.resolve(dirPath, entry.name);
    const stat = await fs.stat(filePath).catch(() => null);
    if (!stat) {
      continue;
    }
    candidates.push({ filePath, mtimeMs: stat.mtimeMs });
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.filePath ?? null;
}

async function buildAlibabaDiagnosisPrompt(): Promise<string> {
  const demoRoot = path.resolve(process.cwd(), "demo", "browser-first-coding-team");
  const runLogPath = path.resolve(demoRoot, "run_log.txt");
  const obsDir = path.resolve(demoRoot, "artifacts", "observations");
  const latestObsPath = await findLatestFile(obsDir);
  const runLog = await fs.readFile(runLogPath, "utf8").catch(() => "");
  const observations = latestObsPath ? await fs.readFile(latestObsPath, "utf8").catch(() => "") : "";

  return [
    "你是 Browser-first 自动化的诊断与修复助手。你只能基于提供的日志与 observation 进行分析，不允许臆测页面细节。",
    "请只输出 JSON（不要输出任何多余文字）。JSON schema：",
    "{",
    '  "ok": true,',
    '  "category": "login_required|selector_timeout|permission|blocked_action|network_guard|unknown",',
    '  "confidence": 0.0,',
    '  "summary": "",',
    '  "evidence": {"runLogClues": [], "observationClues": []},',
    '  "suggestedFixes": [',
    '    {"type":"edit_selectors","file":"demo/browser-first-coding-team/selectors.json","instructions":"","risk":"low"},',
    '    {"type":"edit_workflow","file":"demo/browser-first-coding-team/workflows/alibaba_seller_export.workflow.json","instructions":"","risk":"low"},',
    '    {"type":"run_command","command":"","risk":"low"}',
    "  ],",
    '  "riskReview": {"highRiskActionsBlocked": true, "notes": []}',
    "}",
    "",
    "以下是 run_log.txt（可能截断）：",
    runLog.slice(0, 6000),
    "",
    "以下是最新 observations JSON（可能截断）：",
    observations.slice(0, 12000),
  ].join("\n");
}

async function findLatestObservationForWorkflow(demoRoot: string, workflowId: string): Promise<string | null> {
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

async function buildAlibabaPlanFixPrompt(workflowId: string): Promise<string> {
  const demoRoot = path.resolve(process.cwd(), "demo", "browser-first-coding-team");
  const workflowMapPath = path.resolve(demoRoot, "workflow_map.json");
  const workflowMap = JSON.parse(await fs.readFile(workflowMapPath, "utf8")) as Record<string, string>;
  const workflowRel = workflowMap[workflowId];
  if (!workflowRel) {
    throw new Error(`unknown_workflow: ${workflowId}`);
  }

  const workflowPath = path.resolve(demoRoot, workflowRel);
  const selectorsPath = path.resolve(demoRoot, "selectors.json");
  const workflowObj = JSON.parse(await fs.readFile(workflowPath, "utf8")) as any;
  const selectorsObj = JSON.parse(await fs.readFile(selectorsPath, "utf8")) as any;

  const steps = Array.isArray(workflowObj?.steps) ? workflowObj.steps : [];
  const selectorKeys = Array.from(
    new Set(
      steps
        .map((s: any) => s?.selectorKey)
        .filter((x: any) => typeof x === "string" && x.length > 0),
    ),
  );
  const workflowSlim = {
    id: workflowObj?.id ?? workflowId,
    name: workflowObj?.name ?? "",
    startUrl: workflowObj?.startUrl ?? "",
    steps: steps.map((s: any) => ({
      id: s?.id ?? "",
      type: s?.type ?? "",
      selectorKey: s?.selectorKey,
      timeoutMs: s?.timeoutMs,
      urlFrom: s?.urlFrom,
      url: s?.url,
      valueFromParam: s?.valueFromParam,
      skipIfEmpty: s?.skipIfEmpty,
      skipIfParamEmpty: s?.skipIfParamEmpty,
    })),
  };
  const selectorsSlim: Record<string, unknown> = {};
  for (const key of selectorKeys) {
    selectorsSlim[key] = getByDotPath(selectorsObj, key);
  }

  const runLogPath = path.resolve(demoRoot, "run_log.txt");
  const runLog = await fs.readFile(runLogPath, "utf8").catch(() => "");

  const obsPath = await findLatestObservationForWorkflow(demoRoot, workflowId);
  const observationsRaw = obsPath ? await fs.readFile(obsPath, "utf8").catch(() => "") : "";

  let screenshotPaths: string[] = [];
  try {
    const parsed = JSON.parse(observationsRaw) as any[];
    screenshotPaths = Array.from(
      new Set(
        parsed
          .map((x) => x?.screenshotPath)
          .filter((x) => typeof x === "string" && x.length > 0),
      ),
    );
  } catch {
    screenshotPaths = [];
  }

  const allowedFiles = [
    "demo/browser-first-coding-team/selectors.json",
    `demo/browser-first-coding-team/${workflowRel.replace(/^\.\//, "")}`,
  ];

  const userDirective =
    typeof (globalThis as any).__LLM_DIRECTIVE__ === "string" ? String((globalThis as any).__LLM_DIRECTIVE__) : "";

  return [
    "你是 Browser-first 自动化的修复规划助手。你的目标：让 workflow 在不增加高风险动作的前提下更稳定跑通。",
    "你只能基于下面提供的 run_log、observations、workflowSlim、selectorsSlim 做判断；不要臆测页面 HTML。",
    "重要限制：你只能提出对 allowlist 文件的修改；其它任何文件都不允许修改。",
    `allowlist=${JSON.stringify(allowedFiles)}`,
    userDirective.trim() ? `用户指令：\n${userDirective.trim()}` : "",
    "",
    "请只输出 JSON（不要输出任何多余文字）。JSON schema：",
    "{",
    '  "ok": true,',
    '  "workflowId": "",',
    '  "category": "login_required|selector_timeout|permission|blocked_action|network_guard|unknown",',
    '  "confidence": 0.0,',
    '  "summary": "",',
    '  "patches": [',
    "    {",
    '      "file": "demo/browser-first-coding-team/selectors.json|demo/browser-first-coding-team/workflows/xxx.workflow.json",',
    '      "op": "selectors_append|selectors_prepend|workflow_set_step_timeout|workflow_set_step_url|workflow_set_step_selectorKey",',
    '      "path": "dot.path.for.selectors",',
    '      "value": "string|number",',
    '      "stepId": "string"',
    "    }",
    "  ],",
    '  "notes": []',
    "}",
    "",
    "强约束：",
    "- selectors_append/selectors_prepend 只能作用于 selectorsSlim 中出现且为数组的路径。",
    "- selectors_append/selectors_prepend 的 value 必须是字符串选择器（不能是对象/数组/JSON）。",
    "- 不允许新增 selectors 的顶层结构键（例如不要新增 sellerLogin）。",
    "",
    "workflowSlim：",
    JSON.stringify(workflowSlim, null, 2),
    "",
    "selectorsSlim：",
    JSON.stringify(selectorsSlim, null, 2),
    "",
    "run_log.txt（可能截断）：",
    runLog.slice(0, 6000),
    "",
    "observations（可能截断）：",
    observationsRaw.slice(0, 12000),
    "",
    "screenshotPaths：",
    screenshotPaths.slice(0, 10).join("\n"),
  ].join("\n");
}

async function main() {
  const args = parseArgs(process.argv);
  const provider = (args.provider ?? envValue("TRAE_PROVIDER") ?? "minimax").trim();

  const envCandidates = [
    path.resolve(process.cwd(), ".env"),
    path.resolve(process.cwd(), "Browser-first-Coding-Team", ".env"),
  ];
  for (const candidate of envCandidates) {
    await loadEnvFile(candidate);
  }

  const baseUrl =
    provider === "minimax"
      ? envValue("MINIMAX_BASE_URL") ?? "https://api.minimaxi.com/v1"
      : envValue("OPENAI_BASE_URL") ?? "https://api.openai.com/v1";
  const groupId = args.groupId ?? envValue("MINIMAX_GROUP_ID") ?? undefined;
  const apiKeyFromMinimax = envValue("MINIMAX_API_KEY");
  const apiKeyFromOpenAI = envValue("OPENAI_API_KEY");
  const apiKey = provider === "minimax" ? apiKeyFromMinimax : apiKeyFromOpenAI;
  const apiKeySource =
    provider === "minimax"
      ? apiKeyFromMinimax
        ? "MINIMAX_API_KEY"
        : "none"
      : apiKeyFromOpenAI
        ? "OPENAI_API_KEY"
        : "none";
  const model = envValue("MINIMAX_DEFAULT_MODEL") ?? envValue("OPENAI_MODEL") ?? "MiniMax-M2.5";

  if (!apiKey) {
    process.stderr.write("missing_api_key: set MINIMAX_API_KEY (or OPENAI_API_KEY)\n");
    process.exitCode = 2;
    return;
  }

  const directiveFile = (args.directiveFile ?? "").trim();
  const directiveTextFromFile = directiveFile ? await fs.readFile(path.resolve(directiveFile), "utf8").catch(() => "") : "";
  const directiveText = ((args.directive ?? "") + "\n" + directiveTextFromFile).trim();
  (globalThis as any).__LLM_DIRECTIVE__ = directiveText;

  const prompt =
    args.planFix === "true"
      ? await buildAlibabaPlanFixPrompt(args.workflowId ?? "alibaba_seller_orders_v1")
      : args.diagnoseAlibaba === "true"
        ? await buildAlibabaDiagnosisPrompt()
        : (args.prompt ?? "");
  const finalPrompt =
    prompt.trim() ||
    '请只输出 JSON：{"ok":true,"provider":"minimax","model":"...","note":"..."}，不要输出多余文字。';

  const url = `${normalizeBaseUrl(baseUrl)}/chat/completions`;
  const startedAt = Date.now();

  const body: any = {
    model,
    temperature: 0.2,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: "You are a careful assistant. Follow the output format strictly." },
      { role: "user", content: finalPrompt },
    ],
  };
  if (provider === "minimax") {
    body.reasoning_split = true;
  }

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      ...(groupId ? { "X-MINIMAX-GROUP-ID": groupId, "X-Group-Id": groupId } : {}),
    },
    body: JSON.stringify(body),
  });

  const latencyMs = Date.now() - startedAt;
  const text = await response.text();
  if (!response.ok) {
    process.stderr.write(`provider=${provider}\n`);
    process.stderr.write(`baseUrl=${normalizeBaseUrl(baseUrl)}\n`);
    process.stderr.write(`model=${model}\n`);
    process.stderr.write(`apiKeySource=${apiKeySource}\n`);
    process.stderr.write(`apiKeyLength=${apiKey.length}\n`);
    process.stderr.write(`groupIdProvided=${groupId ? "true" : "false"}\n`);
    process.stderr.write(`http_error: ${response.status}\n`);
    process.stderr.write(text.slice(0, 2000) + "\n");
    process.exitCode = 1;
    return;
  }

  const payload = JSON.parse(text) as any;
  const content = payload?.choices?.[0]?.message?.content;
  if (!content) {
    process.stderr.write("bad_response: missing choices[0].message.content\n");
    process.exitCode = 1;
    return;
  }

  const normalized = stripMinimaxThinking(String(content)).replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
  let parsed: any;
  try {
    parsed = JSON.parse(normalized);
  } catch (error) {
    process.stderr.write("bad_response: message.content is not valid JSON\n");
    process.stderr.write(`provider=${provider}\n`);
    process.stderr.write(`baseUrl=${normalizeBaseUrl(baseUrl)}\n`);
    process.stderr.write(`model=${model}\n`);
    process.stderr.write(`apiKeySource=${apiKeySource}\n`);
    process.stderr.write(`groupIdProvided=${groupId ? "true" : "false"}\n`);
    process.stderr.write(`contentSnippet=${normalized.slice(0, 800)}\n`);
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
    return;
  }

  process.stdout.write(`provider=${provider}\n`);
  process.stdout.write(`baseUrl=${normalizeBaseUrl(baseUrl)}\n`);
  process.stdout.write(`model=${model}\n`);
  process.stdout.write(`apiKeySource=${apiKeySource}\n`);
  process.stdout.write(`apiKeyLength=${apiKey.length}\n`);
  process.stdout.write(`groupIdProvided=${groupId ? "true" : "false"}\n`);
  process.stdout.write(`latencyMs=${latencyMs}\n`);
  process.stdout.write(JSON.stringify(parsed, null, 2) + "\n");

  await delay(0);
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(message + "\n");
  process.exitCode = 1;
});
