# 版本化提示词验收

2026-12-08 · [综合验收](../../docs/validation/agent-refactor/report.md)

- AC-1 通过。`npm run check:prompts` 校验 36 条模板。迁移时逐字比对 9 个讨论模板和 4 种章节组合。章节缓存版本保持 1。
- AC-2 通过。[加载器测试](../../tests/prompts.test.js) 覆盖缺失、重复、越界、循环、变量错误、正文漂移与继承版本更新。
