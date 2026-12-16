# 062 · 工作区与本机作品验收

2026-12-15，基线 31c913f。使用隔离存储、合成资料与模拟传输，未调用真实模型，未向个人知识库写入。

- AC-1 通过。空书架、新作、项目内新建与返回、灵感预填和列表状态由 writing-ui 覆盖。真实窗口从[书架](../../docs/validation/writing/writing-home.png)进入新作，完成后从作品列表重开。
- AC-2 通过。独立 SQLite 测试恢复自动保存，旧版本写入被拒绝。停用、损坏、较高数据版本均不会阻止已有图书和原讨论重开，未改写异常数据库内容。
- AC-3 通过。非应用来源窗口无法获取作品列表，数量错误、多余字段、无归属项目和过期版本被拒绝。Electron 新作重开后阅读书架仍为两本，另以 iOS 独立与书架往返验证阅读兼容性。

## 复查入口

依赖在隔离目录按锁文件执行 `npm ci`。全仓运行 `npm run check`。写作专项用 `node --import ./scripts/offline-env.js --test tests/writing-*.test.js`。窗口分别运行 `npm run check:electron -- --writing-screens` 和 `npm run check:electron -- --full-trace`。每轮共 23 次模拟模型调用，其中写作 3 次。窗口发布步骤止于取消，提交和更新另用模拟端验证。没有评估真实模型文风或远端可用性。

最终检查通过。67 份规格和 84 条提示词清单一致，架构、ESLint、格式、TypeScript、931 项 Node 测试及 36 个离线场景均通过，包含 67 项写作专项。另跑 40 项 Python 回归、两个 iOS 离线入口及 `git diff --check`。保留原工作区 329 项既有状态，没有替换运行包。
