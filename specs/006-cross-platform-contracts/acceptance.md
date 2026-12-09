# 离线共享契约验收

2026-12-08 · [综合验收](../../docs/validation/agent-refactor/report.md)

- AC-1 通过。`npm run check:ios` 对 9 组输入逐项比对消息、来源和模板版本。无签名模拟器构建中 6 个共享 Markdown、清单和 JS 均与工作区逐字节一致。
- AC-2 通过。[跨端测试](../../ios/Tests/shelf-desktop.mjs) 覆盖离线读取、双向更新、删除和重放。未在真实 iCloud 账户或手机上操作。

补充核验通过。[桌面工作流](../../tests/agent-workflow.test.js) 和[共享检索](../../tests/selection-context.test.js) 验证项目与书架双向切换不携带旧问答，普通追问保留上下文。
