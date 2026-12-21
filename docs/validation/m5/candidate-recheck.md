# M5 macOS 候选安装包验证

这是旧安装包方案的历史记录。2026-12-06，在 Apple M1 arm64、macOS 26.6.2（25G83）上生成并验证阅读助理 0.1.0 的 Developer ID 签名候选。挂载、启动及阅读检查通过。该候选当时未提交公证。现行 M5 验收采用本机项目目录启动。 [M5 阶段规划](./plan.md)

| 验收项 | 实测结果 |
| --- | --- |
| 源码及依赖 | 基于提交 `573df479463ef966e11d434c9b7241933b337a2c` 加工作区已验收改动。锁定 Electron 45.6.1 与运行时依赖，通过 `npm ci --omit=dev --ignore-scripts` 安装。清单记录实际纳入的每个源文件、工作区差异、锁文件和构建脚本的 SHA-256。 [候选清单](./candidate-manifest.json) |
| 包内容和敏感文件检查 | 从挂载镜像复制后扫描 3,739 个文件，检查实际开发密钥值及常见的凭据、数据库和开发配置路径，均无命中。正文提取和清洗依赖随包。PDF.js Worker、字体、169 个 CMap 文件、WASM 和 ICC 资源已核对。 [资源检查](./candidate-resources.json) |
| 签名及公证 | 应用和 DMG 的 Developer ID 签名通过校验。应用为 arm64，Hardened Runtime 已启用。钥匙串中找不到 `reading-assistant-notary`，尚未提交公证。票据检查显示无票据，Gatekeeper 对 DMG 和应用返回 `Unnotarized Developer ID`（退出码 3）。 [签名和 Gatekeeper 记录](./candidate-signing.json) |
| 挂载与安装启动 | `hdiutil verify` 通过，只读挂载并核对 `Applications` 快捷入口，将应用复制到隔离安装目录后通过 macOS Launch Services 启动。打开「设置」，确认模型未配置、密钥框为空。将 TXT 和 PDF 同批拖入书架，TXT 显示 170 个字符和三节目录，PDF 两页画布和可选文字层均加载。使用隔离用户数据，GitHub 同步处于关闭状态。 [安装实测](./candidate-launch.json) · [设置截图](./m5-candidate-settings.png) · [PDF 第 2 页截图](./m5-candidate-pdf.png) |
| 临时产物清理 | 镜像已卸载，测试应用已退出。实际清除了两次中止构建的暂存目录、一个安装测试副本、一个隔离测试资料目录及临时文件。卷可用空间从 519,296,540,672 增至 520,417,574,912 字节，实测增加 1,121,034,240 字节。项目及嵌套验证目录、常见安装位置的盘点未发现此前正式包。 [清理明细](./candidate-cleanup.json) |

## 历史候选包记录

- 原路径为 `/private/tmp/reading-assistant-m5-candidate.oGkcQY5E/dmg/reading-assistant.dmg`。本机启动验证通过后已实际删除。 [清理记录](./local-start-cleanup.json)
- 大小为 176,878,814 字节，签名后与清理后复核的 SHA-256 均为 `c8cc9a358776a910217d0b44a293a874077c057b353b5e470d83893726a7c519`。
