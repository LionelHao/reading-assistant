# 质量标注验收记录

2026-12-13，在 700ae634d45fab9dd0672e8463e517c9c3c1e05c 工作区用合成选区和讨论验证。没有使用真实书架、真实付费模型或远程反馈服务。

- AC-1 通过。[窗口测试](../../tests/discussion-quality-ui.test.js)及[桌面场景](../../scripts/fixtures/quality-window.js)覆盖默认关闭、仅有划线、全文讨论、空白和未完成回复、追问草稿、退出及跨讨论异步读写。[Mac 讨论栏](../../docs/validation/discussion-quality/overview.png)显示单条「有帮助」与整场「没帮上」同时保留。
- AC-2 通过。[存储测试](../../tests/discussion-quality-store.test.js)核验多人首答与互答、失败轮中已完成的发言、手动重试及旧单回复。整场独立保存有序发言范围，过期或乱序范围被拒绝。追加一轮后回读原评价仍为第 1 轮、1 条回复，主动更新才包含后续发言。
- AC-3 通过。6 项存储测试和 7 项窗口测试覆盖评分与原因校验、300 字上限、切换与放弃未保存修改、二次确认移除、重复提交、损坏存档和写失败保留输入。重建服务回读同一文件成功。[单条编辑器](../../docs/validation/discussion-quality/editor.png)在关闭再开启后恢复评价、原因和说明。
- AC-4 通过。[反馈预览](../../docs/validation/discussion-quality/preview.png)可逐条勾选，说明按纯文本显示。错误窗口和跨讨论目标拒绝访问。标注前后读取的讨论完全一致，删除讨论后独立文件移除。Electron 模拟接收端核对标注期间生成、搜索和追踪次数不增加，续聊后生成请求、追踪和讨论记录均不含合成标注。未接入真实发送。
- AC-5 通过。隔离 Electron 运行 1140 × 790 与 640 × 460 两种窗口。[小窗口回复区](../../docs/validation/discussion-quality/compact.png)实测高 171 px，[编辑器](../../docs/validation/discussion-quality/compact-editor.png)保留底部操作并可滚动。浏览器另用 4000 字回复检查滚动及 Esc。操作系统原生输入法和用户个人资料未实测。

## 验证命令

- 在独立临时目录用同一份 package.json 和锁文件执行 `npm ci --offline --no-audit --no-fund`，成功安装 194 个包。原工作区有运行中的 Electron，未重装其依赖。
- `npm run check` 通过，626 项测试全部通过，36 个离线场景、39 轮、45 次模拟请求。初次运行有一条文档检索回归，精简新增 README 段落后原有五个问题均命中，未修改检索逻辑或断言。
- `npm run check:electron` 和 `npm run check:electron -- --full-trace` 的隔离场景均通过。完整场景共 18 次模拟模型请求，追踪关闭时 0 批，模拟完整模式 6 批。每次场景均有既有联网用例的 1 次模拟搜索与 1 次模拟页面读取。
- `ios/Tests/check.sh` 和 `ios/Tests/check.sh --shelf-roundtrip` 通过。未新增手机标注功能。
- `npm run check:specs`、新增模块的 Prettier 检查和 `git diff --check` 通过。未打包或发布。
