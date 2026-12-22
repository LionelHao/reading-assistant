# 阅读助理提示词

每条固定提示和工具说明在这里保留一份 Markdown 正文。按 [版本清单](manifest.json) 的 `id` 查找文件、用途、消息角色、适用平台、必需变量、输出契约和关联测试。用户问题、原文、工具返回值与凭据不放入模板。业务逻辑决定检索权限、预算、引用编号和归档授权。

| 目录 | 负责的内容 |
| --- | --- |
| [agent](agent/) | Mac 和共用工作区的普通阅读讨论、多人共同查阅、本场历史压缩 |
| [writing](writing/) | 写作讨论、起草、建议与改写，共用写作边界 |
| [discussion](discussion/) | 兼容讨论、教材定位、检索改写、比较、补答和整书概览 |
| [companions](companions/) | 阅读伙伴名册、每位伙伴的 `SOUL.md` 以及共用的发言、建议和回顾规则 |
| [delivery](delivery/) | 独立判断、限定选段、查证与评价并存时的发言要求和本轮证据标识 |
| [chapter](chapter/) | 章节提取、合并、配额和纠错 |
| [archive](archive/) | 归档建议、已授权讨论的压缩和观点提炼 |
| [web](web/) 与 [model](model/) | 网页导入、模型连接测试、字符统计示例和试用系统消息 |
| [tools](tools/) | 工具及参数的模型可见说明 |
| [portable](portable/) | 桌面与 iPhone 共享的回答模板、手机回退消息和连接测试 |

普通阅读的[伙伴回答](agent/answer.md)和[共同查阅](agent/shared.md)都注入[资料范围与查阅规则](agent/rules.md)。每次输入里的 `sources` 由宿主动态生成。`list` 的 `vault` 入口只列仍可用的个人资料。目录和文档的 `ref` 仅在这次提问内有效，引用须用实际证据的 `number`。写作讨论采用 [common](writing/common.md) 与 [discuss](writing/discuss.md)，另用 `writing_search` 选择资料。见[规格 099](../specs/099-vault-list/spec.md)。

旧版桌面伙伴协议中，`goal` 表达回答目的，`discussion` 只取 `reflect` 或 `explore`。证据的 `number` 与分组的 `sources` 使用同一格式，例如 `[本轮1]`。发言原样引用这个标识，宿主核验后才显示为 `[1]`。历史副本中的 `〔旧引1〕` 不可复用。变更格式时同步核对[渲染测试](../tests/citations-052.test.js)和[发言校验](../tests/mixed-052.test.js)。

## 维护阅读伙伴的人格

每位内置伙伴在 `companions/<id>/SOUL.md` 里写明自己重视什么、偏爱哪类材料、如何判断、容易误判什么、什么证据会让自己改口。比如明辨会先分辨读者是在担心还是在下断言。读者缩小了主张，明辨就应撤回相应的异议。

| 伙伴 | 人格文件 | 先看什么 |
| --- | --- | --- |
| 博远 | [boyuan/SOUL.md](companions/boyuan/SOUL.md) | 两个场景的共同之处与类比的限度 |
| 砚秋 | [yanqiu/SOUL.md](companions/yanqiu/SOUL.md) | 字义和说话者的处境 |
| 问川 | [wenchuan/SOUL.md](companions/wenchuan/SOUL.md) | 读者自己的措辞和问题里藏着的假设 |
| 明辨 | [mingbian/SOUL.md](companions/mingbian/SOUL.md) | 论据能支持多强的结论 |
| 知行 | [zhixing/SOUL.md](companions/zhixing/SOUL.md) | 谁承担行动的代价，还能否回头 |
| 求真 | [qiuzhen/SOUL.md](companions/qiuzhen/SOUL.md) | 哪项观察能区分几种解释 |

调整随应用提供的内置人格时只改对应正文，按下节更新版本、核对差异并重启桌面应用。人格文件全文会进入该伙伴的系统消息。不要写入编辑批注、私人资料或凭据。正文没有变量，也不继承其他模板。共同的证据和发言规则见 [speak.md](companions/speak.md)。读者的授权、模型和工具由宿主管理。

新增内置伙伴时，先在[名册](companions/profiles.json)末尾添加唯一的稳定 ID、姓名和简介，首项是初始默认伙伴。创建对应的 `SOUL.md`，在清单里用 `companions.<id>` 注册为桌面 `fragment`，变量列表留空，补齐契约与评测。共用规则的 `speak`、`explore`、`suggest`、`memory`、`reflection`、`identity` 已保留。改名时保留 ID，并核对正文中的自称。历史发言沿用当时的署名。

### 本机编辑

读者可在 [Mac 伙伴管理](../specs/049-companion-editor/spec.md) 中单独编辑。主进程在 `userData/companions/custom/<id>/SOUL.md` 保存自建档案，在 `overrides/<id>/SOUL.md` 保存内置改动。文件头与正文一起校验和原子替换。目录下的 `profiles.json` 只索引摘要，启动时可以重建。请用界面保存以更新版本和校验值。

本机编辑器将名字与思考偏好分开。发言时由 [identity.md](companions/identity.md) 一次性填入名字和序列化的偏好。正文中的占位符作为普通文字保留。未改动的内置人格继续原样渲染。候选、取证和工具权限留在宿主。

## 修改一条提示

1. 更新关联的 [Spec](../specs/002-prompt-management/spec.md) 和验收案例，再编辑 Markdown。文件中的标题、空白及代码块都会发给模型。正文用 UTF-8，统一使用 LF 换行，最后一个换行不计入模板。
2. 变量写作 `{{name}}`，在清单的 `variables` 中逐项声明。替换只进行一轮。证据对象继续由调用方序列化为单独的用户消息。桌面上的 `extends` 将同角色的父模板和本条正文以单个换行拼接，跨端模板使用独立正文。
3. 在仓库根目录运行 `node scripts/check-prompts.js --update`。检查清单差异，确认变更模板及所有受影响子模板的版本和 SHA-256 已更新。哈希覆盖展开继承后的模板，排除运行期变量值。章节模板变更会同时增加一次 `chapterPromptRevision`，防止继续使用旧批次结果。
4. 运行 `node scripts/check-prompts.js`、`node --test tests/prompts.test.js tests/selection-context.test.js` 和清单关联的业务测试。触及跨端内容时加跑 `ios/Tests/check.sh` 与 `ios/Tests/check.sh --shelf-roundtrip`。打包时 Xcode 复制清单及整个 portable 目录，手机无需安装 Node 或拉取远程模板。
5. 在同一变更中提交正文、清单、测试和验收记录。回滚时恢复对应版本的代码和清单。对照模型表现时记录模板 ID、版本和哈希，`metrics` 不发送正文。仅在显式开启 [LangSmith full](../src/main/ai/observability/README.md) 时上传当次实际渲染的消息与问答，不批量上传模板库。

## 新增模板

除上述人格文件外，在对应目录创建 Markdown 文件，清单 ID 使用 `目录.文件名`，例如 `discussion.locate` 对应 `discussion/locate.md`。按现有条目填齐元数据，初次登记可把 `sha256` 填为 64 个零并设 `version` 为 1，再运行更新命令。含 `ios` 的条目只放在 portable 目录。桌面通过 `prompt(id, vars)` 读取正文，通过 `promptMetadata(id)` 获取无正文的版本标识。

## 章节组合版本

`chapter.study` 在运行时组合提取或合并指令、阶段配额和可选的纠错指令。清单中每条记录保留自己的文件版本与模板哈希。运行追踪中的 `promptMetadata('chapter.study')` 使用与缓存相同的 `chapterPromptRevision`，并对所有章节模板按 ID 排序后的 `[id, version, sha256]` 列表计算 SHA-256。更改任一章节片段均可在运行记录中区分，重排清单和调整其他场景不会改变该标识。
