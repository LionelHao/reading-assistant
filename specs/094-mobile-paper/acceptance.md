# 094 · 三端书页呈现验收

2026-12-21 · [手机与平板画面对照](gallery.html) · [实施计划及基线](plan.md)

Mac 参照已安装的 20261221.43。核对其基础、书架和双页样式表与当前源码逐字节相同。本次调整移动端呈现，保留移动导航及触控布局。使用合成书籍、问答、作品与笔记，不接入私人服务器、真实云盘或生成模型。

- AC-1 通过。iPhone 17 与 iPad Pro 11 英寸模拟器均显示宋体标题、封面压线、暖影和低对比纸纹。[手机书架](evidence/iphone-shelf.png)、[平板书架](evidence/ipad-shelf.png)、[选段讨论](evidence/iphone-discussion.png)。确认金色摘录与问答层次、放大与回原文入口。核查首次使用、资料详情、设置、检索、标注等界面的共享背景调用，未逐个操作所有弹层。
- AC-2 通过。[手机单页](evidence/iphone-reader.png)可见细叠边与已选原文。[平板双页](evidence/ipad-spread.png)采用翻纸，书心在栏间，[深色单页](evidence/ipad-dark.png)保留浅色字和暗桌面。长文为重复的合成章节。分页专项 5 项通过，含动效切换、选区、字号变化、跨页续选、页边与标记优先级、EPUB 插图和 UTF-16 位置。原生检查覆盖 PDF 选段、识别和高亮。未逐格式在真机翻页。
- AC-3 通过。[个人知识库](evidence/ipad-vault.png)取自模拟器，工作区以合成响应替代私网请求。[创作列表](evidence/writing.png)、[稿件预览](evidence/manuscript-dark.png)、[笔记](evidence/note.png)取自本地 WebKit。在 320 × 568、390 × 844、820 × 1180、1180 × 820 视口检查明暗两种模式，各含创作列表、预览、讨论、编辑和知识库概览、列表、笔记、编辑、图谱，共 72 组。受检控件无意外横向越界，图谱节点和允许内部滚动的正文等不计入。另在 390 点视口强制使用随包字体、模拟资源缺失各跑 4 个写作场景，核对加载与纯色、后备字回退。原生测试验证两个资源地址、拒绝未知路径、字体字重和内容安全策略。
- AC-4 通过。Xcode 27.2 通用模拟器 Debug 构建成功，应用标识与正式包隔离。核对设备族 1、2，字体登记、四个纸张资源、分页脚本和独立生成的工作区资源。模拟器另验 320 × 620 点固定窄窗及辅助字号，未验证系统级分屏手势、真机动态表现和 VoiceOver。对照页在 390 与 1150 点均成功加载 10 张图，链接与图片一致。

## 检查与资源

- 在隔离目录离线执行 npm ci，安装 196 个包。npm run check 通过 95 份规格、84 条提示、架构、静态和类型检查，1,094 个测试通过，跳过 0 个。离线评测 36 个场景、39 轮、45 个模拟请求。
- npm run check:ios 连续执行 ios/Tests/check.sh 和 --shelf-roundtrip 通过，共 55 条 PASS，含重复的基础检查、arm64 真机目标类型检查和三端隔离书架往返。工程与属性列表语法、移动样式和脚本格式、git diff --check 通过。
- 工作区 HTML 的 SHA-256 为 `96c3408b5ad3996c553d4af5bb86fc56181ea7f78aec6a641e1798fdf5b39b87`。纸纹是本地生成的透明平铺纹理，384 × 384 像素覆盖 192 × 192 点。增大对比度时关闭纸纹。
- 设备缺少宋体时使用 [Noto Serif SC 2.003 简体中文可变字体](https://github.com/notofonts/noto-cjk/blob/Serif2.003/Serif/Variable/OTF/Subset/NotoSerifSC-VF.otf)。原文件 22,613,272 字节，SHA-256 为 `71b4d3ded2d90ff43bb75a4e48cdbe170f0b8d5486dc89ff87f2a1728b56da64`，附[版权声明和 SIL OFL 1.1](../../ios/ReadingAssistant/BookPaper/OFL.txt)。应用无需下载字体。不同字形和屏幕宽度会影响换行和页数。

## 交付物与清理

交付源码和画面对照。未安装到真机，未替换正式包。复核正式目录、构建树、项目内隐藏目录、历史报告、归档和相关临时目录，以下三份应用的整包 SHA-256 均与清理前一致。

| 用途 | 位置 | 构建 | SHA-256 |
| --- | --- | --- | --- |
| Mac 正式应用 | `/Users/leo/Applications/阅读助理.app` | 20261221.43 | `dc21ba2337f5b40ffca91802329a37d0c1ceb407cd0f2c027c2f684eebd8bf21` |
| iPhone 与 iPad 共用正式包 | `/Users/leo/code/reading-assistant/ios/build/iphoneos/ReadingAssistant.app` | 0.4.0（16） | `cc91a922079e1d80f6f1c04ce3c007658294fa4da81f9a7cab820186a0a16544` |
| [087 指定保留的基线备份](../087-universal-reader/acceptance.md) | `/tmp/reading-universal.G5U1En/ios-base/build/iphoneos/ReadingAssistant.app` | 11 | `06a44125de244a5ae64b2ba132ec30d523b0d71a10be41ae183d80b77ec4467b` |

按本轮确认范围核对构建标识、设备族、资源、依赖锁文件和进程占用。两台隔离模拟器均已关机，按设备标识移除后复核注册及目录。共清理 `/tmp/reading-094.xzVlP2t3/` 下 9 项，按独立路径计数。

- `devices` 含两台模拟器及各自的测试应用，`sim` 含通用 Debug 构建与缓存，`test.app` 为合成样例应用。
- `ci/node_modules` 为隔离依赖，`node/node-compile-cache` 和 `checks/node-compile-cache` 为检查缓存。
- `web/capture`、`web/assetProbe` 为本地 WebKit 验证程序，`web/workspace.html` 为测试用生成页面。

同卷可用空间从 351,016,508 KiB 增至 351,733,412 KiB，净增 716,904 KiB（700.10 MiB）。以上 9 项均已复查移除，无占用待清项。保留源码、截图、合成验收数据和日志。

## AC-4 追加真机交付 · 2026-12-21

用户确认在两台真机覆盖安装并保留数据。使用隔离源码，逐项核对并排除并行开发中 095 的六个 Swift 文件变动。沿用 094 的正式入口、工作区连接、阅读及数据逻辑，未打入模拟器测试入口或测试数据。指定 Release 构建号 16.1，不修改并行开发的工程版本。隔离执行 npm ci、Xcode 通用真机构建。工作区字节与前述 094 验收结果完全一致。已核对纸张资源、分页脚本、字体登记、设备族、有效签名权益、应用标识及两台设备的授权。描述文件与旧包逐字节相同，有效至北京时间 2026-12-27 22:32:18。

先在本机受保护的临时目录备份两台设备的书架、SQLite 数据及预写日志、偏好文件，逐台从 0.4.0（16）原位升级至 0.4.0（16.1）。未卸载或重置。下表为首次启动前与各自备份完全一致的记录数，SQLite 升级前后完整性检查通过，原有书架目录书签一致。讨论核对含问答、状态和选段。文件核对按相对路径与大小，未逐文件比对正文哈希。

| 设备 | 书籍记录 | 阅读位置 | 讨论 | 偏好 | 原有书架文件 |
| --- | ---: | ---: | ---: | ---: | ---: |
| iPhone 12 Pro Max | 34/34 | 34/34 | 96/96 | 16/16 | 168/168 |
| iPad Pro 11 英寸（第 3 代） | 35/35 | 35/35 | 95/95 | 18/18 | 173/173 |

两台设备均成功启动，启动后核对原有文件路径和大小仍一致。启动后可能按既有授权自动同步，未逐条复核启动后的数据库，未读取钥匙串、发起新讨论、代用户翻页或采集私人画面。真机视觉和手感由用户体验。

### 正式包与本轮清理

- 确认数据与启动均正常后，原子替换 `/Users/leo/code/reading-assistant/ios/build/iphoneos/ReadingAssistant.app`。严格签名和整包哈希再次验证通过。16.1 整包 SHA-256 为 `e5ebc80ac0fd025c1170857e75a7b41f95190468a9c738dd7b41442be324bfb0`，主程序为 `f8f6fe50c1354b8d78d4ac50dff32154b6a6e2d24c612652a4ab2446f135b7f5`。上表 Mac 正式包及 087 指定保留的基线包位置和哈希均未变化。
- 按用户确认范围，检查正式与临时目录、隐藏目录、嵌套验收目录和归档及进程占用。清理 `/tmp/reading-094-install.mGRuvbtx/` 内 7 项，含 `private`（两台设备临时备份与设备标识）、`replaced-16.app`（上表原版 16）、`src/node_modules`、`verify-page`、`verify-current`、`tmp`、`xcode`。清理前后同卷可用空间从 351,838,824 KiB 增至 353,353,676 KiB，净增 1,514,852 KiB（约 1.44 GiB）。7 项均已复查移除，保留源码和验收日志，无本轮占用待清项。
- 另见 095 任务的在建包 `/tmp/reading-095.McuHkEYP/阅读助理.app` 和 `/tmp/reading-095.McuHkEYP/derived/Build/Products/Release-iphoneos/ReadingAssistant.app`，由 095 在其验证交付时复查，本轮未操作。
