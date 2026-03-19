import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

function extractBalancedJsonObject(s: string): string | null {
  const start = s.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < s.length; i += 1) {
    const ch = s[i]!;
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

async function ensureDir(p: string) {
  await fs.mkdir(p, { recursive: true });
}

function repoRootDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

function demoRootDir(): string {
  return path.resolve(repoRootDir(), "demo", "browser-first-coding-team");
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

function safeWorkflowId(raw: string): string {
  const s = raw.trim().replace(/\s+/g, "_").replace(/[^a-zA-Z0-9_-]/g, "_");
  const normalized = s.replace(/_+/g, "_").replace(/^_+|_+$/g, "");
  return normalized || `generated_${Date.now()}`;
}

async function uniqueWorkflowId(workflowMapPath: string, desiredId: string): Promise<string> {
  const map = (JSON.parse(await fs.readFile(workflowMapPath, "utf8")) as any) ?? {};
  const existing = new Set(Object.keys(map));
  if (!existing.has(desiredId)) {
    return desiredId;
  }
  for (let i = 2; i <= 99; i += 1) {
    const candidate = `${desiredId}_v${i}`;
    if (!existing.has(candidate)) {
      return candidate;
    }
  }
  return `${desiredId}_${Date.now()}`;
}

function buildPrompt(input: {
  goal: string;
  observation: any;
  workflowIdHint: string;
  platform: string;
}): string {
  const obs = input.observation ?? {};
  const events = Array.isArray(obs.events) ? obs.events : [];
  const snapshots = Array.isArray(obs.snapshots) ? obs.snapshots : [];
  const eventsSlim = events.slice(-220).map((e: any) => ({
    ts: e?.ts ?? "",
    kind: e?.kind ?? "",
    event: e?.event ?? "",
    key: e?.key ?? undefined,
    url: e?.url ?? undefined,
    title: e?.title ?? undefined,
    element: e?.element
      ? {
          tag: e.element.tag,
          role: e.element.role,
          ariaLabel: e.element.ariaLabel,
          placeholder: e.element.placeholder,
          name: e.element.name,
          type: e.element.type,
          href: e.element.href,
          text: e.element.text,
          selectorCandidates: Array.isArray(e.element.selectorCandidates) ? e.element.selectorCandidates.slice(0, 8) : [],
        }
      : null,
  }));
  const snapshotsSlim = snapshots.slice(-6).map((s: any) => ({
    ts: s?.ts ?? "",
    url: s?.url ?? "",
    title: s?.title ?? "",
    links: Array.isArray(s?.links) ? s.links.slice(0, 12) : [],
    buttons: Array.isArray(s?.buttons) ? s.buttons.slice(0, 12) : [],
    inputs: Array.isArray(s?.inputs) ? s.inputs.slice(0, 12) : [],
    tables: Array.isArray(s?.tables) ? s.tables.slice(0, 6) : [],
  }));

  return [
    "你是 Browser-first Coding Team 的 PM/Research/Coder/QA 合体。",
    "你的输入是一次“探索式浏览器观察”的结构化轨迹（用户在已登录后台里自由点击、输入、打开页面）。",
    "你的输出必须是：",
    "1) 一个 SOP（面向人类的操作说明，按步骤编号，包含前置条件/检查点/失败排查）",
    "2) 一个全新 workflow 模板（不是修补已有 workflow）",
    "3) 一个该 workflow 专属的 selectors 文件（不要复用全局 selectors.json）",
    "4) 一个风险提示与受控执行边界（哪些动作必须默认阻断，给出 env gate 名称建议）",
    "",
    "限制：",
    "- 只能基于提供的 observation（events/snapshots）推导，不允许臆测页面 HTML。",
    "- workflow steps 必须使用现有 runner 支持的 step 类型：goto/waitVisible/maybeFill/maybeClick/waitAny/dumpTexts/highRiskFill/highRiskClick。",
    "- 对任何可能产生写操作或不可逆操作的步骤，必须使用 highRiskClick/highRiskFill 并 blockedByDefault=true，并给出 allowEnv（例如 ALLOW_EXPORT/ALLOW_PRICE_UPDATE 等）。",
    "- SOP 必须明确哪些 env 需要打开才能执行高风险动作。",
    "",
    "请只输出 JSON（不要输出任何多余文字）。JSON schema：",
    "{",
    '  "ok": true,',
    '  "workflowId": "string",',
    '  "workflow": {',
    '    "id": "string",',
    '    "name": "string",',
    '    "platform": "string",',
    '    "startUrl": "string",',
    '    "selectorsRef": "./selectors/generated/<workflowId>.selectors.json",',
    '    "params": {"productKeyword": ""},',
    '    "steps": [ /* runner 支持的 steps */ ]',
    "  },",
    '  "selectors": { /* 该 workflow 专属 selectors JSON */ },',
    '  "delivery": {',
    '    "sopMarkdown": "string",',
    '    "riskJson": {',
    '      "riskPosture": "low|medium|high",',
    '      "defaults": {"readOnlyNetwork": true, "blockNonGetRequests": true, "highRiskActionsBlocked": true},',
    '      "blockedActions": [',
    '        {"action":"string","reason":"string","unblockBy":{"env":"string","value":"true"}}',
    "      ]",
    "    }",
    "  },",
    '  "notes": ["string"]',
    "}",
    "",
    `目标（goal）：${input.goal || "把一次探索轨迹转换成可运行的固定流程自动化交付物"}`,
    `workflowIdHint=${input.workflowIdHint}`,
    `platform=${input.platform}`,
    "",
    "observation.meta：",
    JSON.stringify(
      {
        runId: obs.runId ?? null,
        label: obs.label ?? null,
        startUrl: obs.startUrl ?? null,
        endUrl: obs.endUrl ?? null,
        tsStart: obs.tsStart ?? null,
        tsEnd: obs.tsEnd ?? null,
      },
      null,
      2,
    ),
    "",
    "eventsSlim（按时间顺序，可能截断）：",
    JSON.stringify(eventsSlim, null, 2),
    "",
    "snapshotsSlim（少量页面结构摘要，可能截断）：",
    JSON.stringify(snapshotsSlim, null, 2),
  ].join("\n");
}

async function callLlm(options: { provider: string; model: string; prompt: string }) {
  const provider = options.provider.trim().toLowerCase();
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

  const groupId = envValue("MINIMAX_GROUP_ID") ?? undefined;
  const apiKey = isOllama ? "" : isMinimax ? envValue("MINIMAX_API_KEY") : isDeepseek ? envValue("DEEPSEEK_API_KEY") : envValue("OPENAI_API_KEY");
  if (!isOllama && !apiKey) {
    throw new Error("missing_api_key");
  }

  const model = isOllama
    ? (options.model.trim() || envValue("OLLAMA_DEFAULT_MODEL") || "qwen2.5-coder:7b")
    : isMinimax
      ? (options.model.trim() || envValue("MINIMAX_DEFAULT_MODEL") || "MiniMax-M2.5")
      : isDeepseek
        ? (options.model.trim() || envValue("DEEPSEEK_DEFAULT_MODEL") || "deepseek-chat")
        : (options.model.trim() || envValue("OPENAI_DEFAULT_MODEL") || "gpt-4.1-mini");

  const url = isOllama ? `${normalizeBaseUrl(baseUrl)}/v1/chat/completions` : `${normalizeBaseUrl(baseUrl)}/chat/completions`;
  const body: any = {
    model,
    temperature: 0.2,
    messages: [
      { role: "system", content: "You are a careful assistant. Follow the output format strictly." },
      { role: "user", content: options.prompt },
    ],
  };
  if (!isOllama) {
    body.response_format = { type: "json_object" };
  }
  if (isMinimax) {
    body.reasoning_split = true;
  }

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(isOllama ? {} : { Authorization: `Bearer ${apiKey}` }),
      ...(isMinimax && groupId ? { "X-MINIMAX-GROUP-ID": groupId, "X-Group-Id": groupId } : {}),
    },
    body: JSON.stringify(body),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`http_error:${response.status}:${text.slice(0, 500)}`);
  }
  const payload = JSON.parse(text) as any;
  const content = payload?.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error("bad_response_missing_content");
  }
  const normalized = stripMinimaxThinking(String(content)).replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
  try {
    return JSON.parse(normalized);
  } catch (err) {
    const extracted = extractBalancedJsonObject(normalized);
    if (extracted) {
      return JSON.parse(extracted);
    }
    throw err;
  }
}

async function main() {
  const args = parseArgs(process.argv);
  const demoRoot = demoRootDir();
  const provider = (args.provider ?? envValue("TRAE_PROVIDER") ?? "minimax").trim();
  const model = String(args.model ?? "").trim();
  const goal = String(args.goal ?? "").trim();
  const platform = String(args.platform ?? "alibaba_seller_backend").trim() || "alibaba_seller_backend";
  const workflowIdHint = safeWorkflowId(String(args.workflowId ?? "alibaba_seller_generated_v1"));

  const envCandidates = [
    path.resolve(process.cwd(), ".env"),
    path.resolve(process.cwd(), "Browser-first-Coding-Team", ".env"),
    path.resolve(repoRootDir(), ".env"),
  ];
  for (const candidate of envCandidates) {
    await loadEnvFile(candidate);
  }

  const obsPathArg = String(args.observation ?? "").trim();
  const obsDir = path.resolve(demoRoot, "artifacts", "research", "observations");
  const obsPath = obsPathArg ? path.resolve(obsPathArg) : ((await findLatestFile(obsDir)) ?? "");
  if (!obsPath) {
    throw new Error("missing_observation");
  }
  const observation = JSON.parse(await fs.readFile(obsPath, "utf8")) as any;

  const prompt = buildPrompt({ goal, observation, workflowIdHint, platform });
  const result = await callLlm({ provider, model, prompt });
  if (!result?.ok) {
    throw new Error("llm_result_not_ok");
  }

  const workflowMapPath = path.resolve(demoRoot, "workflow_map.json");
  const finalWorkflowId = await uniqueWorkflowId(workflowMapPath, safeWorkflowId(String(result.workflowId ?? workflowIdHint)));

  const workflowObj = (result.workflow ?? {}) as any;
  workflowObj.id = finalWorkflowId;
  workflowObj.platform = String(workflowObj.platform ?? platform);
  workflowObj.selectorsRef = `./selectors/generated/${finalWorkflowId}.selectors.json`;

  const selectorsObj = (result.selectors ?? {}) as any;
  const delivery = (result.delivery ?? {}) as any;
  const sopMarkdown = String(delivery?.sopMarkdown ?? "").trim();
  const riskJson = (delivery?.riskJson ?? {}) as any;

  const workflowsDir = path.resolve(demoRoot, "workflows", "generated");
  const selectorsDir = path.resolve(demoRoot, "selectors", "generated");
  const deliveriesDir = path.resolve(demoRoot, "deliveries");
  await ensureDir(workflowsDir);
  await ensureDir(selectorsDir);
  await ensureDir(deliveriesDir);

  const workflowRel = `./workflows/generated/${finalWorkflowId}.workflow.json`;
  const selectorsRel = `./selectors/generated/${finalWorkflowId}.selectors.json`;
  const sopRel = `deliveries/${finalWorkflowId}.md`;
  const riskRel = `deliveries/${finalWorkflowId}.risk.json`;

  const workflowPath = path.resolve(demoRoot, "workflows", "generated", `${finalWorkflowId}.workflow.json`);
  const selectorsPath = path.resolve(demoRoot, "selectors", "generated", `${finalWorkflowId}.selectors.json`);
  const sopPath = path.resolve(demoRoot, "deliveries", `${finalWorkflowId}.md`);
  const riskPath = path.resolve(demoRoot, "deliveries", `${finalWorkflowId}.risk.json`);

  await fs.writeFile(workflowPath, JSON.stringify(workflowObj, null, 2) + "\n", "utf8");
  await fs.writeFile(selectorsPath, JSON.stringify(selectorsObj, null, 2) + "\n", "utf8");
  if (sopMarkdown) {
    await fs.writeFile(sopPath, sopMarkdown.endsWith("\n") ? sopMarkdown : sopMarkdown + "\n", "utf8");
  } else {
    await fs.writeFile(sopPath, `# ${finalWorkflowId}\n\n`, "utf8");
  }
  await fs.writeFile(riskPath, JSON.stringify(riskJson, null, 2) + "\n", "utf8");

  const workflowMap = JSON.parse(await fs.readFile(workflowMapPath, "utf8")) as Record<string, string>;
  workflowMap[finalWorkflowId] = workflowRel;
  await fs.writeFile(workflowMapPath, JSON.stringify(workflowMap, null, 2) + "\n", "utf8");

  process.stdout.write(
    JSON.stringify(
      {
        ok: true,
        ts: nowIso(),
        observationPath: obsPath,
        workflowId: finalWorkflowId,
        files: {
          workflow: { rel: workflowRel, abs: workflowPath },
          selectors: { rel: selectorsRel, abs: selectorsPath },
          sop: { rel: sopRel, abs: sopPath },
          risk: { rel: riskRel, abs: riskPath },
          workflowMap: { abs: workflowMapPath },
        },
      },
      null,
      2,
    ) + "\n",
  );
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write((message || "research_generate_failed") + "\n");
  process.exitCode = 1;
});
