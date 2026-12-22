# 规格索引

从[项目宪法](../AGENTS.md)和[产品思考](../PRODUCT.md)开始。新想法直接更新产品思考，已确认且需要实施的变化再写入编号规格。

复制 [模板目录](templates/) 到下一个三位编号目录，以短横线连接英文主题。先写目标和验收条件，再写设计与任务。运行 `npm run check:specs` 检查引用。完成后按编号记录证据，不能把未测项目标为通过。

| 编号与主题 | 前置规格 |
| --- | --- |
| [000 · 工作区与功能基线](000-current-baseline/spec.md) | 无 |
| [001 · 统一模型与工具](001-agent-foundation/spec.md) | 000 |
| [002 · 版本化提示词](002-prompt-management/spec.md) | 000 |
| [003 · 本地追踪与远程指标](003-observability/spec.md) | 001 |
| [004 · 讨论工作流与证据](004-discussion-workflow/spec.md) | 001、002、003 |
| [005 · 章节与授权归档](005-auxiliary-workflows/spec.md) | 001、002、003 |
| [006 · 离线共享契约](006-cross-platform-contracts/spec.md) | 002、004 |
| [007 · 模型评测与发布判定](007-agent-evaluation/spec.md) | 004、005、006 |
| [008 · LangSmith 端到端追踪](008-langsmith-tracing/spec.md) | 003、004、005 |
| [009 · 模型试用教学](009-agent-tutorial/spec.md) | 001、002、008 |
| [010 · 项目文档 RAG 实践](010-rag-tutorial/spec.md) | 002、004、008、009 |
| [011 · 第十二课 RAG 对照评测](011-rag-experiments/spec.md) | 002、007、008、010 |
| [012 · 第十三课 BGE 重排序](012-rag-reranker/spec.md) | 008、010、011 |
| [013 · 第十四课 查询改写与条件召回](013-rag-query-rewrite/spec.md) | 002、008、010、011、012 |
| [014 · 第十五课 证据纠错与回答自检](014-corrective-rag/spec.md) | 002、008、010、011、013 |
| [015 · 书架索引自愈与混合检索](015-shelf-retrieval/spec.md) | 002、004、008、010、012 |
| [016 · 桌面书架路由与真实调用验收](016-desktop-hybrid-routing/spec.md) | 004、006、008、015 |
| [017 · 桌面显式联网检索](017-desktop-web-search/spec.md) | 001、002、004、006、008、016 |
| [018 · 桌面检索前意图规划](018-desktop-retrieval-intent/spec.md) | 002、004、006、008、016、017 |
| [019 · Mac 个人资料联合检索与知识库更新](019-desktop-vault-rag/spec.md) | 006、008、015、016、018 |
| [020 · 桌面选段主题与资料来源](020-selection-lookup/spec.md) | 004、008、018、019 |
| [021 · 桌面 Agent 意图与检索时机评测](021-intent-evaluation/spec.md) | 007、008、017、018、019、020 |
| [022 · 桌面意图与面试原题质量](022-intent-quality/spec.md) | 004、008、017、018、019、020、021 |
| [023 · 受限本地检索优先与 LangSmith 实操](023-local-priority/spec.md) | 017、018、021、022 |
| [024 · 阅读伙伴与标注讨论](024-reading-companions/spec.md) | 002、004、005、006、008、017、018、019、020、023 |
| [025 · 飞书文章入架](025-feishu-shelf/spec.md) | 005、006、015、019 |
| [026 · 从个人知识库接续过往讨论](026-discussion-recall/spec.md) | 004、005、008、019、023、024 |
| [027 · 统一产品思考的维护入口](027-product-source/spec.md) | 024、026 |
| [028 · 桌面讨论决策流程对照图](028-decision-map/spec.md) | 018、023、024、026、027 |
| [029 · 阅读伙伴评测体系（方向已确认）](029-companion-evaluation/spec.md) | 007、021、022、023、024、026、027、028 |
| [030 · 阅读伙伴评测集（96 个脚本，已确认）](030-companion-cases/spec.md) | 024、026、027、029 |
| [031 · Mac 本地 EPUB 导入与阅读](031-desktop-epub/spec.md) | 000、006、015、027 |
| [032 · 阅读伙伴离线评测](032-companion-eval-runner/spec.md) | 024、026、029、030 |
| [033 · 阅读伙伴回归修复与真实评测](033-companion-regression/spec.md) | 024、026、029、030、032 |
| [034 · 阅读伙伴实验与差异追踪](034-companion-langsmith/spec.md) | 008、021、029、030、032、033 |
| [035 · 阅读伙伴评测的原生追踪](035-native-companion-traces/spec.md) | 008、029、030、032、033、034 |
| [036 · 选段规划冲突与自然语言比例](036-companion-selection-ratio/spec.md) | 018、024、030、033、035 |
| [037 · 思想回顾与长期问题](037-reflection/spec.md) | 002、004、005、006、008、019、024、026、027、030、032、035、036 |
| [038 · 记忆理解与思想发现专项评测（方案评审）](038-memory-evaluation/spec.md) | 026、029、030、032、035、037 |
| [039 · 记忆理解与思想发现题册（96 个情境，已审阅）](039-memory-cases/spec.md) | 026、029、030、032、035、037、038 |
| [040 · 阅读伙伴综合评测（250 题，已确认）](040-companion-250/spec.md) | 007、021、024、026、029、030、032、035、037、039 |
| [041 · 综合评测离线执行](041-companion-suite/spec.md) | 029、030、032、037、039、040 |
| [042 · 跨书联想保留当前划线](042-cross-book-anchor/spec.md) | 018、020、024、033、036、040、041 |
| [043 · 评测题库审阅与批注交接](043-question-review/spec.md) | 027、029、040、041、042 |
| [044 · 划线讨论的质量标注](044-discussion-quality/spec.md) | 004、024、027、029、037 |
| [045 · 长期研究与观点变化](045-longitudinal-research/spec.md) | 005、008、024、026、027、037、038、042 |
| [046 · 本机标注日志与 BadCase 巡查](046-quality-log/spec.md) | 029、040、041、044 |
| [047 · 阅读观点移入思想回顾](047-reflection-viewpoints/spec.md) | 005、027、037、045 |
| [048 · 每位阅读伙伴独立维护 SOUL.md](048-companion-souls/spec.md) | 002、024、027、037 |
| [049 · Mac 阅读伙伴管理与 SOUL 编辑器](049-companion-editor/spec.md) | 002、008、024、026、037、041、045、048 |
| [050 · 桌面讨论意图、证据与发言交付](050-discussion-delivery/spec.md) | 004、008、018、024、026、033、036、042、049 |
| [051 · 讨论交付专项与回归门槛](051-delivery-evaluation/spec.md) | 029、032、035、040、041、046、050 |
| [052 · 真实模型偏差与讨论协议校验](052-discussion-contract/spec.md) | 018、024、026、033、036、050、051 |
| [053 · 联网核查、局部保留与失败标注](053-fact-check-recovery/spec.md) | 044、046、050、052 |
| [054 · 桌面个人项目盘点与划线对照](054-project-inventory/spec.md) | 018、019、020、024、042、050 |
| [055 · 讨论同步期间核验项目目录](055-project-freshness/spec.md) | 019、024、050、054 |
| [056 · 个人项目推荐的取证与分段校验](056-project-advice/spec.md) | 002、050、052、053、054、055 |
| [057 · 项目推荐逐句校验与判断保留](057-project-judgments/spec.md) | 002、050、052、053、056 |
| [058 · 他书观点查找的划线主题与证据边界](058-shelf-topic/spec.md) | 002、018、020、042、050、053 |
| [059 · 桌面阅读伙伴的检索计划与逐项回答](059-discussion-contract/spec.md) | 018、024、042、050、052 至 058 |
| [060 · Mac 阅读讨论的模型工具循环与本场记忆](060-reading-agent/spec.md) | 008、017、024、050、054 至 059 |
| [061 · 写作定位与 Mac 交互初稿](061-writing-workspace/spec.md) | 024、027、037、047、060 |
| [062 · Mac 创作工作区与本机作品](062-writing-workspace/spec.md) | 027、061 |
| [063 · 写作伙伴、讨论与起稿](063-writing-agent/spec.md) | 002、008、049、060、062 |
| [064 · Markdown 改稿、选区讨论和版本](064-writing-editor/spec.md) | 061、062、063 |
| [065 · 写作查阅、入稿授权和观点衔接](065-writing-materials/spec.md) | 047、060、062、063 |
| [066 · 定稿与私人作品库发布](066-writing-publication/spec.md) | 005、037、062、064、065 |
| [067 · 阅读和写作对话的质量标注](067-conversation-quality/spec.md) | 044、046、053、060、062、063、064、066 |
| [068 · Mac 阅读和写作讨论的展开与折叠](068-discussion-layout/spec.md) | 060、062、063、064、067 |
| [069 · Mac 书架封面与桌面界面](069-desktop-design/spec.md) | 060、062、064、067、068 |
| [070 · Mac 应用图标](070-mac-app-icon/spec.md) | 069 |
| [071 · Mac 窗口顶栏](071-mac-titlebar/spec.md) | 068、069、070 |
| [072 · Mac 书架索引提示](072-shelf-index-visibility/spec.md) | 015、069、071 |
| [073 · Mac 书籍与文稿双页预览原型](073-spread-prototype/spec.md) | 031、061、064、068、069、071 |
| [074 · Mac 书籍与文稿双页阅读](074-desktop-spreads/spec.md) | 031、064、068、069、071、073 |
| [075 · Mac 网页与 PDF 双页阅读](075-all-reader-spreads/spec.md) | 000、024、068、071、074 |
| [076 · PDF 划线后原文可读](076-pdf-highlight/spec.md) | 024、075 |
| [077 · Mac PDF 跨页划线与讨论](077-pdf-selection/spec.md) | 024、060、069、075、076 |
| [078 · Mac PDF 跨屏续选](078-pdf-continuation/spec.md) | 075、076、077 |
| [079 · Mac 问答追踪中的模型输入输出](079-local-model-details/spec.md) | 003、008、060 |
| [080 · Mac 全格式跨页划线](080-reader-continuation/spec.md) | 074、075、077、078 |
| [081 · Mac 书架优先使用原书封面](081-file-covers/spec.md) | 031、069、072 |
| [082 · Mac 滑动翻页与页边阴影](082-reader-slide/spec.md) | 074、075、078、080 |
| [083 · Mac 桌面留存书架原件](083-desktop-originals/spec.md) | 000、031、081 |
| [084 · Mac 网页文章封面](084-web-covers/spec.md) | 069、072、081、083 |
| [085 · 个人检索服务与手机接入](085-personal-rag/spec.md) | 006、015、016、018、019、031、055、060、072、079 |
| [086 · iPhone 与 iPad 阅读设计稿（已确认）](086-mobile-design/spec.md) | 006、069、070、075、080、081、082、084、085 |
| [087 · iPhone 与 iPad 通用阅读器及既有 iCloud 书架](087-universal-reader/spec.md) | 006、069、075、080、081、082、084、085、086 |
| [088 · 个人检索部署与独立查阅](088-rag-deployment/spec.md) | 006、055、085、087 |
| [089 · Mac 普通阅读默认查阅与跨场接续](089-natural-reading/spec.md) | 019、024、026、037、059、060、065、085 |
| [090 · Mac 个人知识库读写与关系图](090-vault-workspace/spec.md) | 006、019、026、060、089 |
| [091 · 三端共用个人工作区](091-personal-workspace/spec.md) | 060、062 至 068、085、087 至 090 |
| [092 · iPhone 与 iPad 逐屏精简](092-mobile-polish/spec.md) | 085、087、088、091 |
| [093 · EPUB 三端书架](093-epub-cloud/spec.md) | 031、083、087、091、092 |
| [094 · iPhone 与 iPad 延续 Mac 书页质感](094-mobile-paper/spec.md) | 069、074、082、087、091、092、093 |
| [095 · EPUB 划线、讨论、检索与归档](095-epub-parity/spec.md) | 031、060、085、087、091、093、094 |
| [096 · EPUB 代码块](096-epub-code/spec.md) | 031、074、087、093、095 |
| [097 · 三端固定暖白纸面](097-fixed-paper/spec.md) | 087、091、094、095 |
| [098 · iPhone 与 iPad 伙伴回复的 Markdown 排版](098-mobile-replies/spec.md) | 087、091、094、097 |
| [099 · 讨论中的资料选择与目录查阅](099-vault-list/spec.md) | 002、060、063、065、089、090、091 |
| [100 · 自然问法日常评测与裁判校准](100-natural-evaluation/spec.md) | 007、029、041、060、099 |
| [101 · 三端个人划线与多来源讨论](101-highlights/spec.md) | 060、065、067、077、078、080、087、089–091、095、099 |
| [102 · 定向查阅与最终作答](102-reading-retrieval/spec.md) | 060、065、099、100 |
