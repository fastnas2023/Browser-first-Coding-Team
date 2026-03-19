目标：让 alibaba_seller_exposure_v1 一次命令跑通到“曝光数据页可见，并导出曝光数据（卡片/表格行）”。

背景：账号权限不足，只能访问曝光数据；其它页面权限不足属于正常情况，不要尝试绕过。

约束：
- 只允许修改 demo/browser-first-coding-team/selectors.json 与 demo/browser-first-coding-team/workflows/alibaba_seller_exposure.workflow.json
- 只读：不允许任何提交/保存/报名/发布等写操作
- 优先补强选择器候选项（append/prepend），不要删除现有候选

策略偏好：
- 优先从 i.alibaba.com 入口页导航到 Data / Analytics / Traffic / Exposure（中英文都要覆盖）
- 优先用稳定属性选择器（href 包含 data/analytics/traffic/exposure）
- 输出优先级：先保证 root 断言稳定，再保证 rows/cards 能 dump 出文本
