目标：让 alibaba_seller_campaigns_v1 跑通到“活动列表可见并导出活动行文本”。

约束：
- 只允许修改 demo/browser-first-coding-team/selectors.json 与 demo/browser-first-coding-team/workflows/alibaba_seller_campaigns.workflow.json
- 报名/确认按钮属于高风险动作，必须默认阻断
- 优先补强选择器候选项（append/prepend），不要删除现有候选

策略偏好：
- 优先定位活动列表区域与报名按钮，避免误点“立即支付/提交”等按钮
