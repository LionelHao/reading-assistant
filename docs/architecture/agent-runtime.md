# 阅读助理 Agent 运行架构

[项目宪法](../../AGENTS.md) · [规格索引](../../specs/README.md) · [架构决策](../adr/0001-agent-runtime.md) · [验收报告](../validation/agent-refactor/report.md)

## 从哪里读代码

原主进程同时负责窗口、服务装配、IPC 和模型试用。一次讨论中的路由、提示词、检索、工具回填和落盘也集中在一个函数中。现在从业务入口沿下表跟进。保留既有同步格式。新增的会话私有字段仅由本机讨论存储访问。

| 入口 | 职责 | 数据与副作用边界 |
| --- | --- | --- |
| [窗口入口](../../src/main/index.js) · [装配](../../src/main/bootstrap/services.js) · [IPC](../../src/main/ipc/reader.js) | 注册静态资源、服务生命周期、主窗口来源检查及连接测试 | preload 只提供具名方法。密钥由主进程读取，子进程环境过滤模型和追踪配置 |
| [讨论应用服务](../../src/main/discussion.js) | 选区与书籍关联、互斥、创建、取消、恢复、重试、提议 | 原子替换讨论文件后发送增量。窗口失联不会撤回已经保存的终态。同步服务负责入队和恢复 |
| [Mac 讨论图](../../src/main/ai/graphs/reading-agent.ts) | 直接发言或查阅后继续，统一安排多人轮次 | 仅保存下一步的图状态，宿主执行权限和预算 |
| [旧版兼容与回看图](../../src/main/ai/graphs/discussion.ts) · [运行端口](../../src/main/ai/graphs/ports.ts) | 编排范围、检索、生成、补证和结束 | 单次调用的信号、宿主服务和回调通过运行上下文传递。图状态只在内存中使用，不额外持久化原文 |
| [领域规则](../../src/main/domain/) · [检索器](../../src/main/ai/retrievers/reading.ts) | 解析书名、追问、章节比对，转换 LangChain Document | 单源使用 BaseRetriever。分组查询由 RunnableLambda 保留空组、置信度和章节提示。资料版本、页码、偏移和项目定位随候选返回 |
| [模型](../../src/main/ai/models/) · [消息桥接](../../src/main/llm.ts) · [工具](../../src/main/ai/tools/registry.ts) | LangChain BaseChatModel 适配兼容接口，处理 SSE 分片、工具 ID、用量与停止原因 | 严格 Zod 参数同时生成工具声明和执行校验。工具结果按调用 ID 关联，原始参数保持不变。单次模型请求最多 60 秒，调用者可提前截止 |
| [章节图](../../src/main/ai/graphs/chapter.ts) · [提炼图](../../src/main/ai/graphs/archive.ts) | 章节提取与归并、观点生成与校验 | 宿主保管 SQLite 断点和批准快照，图无发布能力 |
| [共享检索](../../src/shared/reading-rag.cjs) · [提示目录](../../prompts/README.md) | 两端共用范围判断、检索、证据与消息 | Electron 注入本地模板。iPhone 从包内读取同一份 Markdown，通过 JavaScriptCore 离线检索，继续使用 Swift 直连用户模型 |
| [追踪适配器](../../src/main/ai/observability/README.md) | 本地 OpenTelemetry 与独立的 LangSmith 客户端 | 远程 off、metrics、full 与本地内容开关独立。按异步调用关系组织运行，操作结束后一次上报。网络故障不会导致再次生成 |

## Mac 普通讨论

[规格 060](../../specs/060-reading-agent/spec.md) 覆盖选区、文章和整本文档。跨场回看和思想回顾保留独立授权。旧评测宿主显式指定规划器，仍能复查原协议。普通讨论遇到问题不会调用旧流程重新生成。

```mermaid
flowchart TD
  Start[保存提问] --> Memory[读取本场获准历史]
  Memory -->|超过 72 KB| Compress[一次模型压缩]
  Compress --> Decide
  Memory -->|未超限| Decide{模型决定下一步}
  Decide -->|回答或澄清| Stream[流式保存和显示]
  Decide -->|工具调用| Gate{权限与预算}
  Gate -->|需要工作笔记授权| Ask[暂停等待用户]
  Ask -->|同意| Read[执行工具]
  Ask -->|拒绝| Collect
  Gate -->|已允许| Read
  Gate -->|禁止| Collect
  Read --> Collect[返回资料或具体状态]
  Collect -->|尚有轮次| Decide
  Collect -->|已达三轮| Answer[关闭检索直接作答]
  Decide -->|多人取材完成| Answer
  Answer --> Stream
  Stream -->|双方独答完成并开启交叉讨论| Decide
  Stream -->|完成或停止| Save[终态入队一次]
```

- 多人各自独答，交叉讨论最多两次回应，所有发言合用三轮查阅。单人可在首次模型调用中直接作答。第三轮查阅后仍可使用该轮资料。
- 来源限制约束新增查阅。保留本场的合法历史及已读本地摘录，超长时共享压缩结果和近期两轮原话。工作笔记主动开关与历史使用权限分别执行。私有资料只在本机保存，撤权后连同可能转述的发言一起排除。
- 引用按发言绑定，点击时才根据保存的来源和当前权限定位。Markdown 原样保留，归因和完整性由离线评测检查。第三轮完成后轻提示一次归档，取得明确同意后才提炼。
- 主动取消和窗口关闭共享 AbortSignal。等待已开始的原子写入结束，保留已显示内容。进程重启将未完成轮次标为 interrupted。用户重试新建带 retryOf 的记录，禁止隐式重发。已完成回复不受归档提议错误影响。

## 其他模型工作流

| 操作 | 允许的行为和停止条件 |
| --- | --- |
| 章节提炼 | 将原文批次提取为带出处的草稿，按四路归并。每批校验引用，格式或引用无效时仅补试一次。每个已完成节点沿用原 SQLite 键。取消后复用已成功的批次 |
| 保存观点 | 模型只能提出建议。点击批准时冻结截至指定轮次的快照。图检查批准时间和末轮 ID，超过 24,000 字符时按 20,000 字符分段，最后校验标题与 Markdown。同步队列复用任务和已生成结果，负责 GitHub 写入与删除 |
| 网页导入 | 仅接受无参数提取工具，模型无法替换目标网址。宿主验证公开地址及重定向，模型不可用时本地解析 |
| 模型试用与连接 | [试用](../agent-tutorial/README.md)只允许 `count_text` 和 `count_occurrences`，最多一次工具回填。连接测试禁用工具，15 秒截止。两者都通过统一模型适配器 |

## 如何继续迭代

先按 [规格模板](../../specs/templates/) 写出触发问题、允许来源、可见结果、调用上限和失败处理。新增来源时在检索适配器内转换位置，补来源禁止访问测试和引用回读。新增分支应同时更新图的条件边、观测枚举、看板名称和离线样本。更改固定指令时按 [提示管理指南](../../prompts/README.md) 更新正文和清单。真实评测按 [评测指南](../../evals/README.md) 单独安排预算。

运行 `npm run check`。涉及窗口时执行 `npm run check:electron`，涉及共享资源和跨端契约时在 Apple Silicon Mac 上执行 `npm run check:ios`。CI 仅运行隔离测试。当前六题对照仍有 D1 两处目标未召回，后续优化应先定位候选缺失，再评估额外查询的收益和成本。
