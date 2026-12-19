# 在 LangSmith 查看一次桌面操作

## 开启开发追踪

仅对允许上传到目标云端项目的资料启用 `full`。该模式会发送实际参与调用的阅读原文、个人笔记、问题、对话历史、工具数据和模型输出。请使用独立的开发项目和测试资料。凭据过滤不能识别所有藏在自然语言中的敏感信息。

在仓库根目录的本机 `.env` 中修改以下四项，保留已有的模型设置。将第二项填为自己的 LangSmith 密钥，勿提交到仓库。不要用模型密钥代替。

```dotenv
READING_LANGSMITH_MODE=full
LANGSMITH_API_KEY=
LANGSMITH_AGENT_ID=reading-assistant
LANGSMITH_AGENT_ENVIRONMENT=local
```

1. 完全退出桌面应用，执行 `npm start`。终端应显示 `LangSmith full 已启用`。这行提示只确认配置已加载。系统环境若已有同名变量，优先使用系统值。
2. 用合成资料发起一次讨论，等这一轮结束后，在 LangSmith 中打开 `Reading Assistant → Tracing → Local`，找最新的 `reading.discussion.ask`。连接测试会单独出现为 `reading.model`。
3. 展开子运行。一次需要书架和项目检索的讨论可能包含下面这些步骤。仅查看选区的提问可能直接回答，未执行的工具和检索不会凭空出现。

```text
reading.discussion.ask
├─ reading.graph.answer
│  └─ reading.model
├─ reading.graph.tools
│  └─ search_reading_library
│     ├─ reading.retrieval
│     └─ reading.retrieval
└─ reading.graph.grounded_answer
   └─ reading.model
```

| 运行 | 在 full 中查看 |
| --- | --- |
| 提问与图节点 | 根运行的 `inputs.question`、`outputs.reply`，以及本轮实际执行的路由和步骤 |
| 每次 `reading.model` | `inputs.messages` 是发给模型的消息序列，含系统指令、允许的历史、上下文和工具回复。`inputs.tools` 是工具声明。`outputs.choices[0].message` 包含生成内容和模型提出的工具调用，流式片段在此合并。服务返回的拒答或推理字段也可能出现 |
| 检索 | `inputs.query` 与 `outputs.documents`。每条文档的 `page_content` 是命中原文，`metadata` 标识来源和位置。空数组表示未命中 |
| 工具 | 用 `tool_call_id` 对照模型提出的调用，查看参数、结果或拒绝状态。网页提取只记录执行结果摘要，不上传原始 HTML 或宿主提供的网址 |
| 其他入口 | 试用 `reading.trial`、网页 `reading.web_import`、章节 `reading.chapter`、授权提炼 `reading.archive`。展开查看各阶段的模型调用 |

运行记录遵循 LangSmith 的[调用层级](https://docs.langchain.com/langsmith/run-data-format)、[模型消息](https://docs.langchain.com/langsmith/log-llm-trace)及[检索文档](https://docs.langchain.com/langsmith/log-retriever-trace)格式。通过 `route`、`node`、`phase`、`promptId`、`promptVersion`、`promptHash` 和 `modelHash` 比较耗时、首字延迟、停止原因与用量。服务未返回用量时留空。引用统计只反映编号和分组覆盖，结论是否有依据仍需查看原文。

## 模式与数据边界

| READING_LANGSMITH_MODE | 云端行为 |
| --- | --- |
| `off` | 默认。不会向 LangSmith 发请求，照常记录本地指标 |
| `metrics` | 运行层级、状态、时间、版本摘要、用量和质量计数。输入输出均为空对象，不含模型名称、问题、回复或资料正文 |
| `full` | 在指标基础上加入上表的逐步输入输出和模型名称。远程开关与本地“记录完整内容”互相独立 |

- 模式区分大小写。新变量未定义时，旧的 `READING_LANGSMITH_METRICS=1` 仅启用 `metrics`。空值、未知模式或缺失独立密钥会关闭远程追踪。改成 `off` 并重启可停止新上报，不删除已上传的数据，也不补传历史。
- 在 LangSmith 的 **Connect an agent** 中注册已有应用，按页面给出的 Agent ID 和环境填写。示例使用 `reading-assistant` 和 `local`。地址须成对出现，不能与 `LANGSMITH_PROJECT`、`LANGCHAIN_PROJECT` 或 `LANGCHAIN_SESSION` 混用。配置无效时停止上报。仅在两项 Agent 变量都不存在时沿用旧的 `LANGSMITH_PROJECT`，未指定项目则默认使用 `reading-assistant`。详见[官方 Agent 配置说明](https://docs.langchain.com/langsmith/create-an-agent)。
- 桌面启动先加载 `bootstrap.ts`，关闭 LangChain、LangGraph 自动追踪。应用仅提取当次操作需要的字段，不导出整个图状态、书架、本地追踪文件、请求头或原始异常。已知密钥、常见凭据和签名参数在调用 SDK 前过滤。异常深度、超大内容或不安全字段可能被省略或替换为 `[REDACTED]`。
- 独立 SDK 仅向 `https://api.smith.langchain.com/runs/batch` 上报，拒绝重定向，忽略自定义端点。其他区域或私有部署请保持关闭。密钥只用于相应服务的鉴权。
- 每次操作结束后异步上报一批，无逐字实时推送。并发批次上限为 16，退出时最多等待 1.5 秒。断网、拒收、拥塞和进程提前退出可能造成记录缺失。检查终端的未送达提示、密钥权限和项目名。不会重发模型请求或在本地另存待上传正文。

## 本地记录

主进程在用户数据目录的 `telemetry/` 下写入以下记录。

| 文件 | 用途 |
| --- | --- |
| `discussion-traces.jsonl` | 每轮讨论一条 JSONL v1，含路由、图节点、检索、模型、补检和引用统计。问答追踪看板继续读取这个文件。 |
| `model-metrics.jsonl` | 每次独立模型调用一条记录，覆盖网页导入、试用、连接测试、章节和授权提炼。讨论内的模型步骤只记在该轮追踪。 |
| `model-content/` | 只有本地“记录完整内容”开启后，后续讨论的模型请求正文、回复、推理字段和工具参数才会单独保存，且不含鉴权头。Mac 普通讨论包括实际发送的本场历史、工具结果、未引用摘录与压缩摘要。关闭开关停止新记录。 |

Mac 普通讨论带本场历史、工具结果或历史压缩的调用，即使是 `full` 也不上传这次模型交换。远程根节点原有的本轮问题和最终答复不受本机开关影响。

两个 JSONL 文件分别按 5 MiB 轮转，保留当前文件和上一份 `.1`。新建文件权限为 `0600`，完整内容随所属追踪一起清理。用量缺失时不填零。模型标识 `modelHash` 是配置中模型名称的 SHA-256，适合比较同一配置名下的运行，不包含服务地址，无法识别供应商在同名模型下部署的不同权重。

## 离线验证

运行 `npm run check` 检查模式优先级、实际 SDK 序列化数据、并发隔离、失败和取消、隐私及本地兼容性。再运行 `npm run check:electron` 和 `npm run check:electron -- --full-trace`，分别验证真实桌面窗口默认关闭与完整上报。使用合成数据和模拟网络，无需真实密钥。详见[规格 008 验收记录](../../../../specs/008-langsmith-tracing/acceptance.md)。
