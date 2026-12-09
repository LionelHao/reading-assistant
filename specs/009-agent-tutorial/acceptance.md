# 验收记录

基线为 9082446。独立目录执行 npm ci，提示词、模型和独立工作流的 19 项基线测试通过。

- AC-1 通过。[模板测试](../../tests/prompts.test.js)验证一次替换和变量校验，[窗口验收](../../scripts/check-electron-main.js)核对默认问题全文。独立安装的 npm run check 通过 110 项测试、36 个离线场景。只更新 model.demo 至版本 2，章节缓存版本仍为 1。
- AC-2 待验证。
- AC-3 待验证。
