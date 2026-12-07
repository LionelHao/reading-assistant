# 阅读助理

基于 Electron 的桌面阅读应用。支持导入公开网页、TXT 和带文字层的 PDF，在本地书架阅读、圈选文字并恢复阅读位置。

## 本地启动

使用 Node.js 22.13.0 或更新版本。首次启动时，在项目目录执行：

```sh
npm ci
npm start
```

书架左侧可粘贴公开网页链接，也可点击「导入 TXT 或 PDF」选择文件，或将文件拖进窗口。导入成功后会打开正文。TXT 自动识别 UTF-8 和 GB18030，PDF 使用原页面排版和可选中的文字层。当前单文件上限为 64 MiB。关闭后重新启动会打开上次阅读的资料。

如果微信限制直接读取，应用会打开原网页继续导入。若微信页面要求验证，在页面按提示完成即可。原文打开后，应用会提取正文并放入书架。

如需启用模型，复制 `.env.example` 为 `.env`，填写 `DEEPSEEK_API_KEY` 后重启。已配置模型时，导入网页会先请求 Agent 调用正文提取工具，模型暂时不可用时也可在本地提取。书架和阅读位置存储在 Electron 用户数据目录。

模型调用使用 DeepSeek 的 OpenAI 兼容 Chat Completions 接口，默认模型是 `deepseek-flash`。程序会将 `/chat/completions` 追加到 `DEEPSEEK_BASE_URL`。修改配置后重启应用。

## 选区讨论与检索

圈选正文后，点击「讨论选区」提问。助理会按问题决定是否查阅其他资料，引用可打开对应文章、PDF 页或 GitHub 项目原文。回复会随接收进度保存，应用重开后可从该资料的「讨论」打开历史。

本机 Ollama 上运行 `ollama pull bge-m3` 后，书架会在后台生成向量索引。生成期间仍可按关键词检索。项目笔记使用独立的 dev-brain 索引，默认查找 `~/vaults/dev-brain-rag`。如果安装在其他位置，可在 `.env` 设置 `DEVBRAIN_RAG_PATH`。项目索引使用现有 GitHub CLI 授权读取私有库。

## L03 和 L04 实践

展开窗口右下角的「模型试用」，再点击「试算字符数」。第一次请求允许模型调用本地 `count_text` 工具。主进程拼接分段参数，使用 JSON Schema 校验后执行工具，并用 `tool_call_id` 将结果交回模型。第二次请求生成最终回复。工具按 Unicode 码点计数，包含标点、空格和换行。示例「读书让人保持好奇。」共 9 个字符。

本示例使用 DeepSeek 的非思考模式，每次提交最多执行一轮工具调用。普通提示词仍可以直接得到流式回复。

## 工程结构

- `src/main/types.ts` 定义用户消息、助手消息、工具结果和模型事件。
- `src/main/stream.ts` 从字节流解析 SSE，并提供事件迭代和最终结果两种读取方式。
- `src/main/llm.ts` 将 DeepSeek 的流式数据转换为应用事件。
- `src/main/tools.ts` 定义工具及其参数 schema，统一处理参数校验与执行结果。
- `src/main/reading-request.ts` 消费模型事件并完成一轮工具执行与结果回填。
- `src/main/web-import.js` 为 Agent 提供网页正文提取，保留可阅读的结构和来源。
- `src/main/library.js` 处理本地文件与网页导入，存储书架和阅读位置。
- `src/main/discussion.js` 将选区、历史和检索证据交给模型，并持续保存回复。
- `src/main/shelf-search.js` 和 `src/main/project-search.js` 提供书架和项目笔记检索。
- `src/main/index.js` 管理窗口、应用资源及模型和书架请求。API Key 由主进程读取。
- `src/main/preload.cjs` 提供隔离的书架和模型接口。
- `src/renderer/` 提供书架、正文与模型试用界面。

运行 `npm run typecheck` 可检查主进程的 TypeScript 类型。
