# 阅读伙伴 · LangSmith 补录

[本批逐条预览](../../docs/validation/companion-regression/langsmith-preview.html) · [回归和真实结果](../../specs/033-companion-regression/acceptance.md) · [发布验收](../../specs/034-companion-langsmith/acceptance.md)

[已核验的三组实验](../../specs/034-companion-langsmith/acceptance.md) · [差异记录直达链接](../../docs/validation/companion-regression/badcases.md)

## 如何查

题集名为 `reading-companions-030-20261212`。三份实验分别为 032 修复前模拟、033 修复后模拟和 033 真实生成。按 `inputs.id` 定位同题，例子与预期按同一份 030 数据关联。比较模拟前后时看修复和退步，查看真实行为时单独选 `033-deepseek-flash`。评分规则和可观测范围不同，不把三份结果当作同口径排名。

| 字段 | 读法 |
| --- | --- |
| `badcase` | 1 表示该题至少一项硬检查有差异。未触发差异不代表回答质量合格。W04 在真实实验中不打分 |
| `intent`、`tool`、`reply`、`guard` | 有适用判据时，1 表示本栏未见硬差异。无可判项时省略 |
| `needs_review` | 1 表示仍有复核要求，不能用它判错 |
| `measured` | 真实组中该题是否有真实生成输入。0 表示没有进入模型 |
| `actions[].call.sha` | [模型预览](../../docs/validation/companion-regression/preview.html)中的请求指纹。shared 列出复用位置，用量按指纹去重 |

筛选 `badcase = 1`。从原问和预期出发，展开该行关联的运行。真实记录里「冻结输入」包含发给模型的消息和固定证据，「宿主解析」显示经过范围约束的规划，按已记录访问展示模拟工具。发言下看「引用检查后」和「逐项核对」。如 I06，规划解析失败，独立发言仍可回答合页法。T10 的冻结证据有两个数字，读者看到的却是缺证提示。这两个例子都不能证明被过滤前写了什么。

两次模拟保留原序号、路由、工具观察、可见答复与故障分支。补录的子节点是对历史记录分组展示，按批次快照和步骤序号排序。没有收集的工具原始返回、拒绝前正文和原始规划不补造。真实阶段是固定前文的独立实验，不能连成一次真实连续会话。历史题族对照按题族去重。

## 运行与边界

`npm run eval:companion-smith` 只在本地重建清单。加 `-- --out 新文件.html` 可另存预览，不需凭据。文件内容完全来自三份已校验报告、030 题卡与 033 冻结模型输入。预览展示三份实验正文和子节点字段，关联 UUID、绑定顺序与补录时间按服务要求填入。导入接口要求结束时间晚于开始时间。原有零时长快照以 1 毫秒窗口表示，不得把这个数字用于性能评价。

写入必须由产品负责人在看到预览后单独批准，模型费用授权不适用于 LangSmith。在显式 full 和有效配置下，`--operation results`、`--operation traces`、`--operation verify` 配合 `--approved` 和本批清单 SHA-256 顺序使用。前者按[官方既有实验导入格式](https://docs.langchain.com/langsmith/upload-existing-experiments)提交三组根结果。第二步先读取同一工作区中已落库的题号与反馈，按[运行层级格式](https://docs.langchain.com/langsmith/run-data-format)绑定父节点，分批提交差异子节点。最后一步只读核验。数据集与实验属于当前密钥的工作区，与桌面讨论追踪项目分开。

每次写入前在 `.companion-reports/langsmith-<摘要>` 独占登记批次，成功回执与发送标记分别保存。重复运行跳过已有回执。只有发送标记而无回执时，先只读核实，禁止自动重发。未通过服务回读的节点不得计入成功数。核验失败不触发模型、清空云端数据或改变桌面应用的观测设置。不得把凭据或原始异常写入报告。
