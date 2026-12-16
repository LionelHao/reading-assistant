# 034 补录验收

2026-12-12 · HEAD 95f3ce8，开始前工作区已有 280 项变更。033 的 497 项测试与 git diff --check 为基线。[最终预览](../../docs/validation/companion-regression/langsmith-preview.html) · [操作说明](../../evals/companion-smith/README.md) · [真实评测结果与限制](../033-companion-regression/acceptance.md)

- AC-1 本地通过。冻结三份报告及题集 SHA-256，按稳定题号配对。两份模拟各有 96 道主集结果，真实组有 95 道模型题和 1 道设备拦截，后者不记真实得分。按题合并后的差异数依次为 7、0、56。
- AC-2 本地通过。模拟故障题有 35 个补录节点，真实差异题有 424 个。逐条检查节点与根题、预览输入输出及来源。真实规划和发言是独立测试，无法还原真实连续执行，也无法恢复当时未记录的原始规划、工具返回、过滤前草稿或完整时序。人工复核尚未完成。
- AC-3 本地通过。模拟网络端覆盖全部 288 行和 459 个节点，拒绝错误授权、被修改的清单、凭据、错误工作区、错误父级和反馈错配。首版预览的行标识过长，已改为标准 UUID，更新原预览并验证其余字段一致。最终清单 SHA-256 为 `20ba6b1ba70aade74f93bd4d82576d4d44cbcf73502866ffe43c02fb158dcd9c`。页面还原与投影一致。重复执行和丢失回执均不自动重发。
- AC-4 产品负责人单独确认美国区 LangSmith 本批预览后，已向当前工作区写入并回读全部三组实验。逐条核对 288 行题号、输入、输出、参考样本和反馈分数，459 个子节点的 ID、父节点、根与顺序相符。再次从根回查 63 组差异，子节点集合逐项一致。未重跑模型，未改变桌面追踪开关。

npm run check 通过，含 35 份规格、56 条提示词、511 项测试和 36 个既有离线场景、39 轮。git diff --check 通过。沿用 033 同一锁文件的隔离安装，未变更依赖。


## 远程证据

[LangSmith 数据集](https://smith.langchain.com/o/9597b6cd-7a50-4508-80d3-c24625b2c789/a/-/datasets/7e85987f-9404-40ff-962b-c5098064043f) · [63 条差异直达链接](../../docs/validation/companion-regression/badcases.md) · [核验回执](../../docs/validation/companion-regression/langsmith-receipt.json)

| 实验 | 结果行 | badcase = 1 | 已核查子节点 |
| --- | ---: | ---: | ---: |
| [032 修复前模拟](https://smith.langchain.com/o/9597b6cd-7a50-4508-80d3-c24625b2c789/a/-/datasets/7e85987f-9404-40ff-962b-c5098064043f/compare?selectedSessions=9218db39-a459-49a2-91c0-9b0067d7cefd&source=9218db39-a459-49a2-91c0-9b0067d7cefd) | 96 | 7 | 35 |
| [033 修复后模拟](https://smith.langchain.com/o/9597b6cd-7a50-4508-80d3-c24625b2c789/a/-/datasets/7e85987f-9404-40ff-962b-c5098064043f/compare?selectedSessions=2c626992-3c97-4248-bd49-99ddaa9922da&source=2c626992-3c97-4248-bd49-99ddaa9922da) | 96 | 0 | 0 |
| [033 真实模型分阶段评测](https://smith.langchain.com/o/9597b6cd-7a50-4508-80d3-c24625b2c789/a/-/datasets/7e85987f-9404-40ff-962b-c5098064043f/compare?selectedSessions=c1a83e16-0a81-4558-b2d1-46ac25e945d3&source=c1a83e16-0a81-4558-b2d1-46ac25e945d3) | 96 | 56 | 424 |

初次导入被 HTTP 422 拒绝，服务要求开始时间严格早于结束时间。在核对同名记录为空后，仅将无持续时间的补录快照元数据映射为 1 毫秒窗口，保持所有输入、输出、判据、原始用量和实际耗时不变。回执前后的批次登记均保留。LangSmith 统计曾显示 0 行，同次查询已读到全部 96 个根，因此按根逐条核对并比对内容。首次回读子节点遇到 HTTP 429 后降低只读查询频率，未重发任何已写入记录。未实测浏览器登录后的界面呈现，直达链接来自 API 返回的 app_path。
