# Browser-first Coding Team Demo（最快跑通版）

本 Demo 目标：在现有仓库里，用最少改动跑通一个固定低风险流程：

进入阿里巴巴卖家后台商品列表页 → 按关键词筛选 → 导出（默认阻断）

## 你会得到什么

- browser_adapter 抽象：`browser/base_adapter`
- Playwright 执行层：`browser/playwright_adapter`
- 登录态复用：`demo/browser-first-coding-team/storageState/.profile/`（推荐，开发阶段不反复“无痕”）
- 兼容：`demo/browser-first-coding-team/storageState/auth.json`（可选备份）
- 固定 workflow 模板：`workflows/*.workflow.json`
- 一键脚本：`automation_script.ts`
- 交付物：`selectors.json` `workflow_map.json` `page_observation.md` `risk_review.json` `run_log.txt`

## 运行前提

- 仓库根目录（包含 node_modules/playwright/tsx 的那个目录）可运行 `npx tsx`
- 本 demo 的代码在 `Browser-first-Coding-Team/demo/browser-first-coding-team/` 下

## 1)（非交互）跑通主流程（默认不执行导出）

在仓库根目录执行：

```bash
npx tsx Browser-first-Coding-Team/demo/browser-first-coding-team/automation_script.ts --workflow alibaba_seller_export_v1 --keyword "test"
```

输出：

- 运行日志：`Browser-first-Coding-Team/demo/browser-first-coding-team/run_log.txt`
- 失败/阻断截图：`Browser-first-Coding-Team/demo/browser-first-coding-team/artifacts/screenshots/<runId>/*.png`
- Trace：`Browser-first-Coding-Team/demo/browser-first-coding-team/artifacts/traces/<runId>.zip`

## 2)（交互：最后你来做）人工登录一次并保存 demo/browser-first-coding-team/storageState/auth.json

这一步只需做一次；后续脚本直接复用登录态。

开发阶段默认使用持久化 profile（不是无痕模式），即使不依赖 auth.json，也不会每次都要求你重复登录。

在仓库根目录执行：

```bash
npx tsx Browser-first-Coding-Team/demo/browser-first-coding-team/login_once.ts
```

操作要点：

- 浏览器会打开 `https://login.alibaba.com`
- 你完成登录后，手动进入卖家后台入口页：`https://i.alibaba.com/index.htm`
- 脚本检测到已进入后台域名后会自动写出 `demo/browser-first-coding-team/storageState/auth.json`

如果你希望“一条命令 + 需要时再人工登录”，可用：

```bash
ALLOW_INTERACTIVE_LOGIN=true PLAYWRIGHT_HEADLESS=false npx tsx Browser-first-Coding-Team/demo/browser-first-coding-team/automation_script.ts --workflow alibaba_seller_orders_v1
```

说明：交互式登录场景会自动放开非 GET 请求（否则登录 POST 会被只读网络护栏拦截，表现为“点击登录没反应”）。

如果你希望改路径：

```bash
set STORAGE_STATE_PATH=Browser-first-Coding-Team/demo/browser-first-coding-team/storageState/auth.json
npx tsx Browser-first-Coding-Team/demo/browser-first-coding-team/login_once.ts
```

## 3)（高风险默认阻断）如何放开“导出”

默认导出按钮点击被阻断，需要你显式放开：

```bash
set ALLOW_EXPORT=true
npx tsx Browser-first-Coding-Team/demo/browser-first-coding-team/automation_script.ts --workflow alibaba_seller_export_v1 --keyword "test"
```

注意：当前版本只做到“点击导出”（不做下载文件处理），以保持低风险与最小实现。

## 4) selectors 校准（只改 selectors，不改 runner）

页面结构变动导致失败时：

1. 先看 `artifacts/screenshots/<runId>/ERROR.png`
2. 用 DevTools 复制更稳定 selector
3. 更新 `selectors.json` 对应字段即可

## 5)（主线示例）进入订单列表并读取订单行（只读）

```bash
ALLOW_NON_GET_REQUESTS=true PLAYWRIGHT_HEADLESS=true npx tsx Browser-first-Coding-Team/demo/browser-first-coding-team/automation_script.ts --workflow alibaba_seller_orders_v1
```

成功后会产出：

- `Browser-first-Coding-Team/demo/browser-first-coding-team/artifacts/outputs/<runId>/orders.rows.json`

## 6)（LLM 接管）自动诊断 → 低风险打补丁 → 自动重跑

```bash
npm run demo:autopilot
```

行为：

- 先 headless 跑一遍 workflow
- 如果遇到登录页：自动切到 headful 并等待你完成登录（只做一次，复用持久化 profile）
- 如果遇到 selector / 等待超时：调用 LLM 生成“只改 selectors/workflow 的低风险补丁”，自动应用并重跑（最多 3 轮）

更友好的“下指令”方式（推荐）：

- 直接编辑：`demo/browser-first-coding-team/directives/orders.md`
- 然后再跑：`npm run demo:autopilot`

或临时覆盖（一次性）：

```bash
npm run demo:autopilot -- --directive "只允许改 selectors.json；优先加强订单入口与列表行选择器"
```

## 6.1)（更友好）持续运行 + 浏览器面板

```bash
npm run demo:director
```

打开面板后：

- Run：手动触发一次“AI 接管跑一轮”
- 直接修改 `demo/browser-first-coding-team/specs/exposure.json`：会自动触发重跑

说明：面板默认使用 headful（非 headless）模式，避免平台对 headless 的风控导致反复跳登录。

## 6.2)（中控台）统一入口：选 workflow、看产物、改配置

```bash
npm run demo:console
```

打开：

- http://127.0.0.1:8788/

能力：

- 下拉选择 workflow，支持 direct / autopilot 两种运行模式
- 查看 `run_log`/stdout/stderr
- 列出最近 runs，并提供 outputs/screenshots/trace/observation 的快速链接
- 在线编辑并保存 `selectors.json` / `workflow_map.json` / `specs/*` / `directives/*`（带 JSON 格式校验）

## 6.3)（探索式观察）先“看懂后台”，再生成 SOP/脚本

交互式录制一次探索轨迹（你在浏览器里自由点菜单/表单/按钮，最后点“保存并退出”）：

```bash
npm run demo:observe
```

录制完成后，会输出一个 research observation JSON（在 `demo/browser-first-coding-team/artifacts/research/observations/`）。

基于最新 observation，生成一个全新 workflow + 专属 selectors + SOP + 风险提示（会写入仓库可交付目录）：

```bash
npm run demo:generate -- --goal "进入曝光数据页并导出指标列表（只读）"
```

生成结果：

- `demo/browser-first-coding-team/workflows/generated/<workflowId>.workflow.json`
- `demo/browser-first-coding-team/selectors/generated/<workflowId>.selectors.json`
- `demo/browser-first-coding-team/deliveries/<workflowId>.md`
- `demo/browser-first-coding-team/deliveries/<workflowId>.risk.json`
- 同时自动更新 `demo/browser-first-coding-team/workflow_map.json`

## 7)（两阶段：先只读，再授权写操作）上架/改价/报名/改库存

只读阶段（默认安全）：会进入对应页面并导出列表行文本到 `artifacts/outputs/<runId>/`。

```bash
npm run demo:inventory
npm run demo:pricing
npm run demo:campaigns
npm run demo:publish
npm run demo:exposure
```

写操作阶段（默认阻断）：需要你显式放开对应 env，且建议只在你确认计划后执行。

- 改库存：`ALLOW_STOCK_UPDATE=true`
- 改价：`ALLOW_PRICE_UPDATE=true`
- 报名活动：`ALLOW_CAMPAIGN_APPLY=true`
- 上架/发布：`ALLOW_PUBLISH=true`

## 8) 曝光数据结构化（低 token / 可运营）

曝光 workflow 在导出 `exposure.cards.json` / `exposure.rows.json` 后，会自动生成结构化文件：

- `artifacts/outputs/<runId>/exposure.structured.json`

## 8.1) 基于曝光数据生成运营计划（不执行）

```bash
npm run ops:plan
```

会在最新 `artifacts/outputs/<runId>/` 里生成：

- `ops.plan.json`（默认 `draft`，需要你人审后改成 `approved` 才能执行）

## 9) 上线测试与真实发布

本项目的“真实发布”建议按两层推进：

- 运营只读层：持续拉取曝光数据 → 结构化落盘 → 给运营/报表系统使用
- 运营执行层：基于策略生成变更计划 → 人工审批 → 受控执行（默认阻断写操作）

当前进度（面向“自动化运营”）：

- 已完成：AI 指挥跑通、低 token FlowSpec、曝光数据结构化、常驻面板
- 待完成：稳定指标 schema、策略/审批/核验闭环、幂等与限额、异常告警

真实发布 Runbook（部署/安全/回滚/排障）：

- 见 [RUNBOOK.md](file:///Users/zhangjianhua/Browser-first-Coding-Team/demo/browser-first-coding-team/RUNBOOK.md)
