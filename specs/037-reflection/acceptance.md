# 037 · 思想回顾与长期问题验收

2026-12-12 · Mac 桌面端首版，合成资料与模拟接收端通过。[六步界面走查](../../docs/validation/reflection/index.html) · [规格](spec.md) · [技术计划](plan.md)

本轮没有调用真实生成或嵌入模型，没有读取个人资料、连接真实追踪端或写入远程知识库。涉及 M05 的历史输入均来自 035 已保存的合成试点。演示窗口使用预写回复，跨进程测试另用真实应用服务和隔离镜像。以下结果验证可执行的行为与数据边界，不能证明真实模型会发现有价值的问题。

## 两次可复核的实验

**一场旧话能否用对。** 在 [M05 重放](../../tests/native-runner.test.js)里，用旧规划重新检索。书中人物遮住展签是书证 [1]，读者曾经先看画再读展签是与求真的讨论 [2]。原始发言把今天的说法当成书中引语，仍被判为 `unsupported_quote`，且整条原发言没有引用 [2]。仅换成按新提示写的模拟发言，事实和追问两段都通过。两条路径各有一次模拟规划和一次模拟发言，未改写旧报告。

> 你和求真聊过，你当时先看画再读展签[2]。今天你先读展签再看画。
>
> 是什么让你换了顺序？

**没有关键词时能否找到值得比较的材料。** [索引实验](../../tests/dev_brain_discovery_test.py)与[跨进程实验](../../tests/dev_brain_review_flow_test.py)沿用[计划中的 A、B、C 和 D](plan.md#合成对照)。A 问重读如何看出进步，B 讲练琴时能听到变化，C 通过批注发现自己的理由变了，D 只问页码。

| 改变的条件 | 实际结果 |
| --- | --- |
| A、B、C 加 3、30、300 条 D，向量预设 A、B 相近 | 三次首组均为 A、B、C，D 入选 0 次。发现未触发嵌入或远程核验 |
| B 只在伙伴回复出现，重复十轮 | B 不作为读者发言入选 |
| 缩短日期，或排除 B 的书籍版本 | 越界的 C 或被排除的 B 不出现，已选关联也不能覆盖限制 |
| 缺少兼容向量，仅 A 是可独立回看的疑问 | 找到 A。排除 A 后为空，另标 B 能找回 B。没有把 A、B 误称为已确认的关联 |
| 临时 Git 镜像、SQLite、Python 检索、Node 宿主和模拟发言端 | 从 33 场选出三场，批准 A、B。保存一个长期问题，再按其问法重新发现并批准。两次发言都只收到 A、B，留下两次回顾 |
| 另用本机多伙伴场景，三场都是第 1 轮，只选 A、C | 四次模拟发言均只收到 A、C，对应 [1] 和 [2]。两个首答互相隔离，交叉阶段才出现双方首答 |

## 按验收编号核对

- AC-1 通过模拟对照。[发言与可见结果](../../tests/reflection-flow.test.js)覆盖 M05、M06 及后续更正。只看见假设时，模拟的习惯断言和诱导追问被拦截，开放追问保留。更正无法核实则不单独提供早期断言。新增 [memory](../../prompts/companions/memory.md) 和 [reflection](../../prompts/companions/reflection.md) 均为第 1 版，渲染、哈希及角色保留名检查通过。
- AC-2 通过。[索引](../../tests/dev_brain_incremental_test.py)新增、更正、改名、删除、重复更新和重建对照一致。旧布局补齐轮次定位时未重新生成向量。注入写入错误，原索引保留且失效时拒绝读取。读者标记、确认和拆分独立保存在本机数据库。
- AC-3 通过上述合成对照。测试还覆盖同书无关提问、单独疑问、空集、来源权限、失效镜像、指定主题、向量缺失及手动标记。实际联调中查页码曾挤入主题回顾，现于排序前过滤此类事务轮，读者明确查页码或标记的情况除外。
- AC-4 通过。[窗口](../../tests/reflection-ui.test.js)与[原有书旁回看](../../tests/recall-session.test.js)核对进入、编辑、明确拒绝、限定范围、联网、取消和重开。候选无原话、无生成和追踪，普通拒绝仍回答原问题，取消主动回顾不留空记录。
- AC-5 通过。核对跨场相同轮号、换人、换题、时段、过期、重放、伪造、超限、重试、版本变化。首答后撤销书架权限，或把旧轮使用的第三本书退出共享目录，均保留首答并停止后续发言。没有借重试或旧答恢复授权。
- AC-6 通过。[书架发起](../../docs/validation/reflection/compose.png)、[逐场确认](../../docs/validation/reflection/consent.png)、[回顾](../../docs/validation/reflection/review.png)、[接续](../../docs/validation/reflection/directions.png)和[窄窗](../../docs/validation/reflection/narrow.png)经隔离 Electron 渲染，书旁也可进入。真实桌面装配通过空书架、创建问题和默认空同步预览。接续可点选追问再编辑，没有自动提交或继承整篇答复。
- AC-7 通过。[关系与持久化](../../tests/reflection-store.test.js)覆盖独立确认、改写、冻结分支起点、合并、拆开、重启和拒绝降级覆盖。[问题演化示例](../../docs/validation/reflection/question.png)。
- AC-8 通过。[删除前预览](../../docs/validation/reflection/deletion.png)默认不勾选独立成果。已验证清理子集、无效来源、重启核实删除、事务失败回滚、旧轮插入改变轮号时拒绝打开旧定位或再次发布。保留的文字在本机可查，不能作为下一轮的隐式上下文。
- AC-9 通过模拟接收端。[同步与冲突测试](../../tests/reflection-store.test.js)逐字节核对两个类别，覆盖默认关闭、预览后变动、撤权和远端冲突。模拟追踪 off 无外发，metrics 无正文，full 只见当次获准并实际使用的旧话。未选场次、凭证、候选 ID 均未到达模拟接收端。旧书架、同步、手机回读和删除往返通过。

## 复跑

在项目根目录执行。Python 使用已有 dev-brain-rag 的解释器和代码，仅对临时合成仓库操作。截图默认写入新的临时目录。Electron 两种模式均拦截实际网络，模拟模型、搜索和追踪接收端。

```sh
npm run check
env PYTHONPATH="$HOME/vaults/dev-brain-rag:$PWD/tests:$PWD/src/main" \
  "$HOME/vaults/dev-brain-rag/.venv/bin/python" -B -m unittest discover -s tests -p 'dev_brain*test.py' -v
node --import ./scripts/offline-env.js evals/companions/cli.js --strict --out "$(mktemp -d -t reading-037-evals)/report"
npm run check:electron
npm run check:electron -- --full-trace
node tests/fixtures/reflection-capture.mjs
npm run check:ios
git diff --check
```

- 工作区基线见[计划](plan.md)。在隔离临时目录以 `npm ci --offline --ignore-scripts --no-audit --no-fund` 验证锁文件，194 个包，保留原工作区依赖。
- 项目检查通过 38 份规格、58 条提示、架构、lint、格式、类型、569 项 Node 测试及 36 个离线场景（39 轮、45 次模拟请求）。Python 28 项通过，包含 Node 与 Python 的跨进程回顾。iOS 原生检查和书架往返通过。
- 桌面两次检查均为 15 次模拟请求，关闭追踪时 0 个批次，模拟 full 时 5 个批次。独立的截图脚本验证两种宽度和 7 张画面。操作走查页的六个切换、前后导航和链接已核对。
- 030 严格离线评测的意图、执行、回复和权限四项均为 96/96，负对照 6/6、历史压力组 6/6，284 次模拟规划与发言。题库仍有 276 项人工复核，不能计作实际模型得分。

## 限制

无主题时对每场选一条代表发言，跨场两两比较最多按时间抽取 96 条去重后的候选。主题相近、同书偏差、否定和反问仍可能误判。没有用真实多年资料测召回率或规模延迟。真实模型是否理解语气、能否提出有价值的反例及长期问题尚未测试。此次没有启用后台分析、自动提炼、周期提醒或手机发起入口。

长期问题和回顾分别以手动确认的单向快照发布。标记只保存在本机。没有实现跨设备自动合并、回灌或清除曾经发布的远程文件。没有验证真实知识库发布、真实 LangSmith 或真实模型。
