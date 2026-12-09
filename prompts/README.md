# 阅读助理提示词

每条固定提示和工具说明在这里保留一份 Markdown 正文。按 [版本清单](manifest.json) 的 `id` 查找文件、用途、消息角色、适用平台、必需变量、输出契约和关联测试。用户问题、原文、工具返回值与凭据不放入模板。业务逻辑决定检索权限、预算、引用编号和归档授权。

| 目录 | 负责的内容 |
| --- | --- |
| [discussion](discussion/) | 普通讨论、教材定位、检索改写、比较、补答和整书概览 |
| [chapter](chapter/) | 章节提取、合并、配额和纠错 |
| [archive](archive/) | 归档建议、已授权讨论的压缩和观点提炼 |
| [web](web/) 与 [model](model/) | 网页导入、模型连接测试、字符统计示例和试用系统消息 |
| [tools](tools/) | 六个工具及字符统计参数的模型可见说明 |
| [portable](portable/) | 桌面与 iPhone 共享的回答模板、手机回退消息和连接测试 |

## 修改一条提示

1. 更新关联的 [Spec](../specs/002-prompt-management/spec.md) 和验收案例，再编辑 Markdown。文件中的标题、空白及代码块都会发给模型。正文用 UTF-8，统一使用 LF 换行，最后一个换行不计入模板。
2. 变量写作 `{{name}}`，在清单的 `variables` 中逐项声明。替换只进行一轮。证据对象继续由调用方序列化为单独的用户消息。桌面上的 `extends` 将同角色的父模板和本条正文以单个换行拼接，跨端模板使用独立正文。
3. 在仓库根目录运行 `node scripts/check-prompts.js --update`。检查清单差异，确认变更模板及所有受影响子模板的版本和 SHA-256 已更新。哈希覆盖展开继承后的模板，排除运行期变量值。章节模板变更会同时增加一次 `chapterPromptRevision`，防止继续使用旧批次结果。
4. 运行 `node scripts/check-prompts.js`、`node --test tests/prompts.test.js tests/selection-context.test.js` 和清单关联的业务测试。触及跨端内容时加跑 `ios/Tests/check.sh` 与 `ios/Tests/check.sh --shelf-roundtrip`。打包时 Xcode 复制清单及整个 portable 目录，手机无需安装 Node 或拉取远程模板。
5. 在同一变更中提交正文、清单、测试和验收记录。回滚时恢复对应版本的代码和清单。对照模型表现时记录模板 ID、版本和哈希，`metrics` 不发送正文。仅在显式开启 [LangSmith full](../src/main/ai/observability/README.md) 时上传当次实际渲染的消息与问答，不批量上传模板库。

## 新增模板

在对应目录创建 Markdown 文件，清单 ID 使用 `目录.文件名`，例如 `discussion.locate` 对应 `discussion/locate.md`。按现有条目填齐元数据，初次登记可把 `sha256` 填为 64 个零并设 `version` 为 1，再运行更新命令。含 `ios` 的条目只放在 portable 目录。桌面通过 `prompt(id, vars)` 读取正文，通过 `promptMetadata(id)` 获取无正文的版本标识。

## 章节组合版本

`chapter.study` 在运行时组合提取或合并指令、阶段配额和可选的纠错指令。清单中每条记录保留自己的文件版本与模板哈希。运行追踪中的 `promptMetadata('chapter.study')` 使用与缓存相同的 `chapterPromptRevision`，并对所有章节模板按 ID 排序后的 `[id, version, sha256]` 列表计算 SHA-256。更改任一章节片段均可在运行记录中区分，重排清单和调整其他场景不会改变该标识。
