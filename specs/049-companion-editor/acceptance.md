# 049 验收记录

2026-12-13，Mac，分支 codex/agent-tutorial，Git 基点 `5d5e5fbaceee91c21f1fc56cc4935808d2933dae`。改动前工作区记录 220 行，含 048 和其他未提交工作。对照取自当时的工作区。Node 22.22.2，模拟模型 fixture，网络接收端在内存中，真实调用和上传均为 0。两次源文件、提示、题库、运行器、依赖和报告的哈希见[前后对照](../../docs/validation/companion-editor/comparison.json)。

## 验收结果

- AC-1 通过。隔离 Electron 主窗口从设置新建望舒、预览、设为默认、在书旁点名并打开思想回顾，原草稿保留。改名后恢复明辨原文。新默认伙伴实际完成一次模拟发言。[编辑](../../docs/validation/companion-editor/editor.png) · [预览](../../docs/validation/companion-editor/preview.png) · [最小窗口](../../docs/validation/companion-editor/compact.png)。[界面测试](../../tests/companion-editor-ui.test.js)还覆盖复制、未存修改、外部链接和图片。隔离磁盘重建主进程目录及偏好，验证默认人选及版本保持。
- AC-2 通过。非阅读窗口被拒绝。[目录测试](../../tests/companion-registry.test.js)覆盖重复姓名、越权参数、过期写入、目录重定向、档案错绑、损坏隔离、恢复和索引重建。自建默认档案损坏时不自动换人，其他伙伴仍可点名，原资料权限和偏好文件保留。没有用真实用户目录测试。
- AC-3 通过。[讨论测试](../../tests/companion-session.test.js)核对候选单独许可、正文只注入一次、规划与同步不带正文、简介及人格中的内部代号受公开查询保护。[回顾测试](../../tests/reflection-flow.test.js)核对模拟 metrics 与 full 实际载荷。编辑、保存、预览均未增加模型、搜索或追踪请求。显式 full 可包含本轮发言者正文。新开讨论采用原取证与调用预算。
- AC-4 通过。规划期间更换明辨名字和正文，交叉讨论四次发言仍用原版，下一轮使用新版，旧署名未变。过期邀请、补查和重试不追加轮次或请求。[书旁回看](../../tests/recall-session.test.js)与独立回顾都按所选伙伴修订校验。只改无关伙伴不使授权过期。
- AC-5 通过。[长期研究测试](../../tests/research-signals.test.js)核对内置、自建、历史署名、听者称呼、同名普通词和读者本人陈述。复杂间接转述仍依赖语言规则，未测真实语料的误判率。
- AC-6 通过。相同题目、判据和模拟响应对照，无新增失败、缺证、不可比或请求次数变化。下表按题统计，人工复核未打分。

| 离线套题 | 前测 | 后测 | 检查项变化 | 每次模拟调用，含对照 | 每次负对照检出 | 未做人工复核 |
| --- | --- | --- | --- | --- | --- | --- |
| 96 题专项 | 96/96 | 96/96 | 0/2866 | 284 | 6/6 | 276 |
| 250 题综合 | 250/250 | 250/250 | 0/6527 | 614 | 5/5 | 746 |

综合开发卷 200/200、预留卷 50/50，专项历史压力原问 6/6。两次空主题回顾在 24 场和 124 场的检索中均为 11/18 组材料到齐，固定材料均为 18/18。其余讨论回看三组各 6/6，关联回顾 1/1。已有材料覆盖缺口仍在。离线结果无法代替真实模型的人格表现和回复质量评审。

主卷共 346 题，366 次规划和 446 次发言。[指纹脚本](../../scripts/check-companion-inputs.js)只统一模拟网页证据的抓取时间。按题逐次比较请求、消息及工具指纹，812 次完全一致。另用同一份合成选段核对六人独答、交叉首答与回应、邀请、回顾、限定选区、联网后的 42 份消息，内置目录和新主进程目录渲染一致。六份内置 v2 正文与章节缓存 v1 未变。

## 工程检查与复核方法

在隔离临时目录离线执行 npm ci 和 typecheck，安装 194 个依赖，项目已有依赖目录未替换。npm run check 基线 685 项通过，最终后测 706 项全部通过，包含两个独立回顾模拟追踪案例。两次通用离线回归均为 36 个情境、39 轮、45 次模拟请求。两种 iOS 检查和 git diff --check 通过。未构建、替换或清理正式安装包，未使用临时 worktree。

Electron 45.6.1 在关闭追踪和合成 full 模式下分别完成 21 次模拟请求，其中新增的自建伙伴场景包括规划、发言和归档建议各一次。各有一次既有模拟搜索及页面读取，追踪各为 0 批、7 批。首次走查发现新资源未登记，补齐主窗口白名单。一次 EPUB 标记等待超时，未更改断言或超时阈值，最终两种模式均通过。全量测试曾发现名册投影会影响下一次分配，改为独立的当轮列表后原测试通过。

本机完整报告在 `.companion-reports/049/{before,final}-{96,250}/`。基线和后测各用新目录，后测额外传入同套基线的 result.json。以下命令在仓库根目录执行，输出名需未占用。

```sh
npm run eval:companions -- --strict --baseline .companion-reports/049/before-96/result.json --out .companion-reports/049/recheck-96
npm run eval:companions:250 -- --strict --baseline .companion-reports/049/before-250/result.json --out .companion-reports/049/recheck-250
node scripts/check-companion-inputs.js .companion-reports/049/recheck-inputs.json
cmp .companion-reports/049/before-inputs.json .companion-reports/049/recheck-inputs.json
npm run check:electron -- --companion-screens
npm run check:electron -- --full-trace
npm run check:ios
npm run check
git diff --check
```
