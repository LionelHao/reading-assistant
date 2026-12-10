# 规格索引

从 [项目宪法](../AGENTS.md) 开始。复制 [模板目录](templates/) 到下一个三位编号目录，以短横线连接英文主题。先写目标和验收条件，再写设计与任务。运行 `npm run check:specs` 检查引用。完成后按编号记录证据，不能把未测项目标为通过。

| 编号与主题 | 前置规格 |
| --- | --- |
| [000 · 工作区与功能基线](000-current-baseline/spec.md) | 无 |
| [001 · 统一模型与工具](001-agent-foundation/spec.md) | 000 |
| [002 · 版本化提示词](002-prompt-management/spec.md) | 000 |
| [003 · 本地追踪与远程指标](003-observability/spec.md) | 001 |
| [004 · 讨论工作流与证据](004-discussion-workflow/spec.md) | 001、002、003 |
| [005 · 章节与授权归档](005-auxiliary-workflows/spec.md) | 001、002、003 |
| [006 · 离线共享契约](006-cross-platform-contracts/spec.md) | 002、004 |
| [007 · 模型评测与发布判定](007-agent-evaluation/spec.md) | 004、005、006 |
| [008 · LangSmith 端到端追踪](008-langsmith-tracing/spec.md) | 003、004、005 |
| [009 · 模型试用教学](009-agent-tutorial/spec.md) | 001、002、008 |
| [010 · 项目文档 RAG 实践](010-rag-tutorial/spec.md) | 002、004、008、009 |
| [011 · 第十二课 RAG 对照评测](011-rag-experiments/spec.md) | 002、007、008、010 |
| [012 · 第十三课 BGE 重排序](012-rag-reranker/spec.md) | 008、010、011 |
| [013 · 第十四课 查询改写与条件召回](013-rag-query-rewrite/spec.md) | 002、008、010、011、012 |
| [014 · 第十五课 证据纠错与回答自检](014-corrective-rag/spec.md) | 002、008、010、011、013 |
