# 从项目文档到可引用的回答

完整课堂讲解见[《阅读助理 Agent 开发实战》第 1–12 课合订本](agent-rag-course-01-12.md)。可按课次跳转到原始回复、代码变更、演示复盘和自测题。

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
| [12](12.md) | `npm run rag -- compare` | 三路检索、LangSmith 实验对比和模拟 Judge |
| [13](13.md) | `npm run rag -- compare --rerank` | 本机 BGE 重排与同一批 30 条候选的前五对照，先按课文安装模型 |
| [14](14.md) | `npm run rag -- compare --queries` | 模拟改写、多问、HyDE 和 LangGraph 条件路由的真实检索对照 |
| [15](15.md) | `npm run rag -- compare --corrective` | 证据检查、改写重检、模拟回答自检与共享重试和 Token 预算 |

## 选一条练习路径

- 已有本机 Ollama 和 `bge-m3:latest` 时，按表格顺序执行。文档、向量和数据库都留在本机。
- 无本机模型时，跳过第六课的真实向量练习。第七课用 `npm run rag -- index --keyword`，第八至十课在命令末尾加 `--keyword`。第十一课评测不依赖事先建库。
- 每次修改资料后重跑建库命令。索引只存在于本机的 `.reading-rag/index.sqlite`。从 GitHub 新克隆的仓库需要先建库。
- `ask` 和 `graph` 用 `--generate` 启用生成，`graph --trace` 可按配置追踪。第十二课默认仅做本地检索，真实评审和发布实验需要分别显式开启，详见[第十二课](12.md)。

仓库中保留了[第 4 至 11 课的规格与验收](../../specs/010-rag-tutorial/spec.md)及[第 12 课的对照评测规格](../../specs/011-rag-experiments/spec.md)。阅读每课提交时，先看教学文档和测试，再看实现。
