# M5 正式运行目录与清理复查

2026-12-06 在 Lionel 的 Apple M1、macOS 26.6.2（25G83）上，从正式目录 `/Users/leo/code/reading-assistant` 实际执行 `npm start`。首次使用或依赖锁文件更新时执行 `npm ci`。本轮用隔离资料启动一个新窗口，核对进程实际工作目录和可执行文件路径，确认加载了书架页面，测试进程以退出码 0 结束。 [本机启动说明](../../../README.md) · [运行证据](./formal-runtime-evidence.json)

## 运行版本

| 核对项 | 结果 |
| --- | --- |
| 正式入口和进程 | `npm start` 执行 `electron .`，实际可执行文件位于正式目录下的 `node_modules/electron/dist/Electron.app/Contents/MacOS/Electron`。应用版本 0.1.0，运行 Electron 45.6.1 arm64，Node 22.22.2，npm 10.9.7。 |
| 源码版本 | Git 基线为 `573df479463ef966e11d434c9b7241933b337a2c`，正式运行使用该基线加本机工作区改动。重新核算 `src` 及两个 npm 包声明文件共 30 项，源码树 SHA-256 为 `5b51315f7d57979022964aeee2b6b900f9cd85cadbab0b7a237c6ef5bcc10a8c`，与已验收的全链路版本一致。 |
| 依赖锁文件 | `package-lock.json` SHA-256 为 `96412d1c05b6231e4277b6ca1cad0a73d97821f9cc3930f24f149f2a54e0dfd8`，与全链路验收记录一致。已安装的 9 个直接依赖版本逐项与锁文件相符。运行文件和 Electron Framework 的哈希均已记录。 |

验收期间检测到正式目录内已有正常使用的进程 PID 59096。它与新验证实例使用同一 Electron 路径，本轮启动和退出都在隔离实例完成。日常窗口重新启动时，主进程和界面会重新加载正式目录中的源码。 [进程和哈希记录](./formal-runtime-evidence.json)

## 清理复查

检查了原交付位置、工程隐藏目录和多层验证报告、常见应用与下载位置、项目备份、工作树和临时目录，并读取 6 份 ZIP 或 TAR 的目录条目。核对 11 个历史验证目录均已移除，已记录 SHA-256 的旧签名 DMG 实际不存在，系统也没有挂载项目镜像。M5 临时 GitHub 分支和测试钥匙串条目仍处于已移除状态。系统临时区有 44 个服务目录受 macOS 访问限制，项目命名路径均可核对。 [盘点和复查明细](./formal-cleanup-recheck.json)

| 本轮实际删除 | 核对结果 |
| --- | --- |
| M2 读取测试遗留的 Python 字节码缓存 | 位于 `~/Library/Caches/com.apple.python/tmp/reading-assistant-m2-reader.KEYpoR6b`，只有临时 ReportLab 依赖生成的一份 `.pyc`。原验证目录已删除，复查没有文件占用后清理。 |
| 本轮隔离启动资料目录 | 确认验证进程正常退出、调试端口关闭、无文件占用后，清理本轮临时用户数据和验证脚本。启动日志摘要已进入运行证据。 |

同卷可用空间从 **520,573,116,416** 增至 **520,580,980,736** 字节，本轮实测增加 **7,864,320** 字节。旧包清理和全链路测试清理各有独立的前后实测记录。已核对留用的是正式工程内的 Electron 运行环境、本机安装依赖使用的共享 Electron 原始下载缓存，以及源码、样本和验收记录。 [本轮复查记录](./formal-cleanup-recheck.json) · [旧候选清理](./local-start-cleanup.json) · [全链路清理](./local-e2e-cleanup.json)
