# M4 授权归档与文本同步

macOS 开发版已实现授权归档和全文同步。Lionel 确认 M4 正式知识库端到端验证通过后，已合入 GitHub `main` 并回读确认。 [M4 合入提交](https://github.com/LionelHao/reading-assistant/commit/573df479463ef966e11d434c9b7241933b337a2c)

M4 阶段规划、对话授权、文本同步和项目归档已由 Lionel 验收。M4 整体验收已串行复跑正文同步、授权、重试和写后索引及引用，并由 Lionel 确认通过。 [整体验收](./stage-recheck.md) · [阶段规划](./plan.md) · [对话授权复测](./authorization-recheck.md) · [文本同步复测](./text-sync-recheck.md) · [项目归档复测](./project-archive-recheck.md)

## 验收路径

1. 打开左栏「知识库同步」，点击「读取项目」。应用会读取私有仓库的项目目录。启用同步会补同步书架已有资料，随后同步新导入资料。明确选择项目时写入项目参考目录，默认写入 `00-Inbox/Clippings/`。
2. 选中一段原文发起讨论，积累可提炼的观点。在 Agent 提议保存后核对轮次，或点击「保存为项目观点…」主动发起。点「暂不保存」并重新打开这一段，完整本地讨论仍然可见。
3. 另一次提议中，选择目标项目并点击「同意提炼并归档」。同步完成后，从讨论面板打开 GitHub 回执，核对项目中的完整获批讨论、观点笔记、来源和互链。继续追问不会追加到已归档的那份快照。
4. 在 GitHub 提交中核对网页正文和来源、PDF 提取全文及页码、TXT 原始字节。长文本由分片索引列出拼接顺序、总长度和 SHA-256。发布后再检索新归档的观点，核对引用跳到提交中的对应笔记。

## 已验证

| 检查 | 结果与证据 |
| --- | --- |
| macOS 实机界面和权限 | 用隔离用户目录导入合成 TXT，从选区讨论触发模型提议。关闭同步时无法批准，拒绝后生成观点 0 次、同步任务 0 笔，重新加载可继续看讨论。用生产连接只读核对返回 6 个项目。 [界面截图](./desktop-offer.png) · [实机记录](./desktop-readonly.json) |
| 同意后的完整桌面流程 | 用模拟外部服务运行真实 Electron 界面和 IPC。启用后回填原始 TXT，批准前生成观点 0 次，批准后生成 1 次。在选定项目的同一提交保存两轮完整讨论和观点，回显 GitHub 回执。 [实机记录](./desktop-archive.json) |
| 配置的远程模型 | 用合成讨论验证主动提议和批准后可生成结构化观点。 [模型记录](./agent-evidence.json) |
| 真实 GitHub 并发和回读 | 在代码仓库一次性测试分支中核对提交、并发快进重试、重复重试、同名冲突拦截、缺失出处拦截。回读 4 个原始分片，重建 3,145,777 字节并核对哈希。测试分支已删除，重新查询确认不存在。 [GitHub 记录](./github-evidence.jsonl) |
| 回归 | `node --test tests/*.test.js` 共 10 项通过。`npm run typecheck` 与 `git diff --check` 通过。覆盖获批轮次冻结、失败重试沿用已生成观点、PDF 页码、网页正文、TXT 原始字节、分片还原和常见凭据拦截。 |

上述隔离验证期间，正式知识库 `main` 保持在 `53cb0d8d60b835b6c22435bc0ebbef70e90d8fbc`。

隔离验证目录已清理，验收记录和截图保留。清理前后卷可用空间增加 41,088 KiB。 [清理记录](./cleanup-evidence.json)

## 正式知识库端到端验收

在独立的 macOS 应用资料目录中，仅导入一篇合成 TXT 文章《M4验收样本 青瓷潮汐阀》。选择私有知识库的 `dev-brain` 项目，用真实模型和 GitHub 连接完成以下验证。

| 检查 | 结果与证据 |
| --- | --- |
| 原文同步 | 项目参考目录收到资料说明、全文和 421 字节的原始 TXT。固定提交回读的 TXT 与本机原始字节完全一致，SHA-256 为 `c45f632c53d7d06d960ecc88a8578e61083e46cf0cae245f31a0b71f386a08a1`。 [全文提交](https://github.com/LionelHao/dev-brain/commit/5fc661137fc0fd5bad77971e9ef1ac16378f5ac0) |
| 授权前 | Agent 主动询问是否保存第 1 轮。归档任务数量为 0，GitHub 仍在全文同步提交。 [验证记录](./production-evidence.jsonl) |
| 授权后 | 在应用点击「同意提炼并归档」。一次提交保存完整的第 1 轮提问与回复和独立观点。应用显示「已归档」，回读核对讨论内容和文件互链，确认原文同步提交与归档提交均可从 `main` 访问。 [归档提交](https://github.com/LionelHao/dev-brain/commit/d716cadd34cddf60c3bcb8b96e525228b964dc02) · [界面截图](./production-approved.png) |
| 写后检索 | 应用自动刷新关键词与向量混合索引，版本为 `d716cadd`。在新的讨论中指定 `dev-brain` 项目检索，召回 4 条项目笔记候选，并以引用 `[4]` 从刚保存的观点回答「两个窗口各观察七分钟，两窗均稳定才登记」。引用指向固定提交的第 10–15 行。 [命中的观点](https://github.com/LionelHao/dev-brain/blob/d716cadd34cddf60c3bcb8b96e525228b964dc02/10-Projects/dev-brain/%E8%A7%82%E7%82%B9/%E9%9D%92%E7%93%B7%E6%BD%AE%E6%B1%90%E9%98%80%E5%8F%8C%E7%AA%97%E5%A4%8D%E6%B5%8B%E6%93%8D%E4%BD%9C%E5%86%B3%E5%AE%9A-2bae5584920bb7a8.md#L10-L15) · [回答记录](./production-retrieval.json) · [界面截图](./production-retrieval.png) |

合成样本及其归档保留在 GitHub 供复查。独立应用资料、缓存和临时测试脚本已移除，实测卷可用空间增加 13,316 KiB。 [实测记录](./production-cleanup.json)
