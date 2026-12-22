# 098 · 伙伴回复排版验收

2026-12-21 至 22 · [规格](spec.md) · [计划与基线](plan.md)

- AC-1 通过。Xcode 27.2 通用模拟器构建成功。两台隔离模拟器用合成问答加载实际 SharedDiscussionView 与 AnswerView，平板左侧是合成对照页，右栏宽 395 点。核对了标题、段落、列表、强调、引文、表格、代码缩进和长行折行。本机记录使用加大字号 xxLarge，核对了中文冒号与书名号旁的粗体。
- AC-2 通过。原生断言覆盖半角、全角、连续及强调中的引用，表格空格与代码、伪造内部链接、外部链接、图片和 HTML。仅正文编号生成来源操作，引用仍交给原有的本机或逐发言处理。模拟服务与三端书架往返核对来源定位、撤回、讨论恢复和私有记录隔离。未在真机逐条点击。
- AC-3 通过。原生检查覆盖分次到达的加粗、未闭合代码块、历史讨论与中断。移动写作用模拟工作区和 DOM 检查接收、停止、保留原始回复及问题原样显示。未完成的标记可能暂时可见，配对后自动排版。未访问真实用户资料或模型，未在真机上安装或实测。

| 合成场景 | iPhone 17e | iPad Pro 11 英寸 |
| --- | --- | --- |
| 共用讨论 | [段落和列表](evidence/phone-final.png) | [侧栏对照](evidence/pad-final.png) |
| 代码与表格 | [窄屏](evidence/phone-details.png) | [侧栏](evidence/pad-details.png) |
| 本机记录 | [大字号](evidence/phone-local.png) | [大字号](evidence/pad-local.png) |

## 回归

隔离目录执行 npm ci。npm run check 通过，共 99 份规格、84 条提示、1,099 项测试，跳过 0 项。离线评测 36 个场景、39 轮、45 个模拟请求。另核对修改的 JavaScript 文件格式、工程文件和 git diff --check。

补充中文标点场景时，发现相邻的加粗标记可能被配错，且正在编译的书架检查因源码变化中止。修正后重跑，ios/Tests/check.sh 和 --shelf-roundtrip 分别有 24 和 43 行 PASS，含重复基础检查。通过 iOS 17 目标类型检查。测试使用合成数据库、模拟模型及本机回环服务。

## 交付与清理

本轮交付源码和验收画面。并行的 [096 升级](../096-epub-code/acceptance.md) 把真机及正式包从 19 更新到 20，构建 20 不含本次排版。保留其工程版本号。复核正式、构建、隐藏目录、历史验收、项目归档与临时目录，按既有摘要算法核对以下保留项，清理前后一致。

| 保留位置 | 用途 | 整包 SHA-256 |
| --- | --- | --- |
| ios/build/iphoneos/ReadingAssistant.app | 手机与平板共用 20 | `7601ff4f3305084ddf1704d9b66e76c7f39db27e232ad8f877bc357c815f2e8d` |
| ~/Applications/阅读助理.app | Mac 20261221.45 | `34d2841c56b00aff1f28ee3e8a7f1c3a5b08bfc41e62adaf919b99bfedb3ee61` |
| /tmp/reading-universal.G5U1En/ios-base/build/iphoneos/ReadingAssistant.app | 087 保留基线 11，本轮清理范围外 | `06a44125de244a5ae64b2ba132ec30d523b0d71a10be41ae183d80b77ec4467b` |

按用户确认，关停本轮两台隔离模拟器，核对来源与进程占用后在 /tmp/reading-markdown.jvMxSRo6 内移除 7 项。包括 deps/node_modules、check-markdown、fixture.app、sim、devices、tmp/node-compile-cache 和 tmp/swift-generated-sources。保留源码、合成测试记录、截图与日志。复查本轮无遗留应用包或占用待清项。同卷可用空间从 347,198,964 KiB 增至 352,073,292 KiB，实测净增 4,874,328 KiB（约 4.65 GiB）。
