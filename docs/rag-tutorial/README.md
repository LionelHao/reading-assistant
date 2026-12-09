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
