# 验收记录

基线为本地 main 的 2ea280505dcc9694ef498c6d469730533ec6880a，已有未提交的三端工作区、阅读排版、EPUB 等改动，含 PRODUCT.md、README.md、规格索引及 discussion.js。开始前 git diff --check 通过，原有变更保留。未授权真实模型或私人库测试。

- AC-1 通过。[渲染对照](../../tests/discussion-prompts.test.js)核对单人、多人和写作讨论的实际消息与工具来源，保留写作起草和改写边界。agent.answer 1→2、agent.shared 1→2、agent.rules 3→4、writing.discuss 2→3、tools.list 和 tools.read 1→2。完整哈希见[清单](../../prompts/manifest.json)，章节缓存版本仍为 1。
- AC-2 通过。[索引测试](../../tests/dev_brain_browse_test.py)以隔离 Git 镜像和 SQLite 验证 32 个目录、33 份直属文档、中文目录名和标题筛选、30 项分页、无重复及空结果。普通翻页只生成本页简介，明确不读正文时只取文件名。
- AC-3 通过。[模拟阅读模型](../../tests/reading-agent.test.js)在三轮工具调用和最后一次回答中选中第二份同名笔记，核对原文、编号及跳转。[真实只读进程](../../tests/rag-projects.test.js)连接合成索引，核对指定文档、固定提交、行号和数据库字节未变。另验长段落末尾命中。
- AC-4 通过。单类许可、只列目录、拒读正文、失效引用、误返其他文件、无效行号、旧版、删除、撤权、取消和不可用路径均有测试。模拟模型、公开搜索和完整追踪验证初始请求无目录，已排除项、未选文件原文、路径和版本不交给模型，短名称和临时引用不进入公开查询，目录与简介不进同步和远程追踪。

## 2026-12-22 回归记录

- 隔离目录按现有锁文件执行 `npm ci --no-audit --no-fund`，用该依赖复跑 099 专项 19 项通过。工作区 `npm run check` 通过，含 100 份规格、84 条提示词、架构、静态检查、1,118 项 Node 测试以及离线 36 个场景、39 轮、45 次模拟请求。优化未筛选分页后再跑 099 专项 19 项及 Python 目录 6 项通过。
- 使用既有 brainrag 虚拟环境运行 `python -B tests/dev_brain_browse_test.py -v` 及 unittest discover 的 `dev_brain_incremental_test.py`、`rag_projects_test.py`，分别通过 6、18、6 项。仅使用合成资料。真实模型请求 0 次，未验证实际模型选择工具的概率或真实个人库内容。
- `npm run check:electron` 通过，含 23 次模拟调用。默认工具链无法定位 iphoneos SDK，指定本机 Xcode 后，`DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer npm run check:ios` 完整通过，含书架往返检查。最终 `git diff --check` 通过。
