# 桌面讨论交付验收

2026-12-13，Mac 本机，Node 22.22.2。依据本轮已确认的[产品选择](../../PRODUCT.md)和[执行设计](plan.md)。[总览与逐题证据](../../docs/validation/discussion-delivery/index.html) · [版本、调用数及桌面证据](../../docs/validation/discussion-delivery/verification.json) · [专项验收](../051-delivery-evaluation/acceptance.md)

## 问题与修复

原流程把是否取证同时用作判断能否保留的条件。历史编号直接进入新请求，流式校验以整段为单位。模型结束后，即便所有段落都被拒绝，宿主仍可能把通用缺证文案作为正常发言，进而申请归档。标注所反映的现象可在合成场景重现，私人原句、姓名、原始日志均未写入题库或验收件。

- AC-1 通过。[范围与渲染测试](../../tests/delivery-intent.test.js)覆盖短选段措辞、否定、引文、选段作搜索主题、无选段、伪造联网路线。规划、取证与回答都执行本轮边界。[B01](../../docs/validation/discussion-delivery/after/index.html#B01)在两个阶段均不含上轮内容。
- AC-2 通过。一次规划输出可选回答目标，旧计划由宿主适配。选段判断、无需查阅的交流、核实再判断、补查获准网页分别验证。显式取证不因目的改变而放宽。[D01](../../docs/validation/discussion-delivery/after/index.html#D01)保留事实与独立意见，D02 仅保留事实并提示缺少判断。
- AC-3 通过。[引用版本测试](../../tests/delivery-context.test.js)、[回看渲染](../../tests/recall-render.test.js)、[历史专项](../../docs/validation/discussion-delivery/after/index.html#C01)覆盖获准历史、回看、联网确认、交叉首答、同号新卡、历史全角与异形号。模型专用副本在字节预算计算前转换，卡片与原始记录不改写。
- AC-4 通过。[单元测试](../../tests/delivery-units.test.js)与 E、F 组核查遗漏标记、问句的附带解释、显式依赖、引语、错数、比例、要点交叉、截断和分片。判定先于所有可见帧。C01 的原始三段在旧版全部被拒绝，改后保留四个有效单元，拒绝带旧号的事实单元。
- AC-5 通过。[宿主](../../tests/companion-session.test.js)、[窗口](../../tests/companion-ui.test.js)、[目标绑定](../../tests/delivery-retry.test.js)覆盖一方失败、两人失败、断流、取消、手动重试及授权变化。失败不触发邀请、自动补查或归档，独立发言依旧有效，交叉缺少完整首答就停止。共享回顾失败时不追加研究版本，也不提示已保存。
- AC-6 通过。[隔离 Electron](../../scripts/check-electron-main.js)在 off 和模拟 full 各验证三轮，实际渲染独立判断、只看选段和校验失败的重试按钮。三轮为 complete、complete、failed，共八次模拟请求。完整冒烟各 29 次模拟模型请求，模拟追踪批次为 0 和 10。未放行未核实正文或本机交付事件。[追踪测试](../../tests/observability.test.js)另验 metrics 白名单。iOS 两项脚本共 14 个 PASS。

## 实施与交付范围

执行前记录含 252 项在途改动的工作区和文件哈希。规格和任务编号一致性先行检查通过。执行了 npm ci，npm run check 通过 52 份规格、67 个提示、架构、格式、类型、739 项测试与 36 个通用离线场景。git diff --check 通过。桌面两种隔离配置均通过，iOS 运行 ios/Tests/check.sh 和同脚本的 --shelf-roundtrip。全文追踪使用本地拦截和合成配置。未更改手机检索策略、同步格式、模型供应商或付费调用预算。

本次没有正式构建、安装包替换、应用发布或用户数据迁移。两个最终 Electron 临时目录均由原脚本清除并验证，前后空间与 SHA-256 见验收记录。正式包删除 0 项。保留工作区快照和本地运行证据。撤回需一起回退宿主、窗口、提示清单和测试，不需要回写历史。

自动检查覆盖确定的输入、引用归属和可见行为。未验证真实模型对新协议的服从程度。语义相近但论据错位、未明说的依赖和非标准表述可能漏检或误拦，需结合人工复核评估。
