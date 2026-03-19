import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { openManualLoginOnceAndSaveStorageState, persistStorageState } from "./browser/session";

async function resolveFirstVisible(page: any, selector: string | string[], timeoutMs: number): Promise<boolean> {
  const selectors = Array.isArray(selector) ? selector : [selector];
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    for (const candidate of selectors) {
      const visible = await page
        .locator(candidate)
        .first()
        .isVisible({ timeout: 300 })
        .catch(() => false);
      if (visible) {
        return true;
      }
    }
  }
  return false;
}

async function main() {
  const loginUrl = process.env.ALIBABA_LOGIN_URL ?? "https://login.alibaba.com";
  const storageStatePath = process.env.STORAGE_STATE_PATH ?? undefined;
  const workflowId = process.env.WORKFLOW_ID ?? "alibaba_seller_export_v1";
  const explicitSuccessUrl = process.env.ALIBABA_SUCCESS_URL ?? "";

  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const workflowMapPath = path.resolve(scriptDir, "workflow_map.json");
  const workflowMap = JSON.parse(await fs.readFile(workflowMapPath, "utf8")) as Record<string, string>;
  const workflowRel = workflowMap[workflowId];
  if (!workflowRel) {
    throw new Error(`Unknown workflow id: ${workflowId}`);
  }
  const workflowPath = path.resolve(scriptDir, workflowRel);
  const workflow = JSON.parse(await fs.readFile(workflowPath, "utf8")) as any;

  const selectorsPath = path.resolve(scriptDir, "selectors.json");
  const selectors = JSON.parse(await fs.readFile(selectorsPath, "utf8")) as any;
  const readySelectors = [
    selectors?.sellerHome?.root,
    selectors?.sellerOrders?.root,
    selectors?.sellerProducts?.root,
    selectors?.sellerProducts?.rows,
    "table tbody",
  ].filter(Boolean) as any[];

  const workflowGotoUrls = Array.isArray(workflow?.steps)
    ? workflow.steps
        .filter((s: any) => s && s.type === "goto" && typeof s.url === "string" && s.url.trim().length > 0)
        .map((s: any) => String(s.url).trim())
    : [];

  const candidateUrls = Array.from(
    new Set(
      [explicitSuccessUrl, workflow?.startUrl, ...workflowGotoUrls]
        .map((x) => String(x ?? "").trim())
        .filter((x) => x.length > 0),
    ),
  );
  if (candidateUrls.length === 0) {
    throw new Error("missing_success_url: set ALIBABA_SUCCESS_URL or ensure workflow.startUrl exists");
  }

  const { page, context, storageStatePath: savedPath } = await openManualLoginOnceAndSaveStorageState({
    loginUrl,
    storageStatePath,
    successUrl: candidateUrls[0],
  });

  const startedAt = Date.now();
  const timeoutMs = 15 * 60_000;
  let ready = false;
  while (Date.now() - startedAt < timeoutMs) {
    for (const targetUrl of candidateUrls) {
      await page.goto(targetUrl, { waitUntil: "domcontentloaded" }).catch(() => undefined);
      for (const candidateSelector of readySelectors) {
        ready = await resolveFirstVisible(page, candidateSelector, 6_000);
        if (ready) {
          break;
        }
      }
      if (ready) {
        break;
      }
    }
    if (ready) {
      break;
    }
    await page.waitForTimeout(1000);
  }

  if (!ready) {
    throw new Error(`login_saved_but_target_not_ready: url=${page.url()}`);
  }

  await persistStorageState(context, savedPath);

  const finalUrl = page.url();
  await context.close();
  process.stdout.write(`storageState saved: ${savedPath}\n`);
  process.stdout.write(`finalUrl: ${finalUrl}\n`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(message + "\n");
  process.exitCode = 1;
});

