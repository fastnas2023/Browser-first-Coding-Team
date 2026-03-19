目标：让 alibaba_seller_pricing_v1 跑通到“价格列表可见并导出价格行文本”。

约束：
- 只允许修改 demo/browser-first-coding-team/selectors.json 与 demo/browser-first-coding-team/workflows/alibaba_seller_pricing.workflow.json
- 不允许新增高风险动作；改价相关步骤必须默认阻断
- 优先补强选择器候选项（append/prepend），不要删除现有候选

策略偏好：
- 优先用稳定属性（name/placeholder/data-*）定位价格输入框与保存按钮
- 避免用过宽文本规则误点（例如 text=/price/i）
