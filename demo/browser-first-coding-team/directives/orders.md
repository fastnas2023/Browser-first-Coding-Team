目标：让 alibaba_seller_orders_v1 一次命令跑通到“订单列表可见，并导出订单行文本”。

约束：
- 只允许修改 demo/browser-first-coding-team/selectors.json 与 demo/browser-first-coding-team/workflows/alibaba_seller_orders.workflow.json
- 不允许新增高风险动作（下载/导出/提交/支付等）
- 优先补强选择器候选项（append/prepend），不要删除现有候选

策略偏好：
- 优先使用稳定属性选择器（placeholder/name/data-*）
- 避免过宽的 text=/order/i 一类规则
- 对入口页优先识别“Seller Central / My Alibaba / Manage Orders”等稳定入口
