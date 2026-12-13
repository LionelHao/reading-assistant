# 阅读伙伴离线评测

[030 首轮报告](../../docs/validation/companion-evaluation/index.html) · [独立复核页](../../docs/validation/companion-evaluation/review.html) · [030 题集](../../specs/030-companion-cases/spec.md) · [032 技术说明](../../specs/032-companion-eval-runner/plan.md)

使用项目现有 Node 22.18+ 环境。在仓库根目录运行，全部使用合成题和内存端口，不读取应用配置、个人资料或服务凭据。命令没有真实模型模式。

## 综合卷 040

[250 题题册](../../specs/040-companion-250/spec.md) · [模拟报告](../../docs/validation/companion-suite/index.html) · [原话复核](../../docs/validation/companion-suite/review.html) · [运行数据](../../docs/validation/companion-suite/result.json) · [验收记录](../../specs/041-companion-suite/acceptance.md)

```sh
npm run eval:companions:250
npm run eval:companions:250 -- --volume development
npm run eval:companions:250 -- --volume reserved
npm run eval:companions:250 -- --group DE
npm run eval:companions:250 -- --case D01
npm run eval:companions:250 -- --baseline docs/validation/companion-suite/result.json --strict
```

该命令等价于 `npm run eval:companions -- --suite 040`。选卷可同时按组或题号筛选，不能同时指定组与题号。开发卷和预留卷共用十项权重，预留卷不含 I 组。单卷与单题均不折算全卷加权值。日常调试只用开发卷，避免用预留故事调整策略。030 与 040 中的同名题号含义不同，按来源和版本分别核对。

综合卷沿用下文的三份本地输出、退出码、比较与复核参数。筛选后只运行选中题。完整 250 题额外执行五项故障对照。自动检查只核对流程，语义另审。18 道教材题使用独立合成页，不能验证原书。输出的 `suite.processIndex` 只演练自动检查加权，产品分 `suite.score` 保持为空。复核表只含模拟可见答复和原话核对点，模拟人审的测试票只存在于测试进程。

I01–24 先查 24 场，再用新会话查 124 场，最后另行批准题册指定材料。只把第一条路径计入各题的主流程，诊断不能抵消漏查。I25 按读者已确认的长期问题回顾。报告的记忆表分别列出流程和材料覆盖。只有收齐指定位置与轮次才计入该项覆盖。空主题使用 Python 3.12+ 标准库、内存 SQLite、项目 037 排序与合成字频向量，不调用嵌入模型。没有兼容解释器时明确标记按日期选择的模拟回退，运行错误按中断处理。比较时先核对所用排序方式。

## 旧题集 030

```sh
npm run eval:companions
npm run eval:companions -- --group WM
npm run eval:companions -- --case I06
npm run eval:companions -- --baseline docs/validation/companion-evaluation/result.json --strict
```

每次使用新的 `.companion-reports/<时间戳>/`，可用 `--out 新目录` 指定位置。已有目录不覆盖。筛选可指定一题，或用大写字母选择多组。完整 96 题才运行故障对照和辅助实验。输出三份本地文件。

| 文件 | 用途 |
| --- | --- |
| index.html | 先看关键问题和缺测，再看分阶段统计、同题对照和逐题证据。默认筛出有差异的题。点击题号可展开，取消过滤可浏览全部题 |
| result.json | 版本、每题检查及事件、合成可见回复、模拟请求数、三联与诊断、复核任务和比较结果。可作为下一次的基线 |
| review.html | 供复核者在本机使用的独立页面，隐藏候选版本、自动结果和正反范例。内容仅在页面和主动导出的本机文件中保留 |

默认退出码 0 表示流程跑完，仍须查看差异。脚本意外中断、非法输入、故障对照漏检或传输边界异常返回 2。开启 `--strict` 时，主集不全符合、适用项缺证或未到达、历史压力原问不符或人工确认违反，返回 1。诊断改写不能冲抵原问。未完成的人审单列，自动回归通过不表示已经完成复核。

## 复核和对比

两套题册均支持下列参数。综合卷将命令中的 `eval:companions` 换成 `eval:companions:250`，保留原来的卷别和筛选条件。

1. 两位复核者各自打开同一份 review.html，分别选择 A、B。每个核对项独立记录证据、判断和理由。保持原始问句、材料位置和可见答复对应。语义不明确可选待定。确认满足或违反时须摘录实际回复的原句。
2. 关闭页面前导出 JSON，下次可用同一代号在同一份题目上导入续填。先分别完成两份判断，再看分歧。体验选择自愿填写，不计入成绩。
3. 如需仲裁，C 在原页面只填 A、B 有争议或均待定的条目。按实际文件名传入相同范围的运行命令，保留原始文件。示例假设三份文件均放在当前目录。

```sh
npm run eval:companions -- --review review-A.json --review review-B.json
npm run eval:companions -- --review review-A.json --review review-B.json --review review-C.json
```

该命令重新执行离线流程。复核数据只在执行结束后做本地核对，不会进入规划、取证或发言。题号、材料、动作、可见回复与核对点构成内容指纹。发生变化、伪造引用、重复投票或仲裁无分歧的条目均拒绝合并。单评、初评一致、待定、仲裁与体验分别统计。

`--baseline` 接受先前的 result.json。题集哈希或规则版不一致、缺少一侧结果或不可判时不比较。其余按题号及阶段和检查名称报告修复、退步、双方不符或均符合。即使两次都有失败，也可打开单题查看项目级变化。

## 增补脚本

保持 030 底稿不动。新增版本先更新规格、范围校验、题集指纹、模拟输入和独立检查。新增控制题要让错误确实到达接收端或观察层。变动判据时升级规则版。运行以下命令验证。

```sh
node --import ./scripts/offline-env.js --test tests/evaluation-companions.test.js
npm run check
```

- dataset.js 校验冻结快照，scriptInput 仅传递题号、组号、伙伴、模式、环境、材料、历史和动作。各组脚本接收这个对象和 host.js 创建的独立会话。禁止读取正反例与判据来生成答案。
- 各组在 h.start 前给 h.deps 注入模拟端口，用 h.plan 提供规划响应，用 h.replies 队列提供发言、断流或受控错误。h.ask 返回真实宿主会话。h.plans 分列提案、规划输入与解析结果，h.requests 仅在内存保存发言请求以核验范围。
- h.check 对紧凑的预期与实见值做深比较。缺少接收记录用 h.missing，流程未到达用 h.unreached，不能写入推理草稿或原始异常。事件仅保存审核允许的摘要。独立检查与聚合见 score.js。
