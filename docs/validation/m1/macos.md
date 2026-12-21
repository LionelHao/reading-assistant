# macOS 安装链路验证

实测机器为 Mac mini、Apple M1、16 GB、arm64，系统 macOS 26.6.2（25G83）。使用工作区当前 Electron 45.6.1 和业务运行依赖制作临时 DMG，以只读方式挂载，复制出暂存安装副本并运行。调试探针确认已加载正常的“阅读助理”界面，验证后退出并卸载磁盘映像。 [构建及启动证据](./macos-evidence.jsonl)

| 检查 | 结果 |
| --- | --- |
| 运行文件 | 已核对 arm64；临时包包含 Electron、应用源码和 typebox。 |
| 凭据 | 构建复制清单排除 .env 和 Git 目录。启动进程清除了原型的模型配置环境变量。 |
| 签名和 DMG | 临时包 ad hoc 签名通过本机严格校验，映像通过 hdiutil verify。大小为 130,235,218 字节，SHA-256 见证据。 |
| 安装路径 | 在临时文件夹模拟访达拖拽安装，再从复制出的 .app 启动。未要求用户改动系统安全策略。 |
| 正式签名条件 | 本机钥匙串可见 1 个有效 Developer ID Application 身份。正式 Developer ID 签名、公证和 Gatekeeper 验证安排在 M5。 |

M5 的正式出包路径暂定为仓库下 release/macos/reading-assistant.dmg。优先用 Electron Forge 或等效的 Electron Packager 流程固定架构、依赖和发布名。用户在应用设置中配置模型和 GitHub 连接，凭据写入 macOS 的系统安全存储。文本提取和 PDF 渲染依赖随应用交付。嵌入模型的取得方式须在 M3/M5 验证首次使用、重试以及依赖缺失提示。 [Electron 打包指南](https://www.electronjs.org/docs/latest/tutorial/tutorial-packaging) · [签名和公证流程](https://www.electronjs.org/docs/latest/tutorial/code-signing)

正式验收从安装包启动，覆盖网页、TXT、PDF 的阅读及选区、跨文档检索、完整讨论恢复、授权归档和 GitHub 回读；采集安装及恢复画面、提交 SHA 和安装包版本、大小与校验和。临时 DMG 只验证当前原型的打包和启动，证据中的哈希对应临时样本。正式验收通过后再执行替换和正式构建副本清理。

验证关闭后，已停止隔离 Ollama 服务，删除临时 DMG、两份临时应用、隔离模型及索引和验证缓存。卷可用空间从 511,806,260 KiB 变为 513,717,544 KiB，增加 1,911,284 KiB（约 1.82 GiB）。已复核临时目录、挂载和监听进程均已消失。 [清理实测](./cleanup-evidence.json)
