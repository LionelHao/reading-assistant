# M3 选区讨论与向量索引复测

复测于 2026-12-06 在 Apple Silicon 的 macOS 26.6.2 进行。代码基线为 `573df47`，桌面最后一轮包含本地 PDF 跳页修复。讨论使用隔离书架及可按轮次截断的本地 SSE 响应，项目检索使用真实 BGE-M3 和 dev-brain，GitHub 仓库仅用于只读校验。 [M3 阶段规划](./plan.md) · [基线提交](https://github.com/LionelHao/reading-assistant/commit/573df479463ef966e11d434c9b7241933b337a2c) · [验收样本](../m1/fixtures.md)

## 选区讨论

| 验收项 | 复测结果 |
| --- | --- |
| 网页、TXT、PDF 发起并追问 | 在 Electron 的正文文字层圈选，三类资料均完成首问与追问。会话保存原文版本、引文和滚动位置。PDF 第 2 页的引文跨两个文字节点，原页和完整文字均能保存。逐轮核对了模型收到的原文上下文、页面显示和落盘记录。 [桌面实测](./discussion-recheck.json) · [网页](./discussion-web-recheck.png) · [TXT](./discussion-txt-recheck.png) · [PDF](./discussion-pdf-recheck.png) |
| 中断、重启和重试 | 主动停止、模型流异常断开、关闭窗口、强制终止进程四种情况均在已出现第一段回复后触发。重启保留原问题、已显示的片段、引用和轮次顺序。主动停止和关窗显示「已停止」，断流显示「生成失败」，强制退出显示「上次生成中断」。四种情况均可重试，新增轮次带 `retryOf` 并保留原轮。重启后还能在同一会话继续追问。 [关窗重开](./discussion-window-reopen.png) · [异常退出重开](./discussion-abnormal-reopen.png) |
| 原文版本和选区回查 | 将同名 TXT 改写后再次导入。新版显示更新后的正文，旧讨论仍绑定旧版本、保存的引文和引用。从旧讨论打开原文后可以看到旧段落。另在隔离副本中替换目标段落，模拟失去定位，历史仍显示当时的引文。 [原版本回查](./discussion-original-version.png) · [无法定位时的引文](./discussion-missing-location.png) |

复测发现重开 PDF 讨论面板会改变正文宽度，待执行的重排可能用旧页码覆盖刚触发的跳页。修复后复跑了关窗和重启场景，从第 1 页点击「回到原文选区」可返回第 2 页；引用卡片也可回到第 2 页。 [桌面实测](./discussion-recheck.json)

## 向量索引

| 验收项 | 复测结果 |
| --- | --- |
| 预标注召回 | 复跑已标明期待出处与范围的 20 道题，书架 14 道、项目及全库 6 道。两个子集均全部进入前五，合计 **20/20**，达到 **≥90%**。逐题记录实际名次、定位或 GitHub 证据链接。 [逐题结果](./index-recheck.json) |
| 新资料及更新版 | 合成 TXT 的初版与同名修订版逐次录入，书架已向量化片段由 9 增至 10，再增至 11。针对各自内容的查询均排第 1，初版可按其版本 ID 回查。 [版本及状态](./index-recheck.json) |
| 过期索引及固定引用 | 用真实旧索引的隔离副本触发刷新，系统返回刷新提示并停止提供项目候选。刷新期间书架继续返回正确原文。刷新后状态为 `ready`，索引有 60 个文件、757 个片段，逐条回读 19 条引用。Markdown 检查固定提交的原文及行号，蓝图引用检查固定文件中的 JSON 位置。 [索引前后与引用](./index-recheck.json) |

## 验收入口

- 选区讨论可用 [TXT 样本](../m1/fixtures/reading-sample-utf8.txt) 或 [两页 PDF 样本](../m1/fixtures/reading-sample.pdf)。圈选后提交问题，在出现部分回复时停止，重开同一资料的历史讨论。核对部分回复和引用，再尝试重试与回到原选区。
- 索引可用逐题记录核对预期出处及实际名次。项目引用可抽查 L-Deck 项目主页和已归档的合成观点。 [项目主页行号](https://github.com/LionelHao/dev-brain/blob/d716cadd34cddf60c3bcb8b96e525228b964dc02/10-Projects/l-deck/l-deck.md#L27-L35) · [逐题完整记录](./index-recheck.json)
- 本轮使用受控 SSE 验证中断与保存，真实 BGE-M3 验证召回。真实模型何时跨资料调用工具、如何处理事实核查及缺证问题由后续的 Agent 取证任务继续验收。 [M3 蓝图](../../reading-assistant-blueprint.html)
