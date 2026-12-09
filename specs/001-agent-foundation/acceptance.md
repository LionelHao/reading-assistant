# 统一模型与工具验收

2026-12-08 · [综合验收](../../docs/validation/agent-refactor/report.md)

- AC-1 通过。[模型契约测试](../../tests/model-runtime.test.js) 验证标准消息、中文流、缓存计数、工具分片、Unicode 字符统计和回填。
- AC-2 通过。同一测试覆盖未授权工具、重复 ID、非 SSE、断流、超时、开始前与部分输出后的取消，未发生隐式重试。
