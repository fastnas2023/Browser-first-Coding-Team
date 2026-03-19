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

function envFlag(name: string): boolean {
  const raw = process.env[name];
  if (!raw) {
    return false;
  }
  return ["1", "true", "yes", "on"].includes(raw.toLowerCase());
}

function runCmd(args: string[], env: Record<string, string | undefined>): { code: number; out: string } {
  const result = spawnSync("npx", args, {
    cwd: process.cwd(),
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
  const code = typeof result.status === "number" ? result.status : 1;
  const out = String(result.stdout ?? "") + "\n" + String(result.stderr ?? "");
  return { code, out };
}

async function main() {
  const args = parseArgs(process.argv);
  const planPath = args.plan?.trim() ? path.resolve(args.plan.trim()) : "";
  if (!planPath) {
    throw new Error("missing_plan");
  }
  const execute = args.execute === "true";
  const plan = JSON.parse(await fs.readFile(planPath, "utf8")) as any;
  const approval = plan?.approval ?? {};
  const approved = approval?.status === "approved";
  if (!approved) {
    throw new Error("plan_not_approved");
  }
  const actions = Array.isArray(plan?.actions) ? plan.actions : [];
  const demoRoot = path.resolve(process.cwd(), "demo", "browser-first-coding-team");

  const results: any[] = [];
  for (const action of actions) {
    const id = String(action?.id ?? "");
    const type = String(action?.type ?? "");
    const workflowId = String(action?.workflowId ?? "");
    const envGate = String(action?.envGate ?? "");
    const params = (action?.params ?? {}) as Record<string, string>;
    if (!id || !workflowId) {
      results.push({ id, status: "skipped", reason: "bad_action" });
      continue;
    }
    if (envGate && !envFlag(envGate)) {
      results.push({ id, status: "blocked", reason: `missing_env:${envGate}` });
      continue;
    }
    if (!execute) {
      results.push({ id, status: "dry_run", workflowId, envGate: envGate || null, params });
      continue;
    }

    const outputDir = path.dirname(planPath);
    const paramsFile = path.resolve(outputDir, `params.${id}.json`);
    await fs.writeFile(paramsFile, JSON.stringify(params, null, 2) + "\n", "utf8");

    const env: Record<string, string | undefined> = {
      USE_PERSISTENT_PROFILE: "true",
      PLAYWRIGHT_HEADLESS: "false",
    };
    const cmdArgs = ["tsx", "demo/browser-first-coding-team/automation_script.ts", "--workflow", workflowId, "--paramsFile", paramsFile];
    const run = runCmd(cmdArgs, env);
    results.push({ id, status: run.code === 0 ? "ok" : "error", exitCode: run.code, workflowId, paramsFile, outputTail: run.out.slice(-2000) });
    if (run.code !== 0) {
      break;
    }
  }

  const reportPath = path.resolve(path.dirname(planPath), `ops.apply.report.${Date.now()}.json`);
  await fs.writeFile(
    reportPath,
    JSON.stringify(
      {
        ts: new Date().toISOString(),
        planPath,
        execute,
        results,
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  process.stdout.write(`${reportPath}\n`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(message + "\n");
  process.exitCode = 1;
});

