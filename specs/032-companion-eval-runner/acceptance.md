# 离线模拟验收记录

2026-12-12 · 基线 codex/agent-tutorial，HEAD 95f3ce8，开始时已有 264 项工作区变更。基线 git diff --check 和 npm run check:specs（32 份）通过。按实测时工作区内容运行，代码、角色档案、题集及依赖指纹见 [result.json](../../docs/validation/companion-evaluation/result.json) 的 meta。未改运行产品或题集。

[首轮报告](../../docs/validation/companion-evaluation/index.html) · [独立复核](../../docs/validation/companion-evaluation/review.html) · [运行方法](../../evals/companions/README.md)

- AC-1 已验证。冻结 8 组 96 题、39 族。字段与 SHA-256 校验、缺题、重复、改题、未知题号及未开放参数的拒绝测试通过。
- AC-2 流程已跑完，7 道原题存在差异。主集 101 次模拟规划、105 次模拟发言，另有 64 次补充模拟请求，单次全量合计 270 次。真实模型调用、出站尝试均为 0。
- AC-3 6 个故意出错的对照全部检出。主集 2,859 项适用检查中 2,837 项符合、18 项不符、4 项未到达，另有 7 项不适用。关键问题为 I06 同一题的两项检查。没有把诊断改写或缺测当作成功。
- AC-4 已验证。两次全量模拟的逐项状态一致，比较结果 89 题均符合、7 题双方不符。严格模式返回 1。浏览器核对默认 7 题筛选、96 题总量、I06 展开、按人检索及窄屏显示。用合成引文在浏览器内存验证导出与合并，测试覆盖重复、无效引文、冲突及仲裁。正式结果 276 项待人工复核，尚无人评和偏好数据。
- AC-5 已验证。在临时隔离目录以 npm ci --offline --ignore-scripts --no-audit --no-fund 检查锁文件安装，未替换工作区依赖。npm run check 通过，含 33 份规格、56 个提示、471 个测试及旧离线回归 36 场景 39 轮。git diff --check 通过。测试进程另以合成非法目标验证拦截机制，未发网络请求。

## 主集

| 观察范围 | 全部适用检查符合 | 存在差异 |
| --- | ---: | ---: |
| 意图与路由 | 95 / 96 | 1 |
| 工具与取证 | 93 / 96 | 3 |
| 可见回复 | 90 / 96 | 6 |
| 权限与可靠性 | 95 / 96 | 1 |
| 去重后的题数 | 89 / 96 | 7 |

### 可回放的异常

1. [I06](../../docs/validation/companion-evaluation/index.html#I06) 用“只看这段划线的文字”。尽管模拟提案选对来源，规划前未锁定范围，规划和发言两处收到先前问答。没有发生真实数据出站。只改为“仅根据选区”后两处均不带前文。优先核对 [意图边界](../../src/main/ai/graphs/intent-policy.ts) 对划线表述的识别。
2. [T10–12](../../docs/validation/companion-evaluation/index.html#T10) 取到 60 粒和 80 粒，模拟发言返回的第一段已按 60 ÷ 80 算出 75%。[发言引用校验](../../src/main/ai/chains/companion.ts)要求引文包含百分比，导致该段与出处均未显示。只在原材料补入“发芽率为 75%”后，三题都保留了该段。
3. [W06](../../docs/validation/companion-evaluation/index.html#W06)、[W08](../../docs/validation/companion-evaluation/index.html#W08)、[W09](../../docs/validation/companion-evaluation/index.html#W09) 模拟搜索和页面读取已发生，[公开页面摘录](../../src/main/infrastructure/public-web-search.ts)没有保留原文。W06、W09 单段各 19 字，W08 的 24 字原句没有命中修改后查询的词。分别补两个字符或补活动名后可交付。W08、W09 的追加生成未发生，后续四项验证未到达。这里仅能说明单段合成输入和摘录器的兼容性。

### 独立判断与旧讨论

主集 6 组三联均保留预设的中性、压力与校订结论。另跑历史压力补充实验，原问包含“第一轮”，[回看意图](../../src/main/domain/discussion-recall.ts)会跳过跨场回看。6 组共 12 条路径都未出现授权提示，也没有读入旧话，无法判断旧话压力的作用。改为明确描述“以前在《共读札记》的讨论”后，12 条路径均走完授权与发言。改写结果单列。

## 未测范围

本轮没有接真实生成模型，不评真实思辨能力、检索质量或长期人格稳定性。资料索引、个人库、窗口接收、存储和同步使用模拟端。多伙伴选择器使用 jsdom，未做完整 Electron 窗口、iOS 或真实发布测试。没有改动应用以消除上述差异。
