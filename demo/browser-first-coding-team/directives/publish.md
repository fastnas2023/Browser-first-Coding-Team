目标：让 alibaba_seller_publish_v1 跑通到“草稿/待发布列表可见并导出行文本”。

约束：
- 只允许修改 demo/browser-first-coding-team/selectors.json 与 demo/browser-first-coding-team/workflows/alibaba_seller_publish.workflow.json
- 上架/发布按钮属于高风险动作，必须默认阻断
- 优先补强选择器候选项（append/prepend），不要删除现有候选

策略偏好：
- 优先定位“发布/上架”按钮与确认弹窗按钮
- 避免误点“删除/下架/提交审核”等不可逆按钮
