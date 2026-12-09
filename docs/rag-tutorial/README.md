# 从项目文档到可引用的回答

接着[前三课](../agent-tutorial/README.md)，这次用同一个问题贯穿各课。**修改提示词后，怎样更新清单？** 先在仓库里找到依据，再让模型据此作答。整个练习独立于桌面书架和 iCloud。

在仓库根目录运行，要求 Node.js 22.18 或更新版本。首次安装依赖用 `npm ci`。每课在 GitHub 打开对应提交，从下表的教程进入代码，再按练习核对结果。

| 课次 | 动手做 | 检查结果 |
| --- | --- | --- |
| [04](04.md) | `npm run rag -- documents` | 资料来源与版本 |
| [05](05.md) | `npm run rag -- split` | 行号与重叠范围 |
| [06](06.md) | `npm run rag -- embed` | 本机模型版本和向量维度 |
| [07](07.md) | `npm run rag -- index` | SQLite 索引与复用数量 |
| [08](08.md) | `npm run rag -- search '修改提示词后，怎样更新清单？'` | 比较关键词、向量与混合结果 |
| [09](09.md) | `npm run rag -- ask '怎么管理提示词？'` | 预览消息与检查引用 |
| [10](10.md) | `npm run rag -- graph '修改提示词后，怎样更新清单？'` | 检查 LangGraph 分支 |
| [11](11.md) | `npm run rag -- eval` | 核对检索命中与引用，选做 LangSmith 追踪 |

## 选一条练习路径

- 已有本机 Ollama 和 `bge-m3:latest` 时，按表格顺序执行。文档、向量和数据库都留在本机。
- 无本机模型时，跳过第六课的真实向量练习。第七课用 `npm run rag -- index --keyword`，第八至十课在命令末尾加 `--keyword`。第十一课评测不依赖事先建库。
- 每次修改资料后重跑建库命令。索引只存在于本机的 `.reading-rag/index.sqlite`。从 GitHub 新克隆的仓库需要先建库。
- 只有 `ask` 和 `graph` 的 `--generate` 会调用生成模型。只有 `graph --trace` 会按配置启用远程观测。发送前先用默认预览核对资料范围。

整个流程的[规格与验收记录](../../specs/010-rag-tutorial/spec.md)也在仓库中。阅读每课提交时，先看教学文档和测试，再看实现。
