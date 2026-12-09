# 003 · 本地追踪与远程指标

## 当前行为与范围

本规格约定 off 和 metrics 基线。新增的 full 模式及优先级见[规格 008](../008-langsmith-tracing/spec.md)。延续本地追踪看板，显式授权后可上报受限运行指标。本次不新增产品入口。

## 验收条件

- AC-1 保留本地 JSONL v1 和独立内容开关，默认远程请求为零。
- AC-2 开启 metrics 后完整载荷无隐私数据，网络错误不改变问答结果。

[技术计划](plan.md) · [任务](tasks.md) · [验收](acceptance.md)
