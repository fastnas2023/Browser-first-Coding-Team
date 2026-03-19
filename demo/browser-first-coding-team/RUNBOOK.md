# 运营自动化 Runbook（上线测试/真实发布）

本 Runbook 面向“真实发布”：让 AI 指挥持续读取曝光数据，并输出结构化结果供运营使用；同时保留后续扩展到“审批后执行写操作”的能力。

## 目标与边界

- 目标：自动化进入曝光数据页 → 导出原始文本 → 生成结构化 `exposure.structured.json`
- 边界：账号权限不足导致其它页面不可访问属于正常；不尝试绕过权限
- 风险策略：只读为默认；任何写操作必须显式放开 env 且建议人工审批

## 上线前检查清单

- Node 环境可运行 `npx tsx`
- Playwright 已安装且可启动浏览器
- 已配置 LLM（仅用于“修复计划/自愈”，不影响只读跑通）
  - `MINIMAX_API_KEY`
  - `MINIMAX_GROUP_ID`
- 本地/服务器存储可写（用于 profile 与产物）
  - `demo/browser-first-coding-team/storageState/.profile/`
  - `demo/browser-first-coding-team/artifacts/`

## 真实发布推荐运行方式（持续指挥）

启动常驻面板（默认 headful，降低风控导致反复登录）：

```bash
npm run demo:director
```

打开面板：

- http://127.0.0.1:8787/

执行方式：

- Run：立即跑一轮（进入曝光页 → 导出 → 结构化）
- 修改 FlowSpec：`demo/browser-first-coding-team/specs/exposure.json` 保存即触发重跑

定时跑（例如每 10 分钟一轮）：

```bash
npm run demo:director -- --intervalSec 600
```

## 一次性跑（CI/手动验证）

只读直跑（会产出 outputs 与结构化文件）：

```bash
npm run demo:exposure
```

## 登录策略（减少反复登录）

- 只认 Playwright 的持久化 profile：`storageState/.profile/`
- 第一次如果被跳到登录页：
  - 使用面板触发 Run（会弹浏览器窗口）
  - 在弹出的窗口完成一次登录
  - 后续复用 profile，通常无需重复登录（除非平台强制过期/风控）

## 产物与数据路径

每次运行产物：

- `demo/browser-first-coding-team/run_log.txt`
- `demo/browser-first-coding-team/artifacts/screenshots/<runId>/*.png`
- `demo/browser-first-coding-team/artifacts/traces/<runId>.zip`
- `demo/browser-first-coding-team/artifacts/outputs/<runId>/exposure.cards.json`
- `demo/browser-first-coding-team/artifacts/outputs/<runId>/exposure.rows.json`
- `demo/browser-first-coding-team/artifacts/outputs/<runId>/exposure.structured.json`

运营计划文件（不执行，仅供人审）：

- `demo/browser-first-coding-team/artifacts/outputs/<runId>/ops.plan.json`

结构化文件字段（稳定对外接口，内部可扩展）：

- `summary`: label→数值（best-effort）
- `metrics`: 从 cards 提取的明细
- `rows`: 每行原文 + 日期（若识别）+ 数字列表

## 安全与合规

- 不要把以下内容提交到仓库：
  - `demo/browser-first-coding-team/storageState/`
  - `demo/browser-first-coding-team/artifacts/`
- 截图/trace 可能包含敏感信息，分享前需脱敏
- 默认不启用任何写操作 env（改价/库存/报名/发布等）

## 故障排查

- 反复跳登录：
  - 用 headful 跑（面板默认 headful）
  - 检查是否平台强制验证码/风控
- 权限不足：
  - 这是预期（例如商品页不可见）
  - 保持目标聚焦在曝光数据页
- selector 失效：
  - 看 `artifacts/screenshots/<runId>/ERROR.png`
  - 更新 `selectors.json`
  - 再通过面板 Run 重跑

## 运营计划（不执行 → 人审 → 受控执行）

生成计划（基于最新 `exposure.structured.json`）：

```bash
npm run ops:plan
```

人审：

- 打开 `artifacts/outputs/<runId>/ops.plan.json`
- 将 `approval.status` 改为 `"approved"`，填入 `approvedBy`、`approvedAt`
- 对需要执行的 action 填写 params（例如 `productKeyword`、`priceValue`）

受控执行（默认 dry-run）：

```bash
npm run ops:apply -- --plan demo/browser-first-coding-team/artifacts/outputs/<runId>/ops.plan.json
```

真实执行：

```bash
ALLOW_PRICE_UPDATE=true npm run ops:apply -- --plan demo/browser-first-coding-team/artifacts/outputs/<runId>/ops.plan.json --execute true
```

## 发布里程碑（可度量）

- M1：曝光数据稳定产出（cards/rows/structured）✅
- M2：稳定 schema（曝光/点击/访客/转化等字段固定）⬜
- M3：策略生成（只出计划，不执行）⬜
- M4：审批后执行 + 核验 + 限额/幂等 ⬜
