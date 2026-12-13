# 验收记录

2026-12-11 · 分支 `codex/agent-tutorial`，HEAD `95f3ce8`。启动时 251 项工作区变更，原图和新版行为都来自工作区。基线 28 份规格及 `git diff --check` 通过。

- AC-1 通过。原图 SHA-256 前后均为 `260f5fa8d88a5faa43b922413cced5c8b080ae2a0546f10e572b97b790b22bb5`。[新版 HTML](../../docs/architecture/agent-decision-flow-v2.html) 的 SHA-256 为 `e2cd922fa07ce7ac09d706bdf0cc575c9cb450f987e347a2826ea78ca176e50c`。已核对相对链接目标、源码起始行范围及 Mac 装配。文档单独说明兼容路径和手机范围。
- AC-2 通过。核对原图八个问题及回看、多人发言、建议等分支，结合 [讨论主图](../../src/main/ai/graphs/discussion.ts)、[伙伴子图](../../src/main/ai/graphs/companions.ts)、[回看用例](../../tests/recall-session.test.js)、[伙伴用例](../../tests/companion-graph.test.js) 人工核对决策条件。隔离 Chrome 检查 6 组新旧对照、19 个案例的节点与连线、高亮、计数栏、展开与复位。案例的调用次数为给定前提下的静态推演，未将其作为真实模型测试结果。
- AC-3 通过。以本地文件离线加载，分别验证 1440、1024、768、390、320 像素视口，未观察到页面横向溢出、脚本错误或外部请求。打印预览调整后复核 4 页 A4，打印后恢复原案例与展开状态。未测其他浏览器、实际打印机或真机。

## 工程检查

实施前登记后 `npm run check:specs` 通过 29 份规格。隔离 `npm ci --offline --no-audit --no-fund` 安装 189 个包。工作区 `npm run check` 通过 29 份规格、56 条提示词、分层、风格、类型、463 项 Node 测试及 36 个离线场景（39 轮、45 次模拟请求）。新 HTML 单独通过 Prettier 与浏览器复检，`git diff --check` 通过。未改应用或项目依赖。

本轮无应用构建。已删除无占用的隔离依赖目录、两份临时依赖清单和一份打印测试 PDF，保留截图及日志。同卷可用空间由 445,731,756 KiB 升至 446,007,036 KiB，实测增加 275,280 KiB。

## 2026-12-12 源码对照

基线 `95f3ce8`，工作区已有 253 项变更。

- AC-4 通过。新版 HTML 的 SHA-256 更新为 `655809897e7c0d4c6dcc3003c92b5e46e78c068b3ebfa215e6b84be2e3babda0`，原图哈希不变。离线 Chrome 逐段核对 40 处渲染正文与工作区源文件，验证 17 个图节点的键盘操作、移动端弹窗、6 个环节、19 个案例及五档视口。打印生成 7 页，恢复案例与展开状态。隔离 npm ci、npm run check（463 项测试及 36 个模拟场景）、HTML 格式和 git diff --check 通过。未调用真实模型。
