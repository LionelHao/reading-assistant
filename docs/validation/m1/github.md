# 知识库同步验证

## 固定读取和安全边界

以私有仓库 LionelHao/dev-brain 的 main 提交 53cb0d8d60b835b6c22435bc0ebbef70e90d8fbc 为基线，回读 AGENTS.md 和属性规范。写入实验使用另一个私有仓库 LionelHao/reading-assistant 的临时分支，测试内容均为合成资料。两个仓库的 main 保持原提交。临时分支已删除，回读为 404。 [固定版本规则](https://github.com/LionelHao/dev-brain/blob/53cb0d8d60b835b6c22435bc0ebbef70e90d8fbc/AGENTS.md) · [API 实测记录](./github-evidence.jsonl)

## 实测

| 检查 | 结果 |
| --- | --- |
| 固定仓库和规则版本 | 私有仓库、默认分支、main SHA 和两个规则 blob 均回读成功。 |
| 一次提交持久化多文件 | 使用 GraphQL createCommitOnBranch 写入 8 个实验文件，一次读到完整树。 |
| 旧分支头写入 | 使用第一次提交前的 expectedHeadOid，再次提交被 GitHub 拒绝，错误为 STALE_DATA。分支头保持首次提交。 |
| 回读和无冲突重试 | 用固定提交树读取 8 个 blob，字节均相同。以回读的新分支头提交另一个路径，重试成功。 |
| TXT 全文 | 176,010 字节的 GB18030 原文件含 CRLF。原始文件回读一致，三个二进制分片按序重建后也与原始 SHA-256 一致。 |
| 临时分支清理 | 删除后回读分支为 404。保存提交 SHA、本地 API 结果和验证记录。 |

## 首版写入方案

- 无明确项目的网页和 TXT 提取记录进入 00-Inbox/Clippings/。已定项目的资料归入 10-Projects/<项目>/参考/，原始 TXT 与可检索的 UTF-8 文本记录关联保存。PDF 归档用按页标注的提取全文，二进制留在应用。检索接入须为 TXT 原文和收件箱补齐来源，现有默认索引只覆盖规定范围的 Markdown 和蓝图。
- 授权后，提交获批讨论至项目“讨论”子目录，观点至“观点”子目录。讨论及观点采用稳定会话标识和授权范围，观点链接到讨论和原文。项目归属来自用户允许的会话归档请求。
- 常规资料采用 GraphQL expectedHeadOid 原子提交。遇分支变化先回读 main 并按内容标识对账。无碰撞时按新头重试，有冲突时保留可复查的待同步状态。重复请求若已存在相同哈希直接回读，省略重复提交。
- 首版优先用单个原始 TXT。超限按可逆分片、顺序和总哈希保存，提交大小过大时通过预创建 Git blob 和树发布，最终只推进一次分支头。此次实测覆盖 176,010 字节原始文件及三个分片，GitHub 的 100 MiB 单文件上限和超大请求的事务策略是 M4 实测项。 [GitHub 分支提交接口](https://docs.github.com/en/graphql/reference/commits#createcommitonbranchinput) · [GitHub 文件大小限制](https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github)

正式路径以及命名在 M4 通过真实项目的受控验收。现阶段的写入结论来自隔离验证，dev-brain 用于只读规则和项目结构校验。
