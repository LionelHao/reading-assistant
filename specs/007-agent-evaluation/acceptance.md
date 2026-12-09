# 模型评测与发布判定验收

2026-12-08 · [综合验收](../../docs/validation/agent-refactor/report.md)

- AC-1 通过。离线 36 题共 39 轮。真实两版各完成 6 题 7 轮，15 处引用均可回读，S1 未越界，N1 明确说明缺口。见[逐题对照](../../docs/validation/agent-refactor/comparison.md)。
- AC-2 通过。目标覆盖和实际引用均从 3/6 到 4/6，完整场景从 3/5 到 4/5。请求从 9 到 11，总 token 增加 38.0%。D1 仍漏两处目标。[匿名指标](../../docs/validation/agent-refactor/metrics.json) 记录基线和限制。
