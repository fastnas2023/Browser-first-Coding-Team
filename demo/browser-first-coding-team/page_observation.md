# Page Observation（Alibaba 卖家后台商品列表页）

登录落点：i.alibaba.com（商家后台入口）

目标页：商品管理 / 商品列表（示例 URL 见 workflow 模板里的 open_product_list.url）

## 商家后台入口断言（用于确认已处于登录态）

- 入口页候选文案
  - `text=/my\s*alibaba/i`
  - `text=/seller\s*central/i`
  - `text=/sell\s*on\s*alibaba/i`

## 关键可见区域（用于断言页面已加载）

- 列表根容器：`.next-table` / `.product-list` / `table tbody`
- 列表行：`table tbody tr` / `.next-table-row` / `.offer-list-item`

## 筛选控件（用于“按条件筛选”）

- 关键词输入框（候选）
  - `input[placeholder*="关键词"]`
  - `input[placeholder*="Keyword"]`
  - `input[name*="keyword"]`
- 搜索按钮（候选）
  - `button:has-text("搜索")`
  - `button:has-text("Search")`
  - `button[type="submit"]`

## 高风险控件（默认阻断）

- 导出按钮（候选）
  - `button:has-text("导出")`
  - `button:has-text("Export")`
  - `a:has-text("导出")`

## 登录态识别（用于快速失败）

- 登录页常见特征（候选）
  - `input[type="password"]`
  - `text=/sign\s*in/i`
  - `text=/login/i`
  - `text=/验证码/i`

## 现场校准流程（只做一次，后续复用 selectors.json）

1. 先跑 `automation_script.ts`（带 storageState/auth.json），如果报 selectorKey_not_found 或 wait 超时：
2. 打开错误截图 `artifacts/screenshots/<runId>/ERROR.png`
3. 用 DevTools 选中目标控件，复制更稳定的 selector
4. 填入 `selectors.json` 对应字段（只改 selectors，不改 runner 逻辑）
