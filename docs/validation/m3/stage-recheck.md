# M3 桌面整体验收

2026-12-06 在 Apple Silicon 的 macOS 26.6.2、Electron 45.6.1 中执行。代码基线为 `573df47`，叠加已验收的本地 PDF 跳页、网页引用定位和缺证引用改动，完整差异的 SHA-256 见实测记录。用独立书架、会话和索引运行，正文样本按已验收的导入方式入库。通过 Electron 窗口实际圈选、发起提问及点击引用。同步关闭，项目资料仅通过 GitHub 只读访问。 [阶段规划](./plan.md) · [实测记录、版本与样本哈希](./stage-recheck.json) · [基线提交](https://github.com/LionelHao/reading-assistant/commit/573df479463ef966e11d434c9b7241933b337a2c)

## 实测结果

| 验收项 | 结果与证据 |
| --- | --- |
| 三类选区发起篇内问答 | **通过**。分别从网页、TXT 和 PDF 的实际正文选区向真实 `deepseek-flash` 提问，三轮都直接使用本篇证据。PDF 第 2 页的真实圈选横跨两个文字节点，能保存完整选区和页码。逐轮回读落盘问题、回答及引用。 [网页](./stage-web-selection.png) · [TXT](./stage-txt-selection.png) · [PDF](./stage-pdf-selection.png) |
| 同会话跨资料及项目笔记取证 | **通过**。从同一个 TXT 选区会话先问本篇，再分别查书架网页和 PDF，接着仅查项目笔记。网页引用回到正文，PDF 引用回到第 2 页并核对纸质档案的建议保存温度。项目引用由桌面打开，再独立回读 dev-brain 固定提交 `d716cad` 的 L-Deck 项目主页第 27 至 35 行。整个流程保留原讨论。 [跨网页](./stage-cross-web.png) · [跨 PDF](./stage-cross-pdf.png) · [项目笔记](./stage-project.png) · [固定原文](https://github.com/LionelHao/dev-brain/blob/d716cadd34cddf60c3bcb8b96e525228b964dc02/10-Projects/l-deck/l-deck.md#L27-L35) |
| 主动停止与异常退出 | **通过**。在同一桌面进程用受控 SSE 暂停流式回复两次。第一轮点击停止，原问题、片段和引用落盘为 `cancelled`。第二轮确认首段确实已显示后终止进程。新进程打开原资料的历史讨论，**7 轮记录按原顺序恢复**，最后一轮标为 `interrupted`，原选区和引用可回查。 [主动停止](./stage-cancelled.png) · [重启恢复](./stage-reopened.png) |
| 重试与续问 | **通过**。使用真实模型重试中断轮次，新轮以 `retryOf` 指向原记录，原轮保留。随后在同一会话追问，经检查模型请求仍携带重启前的跨 PDF 提问，回复继续引用原 TXT。 [重试](./stage-retry.png) · [重启后续问](./stage-resumed.png) |
| 证据不足 | **通过**。限定只看本文询问库存校验的重试次数，真实模型指出原文未规定次数，只引用了允许核对重试机制的片段。上游反例中，模型识别了收购公告属于另一个团队，并明确无法证实所问主体的收购。 [本轮缺证回复](./stage-missing.png) · [上游事实核查](./agent-evidence-recheck.md) |
| 索引和召回门槛 | **通过**。本轮隔离索引采用 BGE-M3，书架 4 个片段均完成向量化，项目索引在 `d716cad` 就绪，覆盖 60 个文件和 757 个片段。汇总已验收基线，书架 **14/14**、项目 **6/6**，合计 **20/20** 道题的预期证据进入前五，达到 **≥90%** 门槛。此前逐条回读了 19 条项目引用，本轮重新打开并核对了端到端会话中的项目引用。 [逐题排名与索引证据](./index-recheck.json) |

本轮共有 **8 个真实模型问答场景**，另外使用真实模型完成了一次重试。逐个打开并核对了 **13 张引用卡片**，包含中断后回查和重试产生的引用。受控 SSE 只用于精确模拟停止和退出时的中断，其证据单列在实测记录的 `recovery` 和 `fixtureEvents` 字段。现有 10 项自动化测试、TypeScript 类型检查和 Git 差异检查通过。 [逐轮问答、引用和恢复记录](./stage-recheck.json)

## 独立验收入口

1. 从 [TXT 样本](../m1/fixtures/reading-sample-utf8.txt) 第一章圈选批准条件，问什么时候可以提炼观点。
2. 在同一会话依次对照 [网页样本](../m1/fixtures/article-layout.html) 与 [两页 PDF 样本](../m1/fixtures/reading-sample.pdf)，再查 L-Deck 项目主页。逐条点击引用。
3. 回复出现后点击停止，重启应用，从原 TXT 的历史讨论打开同一会话。检查部分回复、来源与原选区，再重试和继续提问。 [宏伟蓝图](../../reading-assistant-blueprint.html)
