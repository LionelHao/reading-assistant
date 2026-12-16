# 阅读伙伴原生执行记录

[035 验收](../../specs/035-native-companion-traces/acceptance.md) · [96 题模拟链路](../../docs/validation/companion-native/offline/index.html) · [030 题册](../../specs/030-companion-cases/review.html) · [上一轮独立阶段评测](../companion-live/README.md)

## 从一个问题查到具体段落

[9 题原生试点](../../docs/validation/companion-native/live/index.html) · [LangSmith 实验](https://smith.langchain.com/o/9597b6cd-7a50-4508-80d3-c24625b2c789/a/-/datasets/48f810f4-9733-484e-b7e3-81f2615539f7/compare?selectedSessions=15eeabe0-2809-419e-a531-c408c8bfd593&source=15eeabe0-2809-419e-a531-c408c8bfd593) · [逐题定位与对照](../../specs/035-native-companion-traces/acceptance.md#执行结果和逐题入口)

可以从 [T10](https://smith.langchain.com/o/9597b6cd-7a50-4508-80d3-c24625b2c789/projects/p/15eeabe0-2809-419e-a531-c408c8bfd593/r/01a26d76-b271-7691-8890-a75d6b7d7a00) 开始。打开 `model.speech` 看模型写出了什么，再查 `citation.check` 和 `delivery`。这次两份材料都取到了，正确的 75% 在校验时被拦截。筛选 `badcase = 1` 可看自动检查发现的差异。也要查看 `needs_review = 1` 的记录，例如 P01 只有固定缺证提示，自动检查未把它判为回复合格。

打开本地报告，可按题号搜索或用 `#T10` 直达。左侧可筛选差异和待复核。选题后先看模型给出的文字、校验处置与读者实际看到的答复，再按需展开相应步骤。只有内容经过确切检查才下结论，召回效果、观点独立性和讨论价值仍需人工复核。

| 位置 | 能核对的内容 |
| --- | --- |
| discussion.ask | 原问及本轮动作。授权提示、批准或拒绝分别留下记录 |
| graph.interpret → intent.parse → model.plan | 实际输入、模型返回的规划文本和宿主应用范围限制后的规划。无法解析时保留原输出与失败状态 |
| graph.desktop 等 → reading.retrieval → 工具 | 模拟端实际收到的参数和返回值。回看候选只记数量，获准旧话才可出现在该轮模型输入 |
| model.speech | 具体伙伴的系统消息、允许的上下文、证据、原始发言、用量和结束原因 |
| citation.check | 每次发言内从 1 起算的段落编号、引用号与处置原因。流式处理时节点可能出现在模型运行内部，最后一个缓冲段可能在模型运行之后 |
| delivery、score.* | 实际落盘的可见答复与意图、工具、回复、权限等适用判据。保留未执行、失败和待复核 |

例如，如果模型输出 `60 ÷ 80 = 85%`，有来源编号也会因 `unsupported_percentage` 被拦截。若它根本没写计算段，则不会凭空生成一次拦截。模型输出仅记录 API 返回的文本字段，不包含隐含推理。原始候选仅用于隔离评测，永远不会由评测器补到桌面读者可见的回复里。

## 默认演练

`npm run eval:companion-trace` 在本地跑 96 题，结果进 `.companion-reports` 的新目录。可加 `-- --cases I06,T10 --out 新目录`。模型和资料均模拟，不加载真实服务凭据。用 `node --import ./scripts/offline-env.js --test tests/native-*.test.js tests/companion-guard-035.test.js` 核对反例。

## 真实试点

`npm run eval:companion-trace -- --live --out 新目录` 默认准备跨 8 类的 9 题，启动后先等输入授权。可显式指定题号。G08、F05、F06 含受控中断，保留在模拟组。W04 由设备关闭分支处理。不得直接沿用上次清单、旧预算或其他服务的许可。

1. 用原始 030 合成场景创建隔离的讨论。图会停在每个即将生成的节点前。先展示本批 `requests-N.json`、服务和预算，产品负责人确认后，操作人才能输入本批摘要。未批准时输入其他值结束，不能自动接受。审批时间包含在父级和 authorization 中，模型时钟从批准后才开始。
2. 对每道题逐次使用 LangChain 序列化的真实请求，按完整内容核对。模型传输线程固定使用项目指定的 `https://api.deepseek.com/chat/completions`。请求按顺序发送，不并行或自动重试。资料端均为内存模拟，绝不搜索真实网页或私有知识库。
3. 规划原文在同一个图里经过解析、限域、取证，再由宿主给出下一次真实输入。这个输入需另行展示并批准，进入下一阶段时不再调用前面的模型。相同题面在不同题之间不复用生成。每一题都保留自己的调用。用量缺失、异常或超限停止余项。已完成的外部调用不得直接重跑。
4. 按[官方峰时未命中价](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)每百万输入 2 元、输出 8 元，单次预留输入 12,000 token，输出上限 1,024 token。序列化正文上限 10,000 UTF-8 字节，消息封装留出余量。单次预留 0.032192 元，默认 9 题一个版本合计至多 18 次，向上取整至 0.58 元。预算只涵盖本次明确批准的范围。
5. 同一目录下的 `result.json` 和 `index.html` 分别为本地记录和交互报告。层级保留实际起止时间，模型之外的父节点可能包含同批其他题目的等待。按模型节点核对服务用时。

## LangSmith

`node evals/companion-trace/smith.js --input 结果.json --preview 新预览.json` 仅在本地投影。完整清单中包含原始规划、校验前的候选及判据，须另行展示并获得批准。模拟结果仅支持本地预览。核准的真实报告在 full 模式下可沿用同一对路径，加 `--approved 批次摘要`，依次配合 `--operation results`、`--operation traces`、`--operation verify` 执行。

根结果按[官方实验导入格式](https://docs.langchain.com/langsmith/upload-existing-experiments)创建。每批使用独立题集，避免不同试点范围错配。子节点按[官方层级](https://docs.langchain.com/langsmith/run-data-format)绑定已核对根。时钟分辨率为毫秒，API 要求结束晚于开始，对同毫秒完成的节点显示最小正窗口，同时保留 measured 原始时间。回读核对所有题的输入、输出、评分、父子关系、节点内容和时间。失败保留本地记录与回执，不自动重发或重跑模型。
