import { spawnSync } from "node:child_process";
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

function extractFirstJsonObject(text: string): any {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) {
    throw new Error("no_json_found");
  }
  const slice = text.slice(start, end + 1);
  return JSON.parse(slice);
}

async function readJsonFile(filePath: string): Promise<any> {
  const content = await fs.readFile(filePath, "utf8");
  return JSON.parse(content);
}

async function writeJsonFile(filePath: string, value: any): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function setByDotPath(root: any, dotPath: string, updater: (current: any) => any): void {
  const parts = dotPath.split(".").filter(Boolean);
  let cur = root;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const p = parts[i]!;
    if (!cur[p] || typeof cur[p] !== "object") {
      cur[p] = {};
    }
    cur = cur[p];
  }
  const last = parts[parts.length - 1]!;
  cur[last] = updater(cur[last]);
}

function normalizeSelectorValue(v: unknown): string | null {
  if (typeof v !== "string") {
    return null;
  }
  const s = v.trim();
  return s ? s : null;
}

async function applyPatches(plan: any, demoRoot: string): Promise<{ applied: number; ignored: number; details: any[] }> {
  const details: any[] = [];
  const selectorsPath = path.resolve(demoRoot, "selectors.json");
  const workflowMapPath = path.resolve(demoRoot, "workflow_map.json");
  const workflowMap = await readJsonFile(workflowMapPath);
  const workflowRel = workflowMap[String(plan.workflowId ?? "")] ?? null;
  const workflowPath = workflowRel ? path.resolve(demoRoot, String(workflowRel)) : null;

  const allowlist = new Set<string>([
    path.resolve(selectorsPath),
    ...(workflowPath ? [path.resolve(workflowPath)] : []),
  ]);

  let selectorsJson: any | null = null;
  let workflowJson: any | null = null;
  let selectorsDirty = false;
  let workflowDirty = false;

  const patches = Array.isArray(plan.patches) ? plan.patches : [];
  let applied = 0;
  let ignored = 0;

  for (const patch of patches) {
    const file = typeof patch?.file === "string" ? patch.file : "";
    const resolvedFile = file ? path.resolve(process.cwd(), file) : "";
    if (!resolvedFile || !allowlist.has(resolvedFile)) {
      ignored += 1;
      details.push({ patch, status: "ignored", reason: "file_not_allowed" });
      continue;
    }

    const op = String(patch.op ?? "");
    if (resolvedFile === path.resolve(selectorsPath)) {
      if (!selectorsJson) {
        selectorsJson = await readJsonFile(selectorsPath);
      }
      const dotPath = String(patch.path ?? "");
      const value = normalizeSelectorValue(patch.value);
      if (!dotPath || !value) {
        ignored += 1;
        details.push({ patch, status: "ignored", reason: "bad_selector_patch" });
        continue;
      }

      if (op !== "selectors_append" && op !== "selectors_prepend") {
        ignored += 1;
        details.push({ patch, status: "ignored", reason: "unsupported_selector_op" });
        continue;
      }

      setByDotPath(selectorsJson, dotPath, (cur) => {
        const current = Array.isArray(cur) ? cur.filter((x) => typeof x === "string") : typeof cur === "string" ? [cur] : [];
        const withoutDup = current.filter((x) => x !== value);
        return op === "selectors_prepend" ? [value, ...withoutDup] : [...withoutDup, value];
      });
      selectorsDirty = true;
      applied += 1;
      details.push({ patch, status: "applied" });
      continue;
    }

    if (workflowPath && resolvedFile === path.resolve(workflowPath)) {
      if (!workflowJson) {
        workflowJson = await readJsonFile(workflowPath);
      }
      const stepId = String(patch.stepId ?? "");
      const steps = Array.isArray(workflowJson?.steps) ? workflowJson.steps : [];
      const step = steps.find((s: any) => s && String(s.id ?? "") === stepId);
      if (!step) {
        ignored += 1;
        details.push({ patch, status: "ignored", reason: "step_not_found" });
        continue;
      }

      if (op === "workflow_set_step_timeout") {
        const v = Number(patch.value);
        if (!Number.isFinite(v) || v <= 0) {
          ignored += 1;
          details.push({ patch, status: "ignored", reason: "bad_timeout_value" });
          continue;
        }
        step.timeoutMs = v;
        workflowDirty = true;
        applied += 1;
        details.push({ patch, status: "applied" });
        continue;
      }

      if (op === "workflow_set_step_url") {
        const v = normalizeSelectorValue(patch.value);
        if (!v) {
          ignored += 1;
          details.push({ patch, status: "ignored", reason: "bad_url_value" });
          continue;
        }
        step.url = v;
        workflowDirty = true;
        applied += 1;
        details.push({ patch, status: "applied" });
        continue;
      }

      if (op === "workflow_set_step_selectorKey") {
        const v = normalizeSelectorValue(patch.value);
        if (!v) {
          ignored += 1;
          details.push({ patch, status: "ignored", reason: "bad_selectorKey_value" });
          continue;
        }
        step.selectorKey = v;
        workflowDirty = true;
        applied += 1;
        details.push({ patch, status: "applied" });
        continue;
      }

      ignored += 1;
      details.push({ patch, status: "ignored", reason: "unsupported_workflow_op" });
      continue;
    }
  }

  if (selectorsDirty && selectorsJson) {
    await writeJsonFile(selectorsPath, selectorsJson);
  }
  if (workflowDirty && workflowJson && workflowPath) {
    await writeJsonFile(workflowPath, workflowJson);
  }

  return { applied, ignored, details };
}

function runTsk(command: string, args: string[], env: Record<string, string | undefined>): { code: number; stdout: string; stderr: string } {
  const result = spawnSync(command, args, {
    cwd: process.cwd(),
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
  return {
    code: typeof result.status === "number" ? result.status : 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

async function main() {
  const args = parseArgs(process.argv);
  const workflowId = args.workflow ?? "alibaba_seller_orders_v1";
  const maxIters = Math.max(1, Math.min(5, Number(args.maxIters ?? 3)));
  const allowInteractiveLogin = args.allowInteractiveLogin !== "false";
  const headless = args.headless !== "false";
  const demoRoot = path.resolve(process.cwd(), "demo", "browser-first-coding-team");
  const artifactsDir = path.resolve(demoRoot, "artifacts");
  const defaultSpecPath = path.resolve(demoRoot, "specs", "exposure.json");
  const defaultDirectiveName =
    workflowId.includes("exposure")
      ? "exposure.md"
      : workflowId.includes("inventory")
        ? "inventory.md"
        : workflowId.includes("pricing")
          ? "pricing.md"
          : workflowId.includes("campaign")
            ? "campaigns.md"
            : workflowId.includes("publish")
              ? "publish.md"
              : "orders.md";
  const defaultDirectivePath = path.resolve(demoRoot, "directives", defaultDirectiveName);
  const specPreferred = workflowId.includes("exposure") && (await fs.stat(defaultSpecPath).catch(() => null));
  const defaultDirectiveOrSpecPath = specPreferred ? defaultSpecPath : defaultDirectivePath;
  const directiveFile = (args.directiveFile ?? "").trim() ? path.resolve(String(args.directiveFile).trim()) : defaultDirectiveOrSpecPath;
  const directiveText = (args.directive ?? "").trim();

  for (let i = 1; i <= maxIters; i += 1) {
    const run = runTsk(
      "npx",
      ["tsx", "demo/browser-first-coding-team/automation_script.ts", "--workflow", workflowId],
      {
        USE_PERSISTENT_PROFILE: "true",
        PLAYWRIGHT_HEADLESS: headless ? "true" : "false",
      },
    );

    if (run.code === 0) {
      process.stdout.write(`ok: workflow_succeeded (iter=${i})\n`);
      return;
    }

    const runLog = await fs.readFile(path.resolve(demoRoot, "run_log.txt"), "utf8").catch(() => "");
    const isLogin = /login_required/i.test(runLog);
    if (isLogin) {
      if (!allowInteractiveLogin) {
        process.stderr.write("need_manual_login\n");
        process.exitCode = 2;
        return;
      }
      process.stdout.write("need_manual_login: start interactive run...\n");
      const interactive = runTsk(
        "npx",
        ["tsx", "demo/browser-first-coding-team/automation_script.ts", "--workflow", workflowId],
        {
          USE_PERSISTENT_PROFILE: "true",
          ALLOW_INTERACTIVE_LOGIN: "true",
          PLAYWRIGHT_HEADLESS: "false",
        },
      );
      if (interactive.code === 0) {
        process.stdout.write("ok: workflow_succeeded (interactive)\n");
        return;
      }
      process.stderr.write(interactive.stderr || "interactive_failed\n");
      process.exitCode = 2;
      return;
    }

    const plan = runTsk(
      "npx",
      [
        "tsx",
        "scripts/llm_smoke_openai_compatible.ts",
        "--provider",
        "minimax",
        "--planFix",
        "true",
        "--workflowId",
        workflowId,
        ...(directiveText ? ["--directive", directiveText] : []),
        ...(directiveFile ? ["--directiveFile", directiveFile] : []),
      ],
      {},
    );
    const planJson = extractFirstJsonObject(plan.stdout + "\n" + plan.stderr);
    const patchResult = await applyPatches(planJson, demoRoot);

    const outPath = path.resolve(artifactsDir, "outputs", `autopilot-${Date.now()}.json`);
    await writeJsonFile(outPath, {
      ts: new Date().toISOString(),
      workflowId,
      iter: i,
      runLogSnippet: runLog.slice(-2000),
      plan: planJson,
      patchResult,
    });
    process.stdout.write(`autopilot_report=${outPath}\n`);

    if (patchResult.applied === 0) {
      process.stderr.write("no_patches_applied\n");
      process.exitCode = 1;
      return;
    }
  }

  process.stderr.write("max_iters_reached\n");
  process.exitCode = 1;
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write((message || "autopilot_failed") + "\n");
  process.exitCode = 1;
});
