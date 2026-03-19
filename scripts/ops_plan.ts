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

async function findLatestDir(dirPath: string, prefix: string): Promise<string | null> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => []);
  const candidates: { full: string; mtimeMs: number }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    if (!entry.name.startsWith(prefix)) {
      continue;
    }
    const full = path.resolve(dirPath, entry.name);
    const stat = await fs.stat(full).catch(() => null);
    if (!stat) {
      continue;
    }
    candidates.push({ full, mtimeMs: stat.mtimeMs });
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.full ?? null;
}

function nowIso() {
  return new Date().toISOString();
}

function num(v: any): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

async function main() {
  const args = parseArgs(process.argv);
  const workflowId = (args.workflowId ?? "alibaba_seller_exposure_v1").trim();
  const demoRoot = path.resolve(process.cwd(), "demo", "browser-first-coding-team");
  const specPath = path.resolve(demoRoot, "specs", "exposure.json");
  const spec = JSON.parse(await fs.readFile(specPath, "utf8")) as any;
  const structuredOutput = String(spec?.extract?.structuredOutput ?? "exposure.structured.json");
  const planOutput = String(spec?.planning?.planOutput ?? "ops.plan.json");
  const thresholds = spec?.planning?.thresholds ?? {};
  const minImpressions = Number(thresholds?.minImpressions ?? 1000);
  const ctrLow = Number(thresholds?.ctrLow ?? 0.01);

  const outputsDir = path.resolve(demoRoot, "artifacts", "outputs");
  const outputDir =
    args.outputDir?.trim() ? path.resolve(args.outputDir.trim()) : await findLatestDir(outputsDir, `demo-${workflowId}-`);
  if (!outputDir) {
    throw new Error("missing_output_dir");
  }

  const runId = path.basename(outputDir);
  const structuredPath = path.resolve(outputDir, structuredOutput);
  const structured = JSON.parse(await fs.readFile(structuredPath, "utf8")) as any;
  const fields = (structured?.fields ?? {}) as Record<string, number | null>;
  const derived = (structured?.derived ?? {}) as Record<string, number | null>;
  const quality = structured?.quality ?? {};

  const impressions = num(fields.impressions);
  const clicks = num(fields.clicks);
  const ctr = num(derived.ctr);

  const recommendations: string[] = [];
  const actions: any[] = [];

  const hasAnyField = Object.values(fields).some((v) => typeof v === "number" && Number.isFinite(v));
  const cardsRowCount = Number(quality?.cardsRowCount ?? 0);
  const rowsRowCount = Number(quality?.rowsRowCount ?? 0);
  const missingKeys = Array.isArray(quality?.missingKeys) ? quality.missingKeys.map((x: any) => String(x ?? "")).filter(Boolean) : [];
  if (!hasAnyField && (cardsRowCount === 0 || missingKeys.length > 0)) {
    recommendations.push("曝光核心指标字段为空：优先校准 sellerExposure.cards 选择器，确保抓到指标卡片文本");
    actions.push({
      id: "suggest_fix_selectors",
      type: "run_autopilot",
      workflowId,
      approvalRequired: false,
    });
  }

  if (impressions != null && impressions >= minImpressions && (ctr == null || ctr < ctrLow)) {
    for (const msg of (spec?.planning?.recommendations?.ctrLow ?? []) as any[]) {
      const s = String(msg ?? "").trim();
      if (s) {
        recommendations.push(s);
      }
    }
    actions.push({
      id: "suggest_campaigns",
      type: "run_workflow_readonly",
      workflowId: "alibaba_seller_campaigns_v1",
      reason: "ctr_low",
      approvalRequired: false,
    });
    actions.push({
      id: "suggest_pricing_review",
      type: "propose_write_action",
      workflowId: "alibaba_seller_pricing_v1",
      envGate: "ALLOW_PRICE_UPDATE",
      approvalRequired: true,
      params: {
        productKeyword: "",
        priceValue: "",
      },
      reason: "ctr_low",
    });
  }

  const plan = {
    ts: nowIso(),
    planId: `plan-${runId}-${Date.now()}`,
    workflowId,
    source: {
      runId,
      structuredPath,
    },
    kpis: {
      impressions,
      clicks,
      ctr,
      fields,
      derived,
      quality,
    },
    recommendations,
    actions,
    approval: {
      status: "draft",
      approvedBy: null,
      approvedAt: null,
    },
  };

  const outPath = path.resolve(outputDir, planOutput);
  await fs.writeFile(outPath, JSON.stringify(plan, null, 2) + "\n", "utf8");
  process.stdout.write(`${outPath}\n`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(message + "\n");
  process.exitCode = 1;
});
