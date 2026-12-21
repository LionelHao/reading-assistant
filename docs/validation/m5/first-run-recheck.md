# M5 首次配置与依赖检查复测

2026-12-06 在目标 Mac 的 arm64、macOS 26.6.2 及 Electron 45.6.1 上，用系统 Launch Services 启动带隔离资料目录的应用。启动时仅使用系统 PATH，随后由应用自己的依赖查找机制连接本机服务。实现基线为 `573df47` 加当前工作区的首次配置及已验收改动。本轮证据覆盖配置和运行依赖。 [M5 本机运行阶段规划](./plan.md) · [实测记录](./first-run-recheck.json)

| 验收项 | 结果 |
| --- | --- |
| 无开发配置的首次启动 | 隔离资料目录启动后显示尚未配置。通过工具栏「设置」填写服务地址、模型和密钥，保存后即时收到真实 DeepSeek 回复。 [保存与连接测试截图](./m5-settings-healthy.png) |
| 加密持久化和重启 | 主进程经 Electron 安全存储写入系统钥匙串支持的加密文件，文件权限为 `0600`。核对文件不含明文密钥，窗口状态接口不返回密钥，保存后输入框清空。退出并启动新进程后，连接测试及从 TXT 圈选发起的正常讨论都使用保存的配置收到真实 SSE 回复。 [选区讨论截图](./m5-settings-discussion.png) · [Electron 安全存储](https://www.electronjs.org/docs/latest/api/safe-storage) |
| GitHub 和本机依赖 | 正常检查使用本机 GitHub CLI 现有授权，只读连接私有 dev-brain 并列出 6 个项目。检测到实际可用的 Ollama BGE-M3 和 dev-brain-rag Python 模块。同步开关保持关闭。 |
| 依赖缺失及继续阅读 | 用受控故障分别验证 GitHub CLI 缺失或未授权、Ollama 离线或缺 BGE-M3，以及项目 Python 环境缺失。设置逐项给出恢复步骤，关闭设置后仍可以打开并读取本机 TXT。 [依赖缺失截图](./m5-settings-missing.png) · [授权和模型提示截图](./m5-settings-authorization.png) |
| 开发配置兼容和退出 | 在另一份隔离资料目录中，旧开发版 `.env` 仍可连接真实模型。实测发现项目索引刷新进程可在退出后残留，已接入退出取消；补测确认索引刷新进行时退出，应用启动的后台进程随即结束。 |

验证完成后移除了隔离资料和本轮创建的测试钥匙串条目。12 项自动化测试、TypeScript 类型检查和 Git 差异检查通过。Lionel 已确认首次配置及依赖检查通过，M5 后续从本机项目目录启动复验完整 R7 路线。 [宏伟蓝图](../../reading-assistant-blueprint.html)
