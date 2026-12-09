# 讨论工作流与证据验收

2026-12-08 · [综合验收](../../docs/validation/agent-refactor/report.md)

- AC-1 通过。[讨论回归](../../tests/discussion.test.js) 与[工作流回归](../../tests/agent-workflow.test.js) 检查资料切换、范围冲突、引用位置和流式写入。限定当前资料时拒绝模型越权。
- AC-2 通过。四次工具请求只执行前三次，取消期间草稿不展示，重试建立新轮次。归档判断失败或终态通知失联均未重复入队。节点顺序由实际追踪断言。

补充核验通过。[桌面工作流](../../tests/agent-workflow.test.js) 和[共享检索](../../tests/selection-context.test.js) 验证项目与书架双向切换不携带旧问答，普通追问保留上下文。
