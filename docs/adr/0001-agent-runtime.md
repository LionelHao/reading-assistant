# ADR 0001 · 桌面 Agent 的执行与数据边界

2026-12-08 · 已采用 · [运行架构](../architecture/agent-runtime.md)

## 现状与约束

桌面应用已经具有单书分组检索、扫描书 OCR、逐片段落盘、后台章节提炼、GitHub 授权同步和本机追踪。手机离线运行共享检索脚本。重构必须保留已有会话、引用、同步幂等和用户对材料范围的决定权。原仓库没有项目级 AGENTS.md。提示分散在业务逻辑和两种语言内，手工维护的工具声明与执行校验容易出现偏差。

## 已采用的取舍

1. 参照 [Spec Kit 的规格驱动流程](https://github.com/github/spec-kit) 在仓库内维护宪法、规格、计划、任务和验收。使用现有 Node 工具校验编号与验收引用，无额外开发服务依赖。产品范围、数据兼容与权限变化由负责人确认。
2. 使用 [LangChain 模型接口](https://docs.langchain.com/oss/javascript/langchain/models) 和 [检索器](https://docs.langchain.com/oss/javascript/integrations/retrievers)。保留现有 SSE 解码、停止原因和事件桥接，以兼容模型提供方的缓存计数、原始工具参数和局部流式恢复。检索仍用本机 SQLite、BGE-M3 和项目索引，不重建书架。
3. 依据 [LangGraph 工作流与 Agent](https://docs.langchain.com/oss/javascript/langgraph/workflows-agents) 的编排方式，选择有显式停止条件的 StateGraph。模型在允许范围内决定查询内容。固定试用、连接和导入维持短调用链。讨论无自动重放，章节沿用既有断点。避免图检查点和本地文件同时成为事实来源。
4. 固定指令由 Git 版本化，本机启动时校验并装载。资源随应用交付，跨端一致性不依赖网络。移动端继续直接调用模型，避免增加桌面在线或远程代理依赖。
5. 根据 [LangSmith 敏感数据保护文档](https://docs.langchain.com/langsmith/mask-inputs-outputs)，采用更窄的指标白名单。自动回调可能接触整段资料、工具参数和异常。应用先构造无正文的运行记录，再调用独立 SDK。保留本机追踪和单独开启的完整内容记录。远程工作区无法从这些指标回放原始问答。

   2026-12-09 由[规格 008](../../specs/008-langsmith-tracing/spec.md) 修订。上述限制继续适用于 `metrics`。为逐次核对模型上下文，新增显式 `full`，从实际交换和工作流步骤中提取允许的内容，过滤凭据后按父子关系上报。默认 `off`，保留对自动回调的隔离。

## 复核与回退

依赖小版本以锁文件为准。升级时复核 SSE、工具调用 ID、SDK 实际序列化载荷、跨端消息、取消、SQLite 续跑和验收场景。远程指标可单独关闭。若需整体回退，先退出应用，保留书架、讨论、队列和密钥，再一起恢复已验证版本的源码、依赖锁、提示资源和 Xcode 引用。不能仅回退清单或让新旧程序并发写同一书架。详见[同期基线与测量限制](../validation/agent-refactor/comparison.md)。
