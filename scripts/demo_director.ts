import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { promises as fs } from "node:fs";
import http from "node:http";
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

function safeText(res: http.ServerResponse, code: number, text: string, contentType = "text/plain; charset=utf-8") {
  res.writeHead(code, { "Content-Type": contentType, "Cache-Control": "no-store" });
  res.end(text);
}

async function fileExists(p: string): Promise<boolean> {
  return fs
    .access(p)
    .then(() => true)
    .catch(() => false);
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

async function tailFile(filePath: string, maxChars: number): Promise<string> {
  const content = await fs.readFile(filePath, "utf8").catch(() => "");
  if (content.length <= maxChars) {
    return content;
  }
  return content.slice(content.length - maxChars);
}

function debounce(fn: () => void, waitMs: number) {
  let timer: NodeJS.Timeout | null = null;
  return () => {
    if (timer) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = null;
      fn();
    }, waitMs);
  };
}

type DirectorStatus =
  | { state: "idle"; ts: string; workflowId: string; message?: string }
  | { state: "running"; ts: string; workflowId: string; pid: number; message?: string }
  | { state: "need_manual_login"; ts: string; workflowId: string; message?: string }
  | { state: "error"; ts: string; workflowId: string; message: string }
  | { state: "ok"; ts: string; workflowId: string; message?: string };

async function main() {
  const args = parseArgs(process.argv);
  const port = clampInt(toInt(args.port, 8787), 1024, 65535);
  const workflowId = (args.workflow ?? "alibaba_seller_exposure_v1").trim();
  const maxIters = clampInt(toInt(args.maxIters, 3), 1, 5);
  const intervalSec = clampInt(toInt(args.intervalSec, 0), 0, 24 * 60 * 60);
  const allowInteractiveLogin = args.allowInteractiveLogin !== "false";
  const headless = args.headless === "true";

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const demoRoot = path.resolve(repoRoot, "demo", "browser-first-coding-team");
  const runLogPath = path.resolve(demoRoot, "run_log.txt");
  const directivePath = path.resolve(demoRoot, "specs", "exposure.json");
  const hasDirective = await fileExists(directivePath);

  let status: DirectorStatus = { state: "idle", ts: nowIso(), workflowId };
  let lastStdout = "";
  let lastStderr = "";
  let child: ChildProcessWithoutNullStreams | null = null;

  const startRun = async (reason: string) => {
    if (child) {
      return;
    }
    status = { state: "running", ts: nowIso(), workflowId, pid: -1, message: reason };
    const cmd = "npx";
    const cmdArgs = [
      "tsx",
      "scripts/demo_autopilot.ts",
      "--workflow",
      workflowId,
      "--maxIters",
      String(maxIters),
      "--headless",
      headless ? "true" : "false",
      ...(allowInteractiveLogin ? [] : ["--allowInteractiveLogin", "false"]),
    ];
    child = spawn(cmd, cmdArgs, {
      cwd: repoRoot,
      env: {
        ...process.env,
        USE_PERSISTENT_PROFILE: "true",
        PLAYWRIGHT_HEADLESS: headless ? "true" : "false",
      },
    });
    status = { state: "running", ts: nowIso(), workflowId, pid: child.pid ?? -1, message: reason };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      lastStdout = (lastStdout + String(chunk)).slice(-60_000);
    });
    child.stderr.on("data", (chunk) => {
      lastStderr = (lastStderr + String(chunk)).slice(-60_000);
    });

    child.on("close", async (code) => {
      const out = (lastStdout + "\n" + lastStderr).trim();
      if (/need_manual_login/i.test(out)) {
        status = { state: "need_manual_login", ts: nowIso(), workflowId, message: "需要在弹出的浏览器窗口完成一次登录" };
      } else if (code === 0) {
        status = { state: "ok", ts: nowIso(), workflowId, message: "workflow succeeded" };
      } else {
        const tail = await tailFile(runLogPath, 4000).catch(() => "");
        status = { state: "error", ts: nowIso(), workflowId, message: tail.trim() || out || `exit_code=${code ?? "unknown"}` };
      }
      child = null;
    });
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    if (req.method === "GET" && url.pathname === "/status") {
      const obsPath = await listLatestObservationPath(demoRoot, workflowId);
      const runLogTail = await tailFile(runLogPath, 5000).catch(() => "");
      return safeJson(res, 200, {
        status,
        workflowId,
        maxIters,
        intervalSec,
        allowInteractiveLogin,
        directivePath: hasDirective ? directivePath : null,
        runLogTail,
        latestObservationPath: obsPath,
        lastStdout,
        lastStderr,
      });
    }

    if (req.method === "POST" && url.pathname === "/run") {
      startRun("manual_trigger").catch(() => undefined);
      return safeJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/stop") {
      if (child?.pid) {
        child.kill("SIGTERM");
      }
      return safeJson(res, 200, { ok: true });
    }

    if (req.method === "GET" && url.pathname === "/") {
      const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Demo Director</title>
  <style>
    body{font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial; padding:16px; max-width:1100px; margin:0 auto;}
    .row{display:flex; gap:12px; flex-wrap:wrap; align-items:center;}
    button{padding:8px 12px; border:1px solid #ccc; border-radius:8px; background:#fff; cursor:pointer;}
    button.primary{border-color:#1d4ed8;}
    pre{background:#0b1020; color:#e5e7eb; padding:12px; border-radius:10px; overflow:auto; white-space:pre-wrap;}
    .pill{display:inline-block; padding:2px 8px; border-radius:999px; border:1px solid #ddd;}
    a{color:#1d4ed8; text-decoration:none;}
  </style>
</head>
<body>
  <h1>AI 指挥面板</h1>
  <div class="row">
    <span class="pill" id="state">loading</span>
    <span class="pill" id="wf"></span>
    <button class="primary" onclick="runNow()">Run</button>
    <button onclick="stopNow()">Stop</button>
  </div>
  <p>指令文件：<span id="directive"></span></p>
  <h2>run_log 尾部</h2>
  <pre id="runlog"></pre>
  <h2>stdout/stderr</h2>
  <pre id="stdio"></pre>
  <script>
    async function api(path, options){ return fetch(path, options).then(r => r.json()); }
    async function refresh(){
      const data = await api('/status');
      document.getElementById('state').textContent = data.status.state + ' @ ' + data.status.ts;
      document.getElementById('wf').textContent = 'workflow=' + data.workflowId;
      document.getElementById('directive').innerHTML = data.directivePath ? ('<a href="file://' + data.directivePath + '">' + data.directivePath + '</a>') : 'none';
      document.getElementById('runlog').textContent = data.runLogTail || '';
      document.getElementById('stdio').textContent = (data.lastStdout || '') + '\\n' + (data.lastStderr || '');
    }
    async function runNow(){ await fetch('/run', {method:'POST'}); setTimeout(refresh, 500); }
    async function stopNow(){ await fetch('/stop', {method:'POST'}); setTimeout(refresh, 500); }
    setInterval(refresh, 1500);
    refresh();
  </script>
</body>
</html>`;
      return safeText(res, 200, html, "text/html; charset=utf-8");
    }

    safeJson(res, 404, { ok: false, error: "not_found" });
  });

  server.listen(port, "127.0.0.1", () => {
    process.stdout.write(`director_url=http://127.0.0.1:${port}/\n`);
    process.stdout.write(`workflowId=${workflowId}\n`);
    process.stdout.write(`directivePath=${hasDirective ? directivePath : "none"}\n`);
  });

  if (hasDirective) {
    const trigger = debounce(() => {
      startRun("directive_changed").catch(() => undefined);
    }, 800);
    fs.watch(directivePath, () => trigger());
  }

  if (intervalSec > 0) {
    setInterval(() => {
      startRun("interval_tick").catch(() => undefined);
    }, intervalSec * 1000);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write((message || "director_failed") + "\n");
  process.exitCode = 1;
});
