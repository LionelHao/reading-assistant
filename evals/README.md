# 阅读问答评测

## 最新日常集 · 自然问法 60 题

运行 `npm run eval` 打开本机题册路径。`npm run eval -- dry-run` 使用模拟模型联调。真实运行、独立复判、争议回填和校准见[使用说明](natural/README.md)。私有题目和原文在本机，旧综合卷和专项入口保留。

## 讨论交付专项

运行 `npm run eval:companions:delivery -- --strict`。52 道合成题比较请求、取证、逐单元校验、可见内容与终态。详见[执行、基线和盲评方法](delivery/README.md)及[模拟对照](../docs/validation/discussion-delivery/after/index.html)。

[规格 052](../specs/052-discussion-contract/acceptance.md) 另有一组随 `npm run check` 执行的离线回归。运行 `node --import ./scripts/offline-env.js --test tests/*-052.test.js tests/delivery-{units,intent}.test.js` 可单独检查规划误填、实际发言消息、引用碰撞、漏核对、数量前提和流式交付。测试只在内存中改变合成用例的规划和原始输出，保留原题及独立判据。

## 阅读伙伴的 250 题综合卷

审题请运行 `npm run eval:questions`，打开[离线题册](questions/README.md)阅读、批注、备份或导出交接单。

运行 `npm run eval:companions:250`。复用原离线评测宿主，分别统计 200 道开发题与 50 道预留题。模拟结果只说明运行与校验，记忆题另列目标材料的覆盖情况。[运行与复核方法](companions/README.md#综合卷-040) · [模拟报告](../docs/validation/companion-suite/index.html) · [复核页](../docs/validation/companion-suite/review.html) · [执行记录](../specs/041-companion-suite/acceptance.md)

## 阅读伙伴的 96 题离线模拟

运行 `npm run eval:companions`，查看控制台给出的本地报告。可用 `-- --case I06` 或 `-- --group WM` 只跑部分场景。全量另跑六项故障对照、历史压力和定位复跑。该命令只支持合成数据与内存传输，真实模型调用预算为零。[运行与复核方法](companions/README.md) · [首次报告](../docs/validation/companion-evaluation/index.html) · [独立复核页](../docs/validation/companion-evaluation/review.html) · [验收记录](../specs/032-companion-eval-runner/acceptance.md)

## 离线回归

运行 `node evals/offline.js`。脚本逐项读取现有 36 个场景的提问，通过真实的讨论服务、LangGraph 和 LangChain 适配器发送给本地模拟传输层。39 个用户轮次覆盖直接问答、补检、分项比较、跨章、整书、追问和选区。检索使用合成材料，结果可验证执行路径和消息边界。不能由此推断真实召回率或回答质量。

运行 `node --test tests/evaluation.test.js` 还会验证选区越界、页内回读、证据计分和用量缺失。

## 真实模型对照

只在已获准将指定教材片段交给配置模型且有调用预算时使用。选用题库对应的 314 页《深度学习入门》PDF，配置模型和本机 Ollama BGE-M3。示例在新建的隔离目录执行默认六题。

```sh
eval_root="$(mktemp -d)"
node scripts/benchmark-book-policies.js "<教材 PDF>" "$eval_root" "$eval_root/current.json" --representative
```

分别在两个待比较的源码版本运行，沿用同一个隔离书架、教材和模型配置，指定不同的输出文件。两版都需要支持相同的评测装配。脚本复用书架混合索引，每次建立新的讨论与追踪目录。保留桌面端共享检索，关闭章节提炼、摘要线索和归档建议。脚本不会套用历史补丁。旧参数 `--adaptive-only` 仍可用于单版本调用。未指定范围时执行六题，`--cases=L2,S1` 指定子集，`--all` 才运行全部 36 题。每个场景可能触发多次模型请求。

| 场景 | 复核重点 |
| --- | --- |
| L2 | 定位和页内偏移能否回读 |
| P2 | 改述与补检后的证据是否相关 |
| D1 | 两项主张是否分别找到证据并实际引用 |
| N1 | 无答案时是否说明缺口，是否编造公式 |
| F3 | 追问是否沿用上一轮的含义及正确出处 |
| S1 | 实际请求是否只含选区原文，回答是否说明证据边界 |

逐题结果保留 `adaptive` 对象。比较 `summary` 中预标注原文命中数、最终引用数、完整引用场景数、调用次数、用量和场景耗时。P50、P95 采用最近秩，六题的 P95 即最大值。缓存命中包含在输入用量内，`missingUsage` 大于零时用量汇总只代表已知部分。只有实际给出目标的场景才参与完整引用计分，缺口提示 `gapSignal` 只是文本筛选信号，需人工核查 N1 和 S1 的回答。测试完整性与通过标准见 [评测规格](../specs/README.md)。

离线评测和真实书籍评测入口均强制关闭 LangSmith 上报，即使桌面开发已配置 `full`。原始结果、讨论和隔离书架含问题、回复或原文片段，只保存在本机。不得上传 LangSmith、提交到仓库或混入自动化日志。保留必要的验收证据与版本哈希，验证结束后按项目宪法清理临时运行副本和可重建索引。

## 桌面意图与检索时机

[第一轮基线](../specs/021-intent-evaluation/acceptance.md) 包含 61 道正式题和 2 道探索题。题面、合成选段和历史放在 `inputs`，标注和评分规则放在 `outputs`。目标只接收输入。题面或标注变化会生成新的数据集名。同一数据集可以保留多次独立实验。

在仓库根目录运行下列免费检查。第一条校验题集，第二条在模拟接收端检查桌面执行、评分与 LangSmith 的实际请求。

```sh
node evals/intent.js
node --import ./scripts/offline-env.js --test tests/evaluation-intent-*.test.js
```

完成授权后，按需逐步运行。只有第一条执行真实模型，沿用本机配置，一轮至多 80 次调用。需要给每轮一个新的结果路径，已存在的文件会受保护。第二条从本地记录生成逐题 Markdown，可离线复核。第三条用 LangSmith 外部实验接口同时登记数据集、预期、各题实际行为与反馈，第四条按回执读取实验计数和均值。

```sh
node evals/intent.js --run ./intent-trial.jsonl
node evals/intent.js --report ./intent-trial.jsonl
node evals/intent.js --publish ./intent-trial.jsonl
node evals/intent.js --verify ./intent-trial.jsonl
```

实验使用真实的桌面讨论图、规划模型和证据引用检查。书架、知识库和公开搜索端口使用合成材料或空结果。能分辨模型规划、宿主约束和实际检索路径。K01–K04 分别模拟新增、修改、删除和不可用时的证据，索引增量刷新另见[规格 019](../specs/019-desktop-vault-rag/acceptance.md)。

发布和远端核验要求项目已显式配置 `READING_LANGSMITH_MODE=full` 和 LangSmith 凭据。常规追踪在评测进程中关闭。发布只发送冻结的题目和合成语境、预期、行为字段及分数。详细查询、模型回复和证据保存在本地 JSONL。发布后保留同目录的 `.receipt.json`，远端统计尚未聚合时重复 `--verify` 即可。未确认写入时，先用 JSONL 首行的实验名在 LangSmith 核对，避免重复导入。

在 LangSmith 过滤 `pass = 0` 可逐题检查失分。用 `local_scope` 看检索范围，用 `web_action` 看联网时机，用 `topic` 看所有预期来源的实际查询词是否覆盖标注主题。一个题目可有多个失分项。探索题使用 `diagnostic_` 前缀单列，不计入门槛。规则评分无法判断回答的全部语义，原题、拒答和引用仍需结合本地回复核对。

### 对比冻结实验

[022 实验报告](../specs/022-intent-quality/acceptance.md) 保留每轮的 JSONL、逐题结果、回执及远端核对。下面的离线命令重新计算原分数，并列出相对基线与上一轮修复和退步的题号。输入顺序为基线、第一轮至最新轮。

```sh
node evals/intent-compare.js specs/021-intent-evaluation/baseline.jsonl specs/022-intent-quality/round-*.jsonl
```

比较前核对数据集、模型、判分和目标适配器版本。输出中的 `interviewAudit` 仅针对带完整答案的合成原题，另查逐字题答、来源编号和已知误拒答表达。这个补充检查不改变原有 LangSmith 评分，也无法判定所有语义冲突。真实选段验证在 Mac 单独执行，记录不进入合成题集。
