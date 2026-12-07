# 阅读助理

基于 Electron 的桌面应用。输入提示词后，模型回复会逐段显示在窗口里，并同步打印到启动应用的终端。

## 本地启动

使用 Node.js 22.12.0 或更新版本。首次配置时，在项目目录执行：

```sh
npm ci
cp .env.example .env
```

在 `.env` 中填写 `DEEPSEEK_API_KEY`，然后运行 `npm start`。可以先输入「请用一句话解释什么是主题阅读。」并点击「调用模型」。项目的 Git 忽略规则已包含 `.env`。

模型调用使用 DeepSeek 的 OpenAI 兼容 Chat Completions 接口，默认模型是 `deepseek-flash`。程序会将 `/chat/completions` 追加到 `DEEPSEEK_BASE_URL`。修改配置后重启应用。

## L03 和 L04 实践

点击「试算字符数」。第一次请求允许模型调用本地 `count_text` 工具。主进程拼接分段参数，使用 JSON Schema 校验后执行工具，并用 `tool_call_id` 将结果交回模型。第二次请求生成最终回复。工具按 Unicode 码点计数，包含标点、空格和换行。示例「读书让人保持好奇。」共 9 个字符。

本示例使用 DeepSeek 的非思考模式，每次提交最多执行一轮工具调用。普通提示词仍可以直接得到流式回复。

## 工程结构

- `src/main/types.ts` 定义用户消息、助手消息、工具结果和模型事件。
- `src/main/stream.ts` 从字节流解析 SSE，并提供事件迭代和最终结果两种读取方式。
- `src/main/llm.ts` 将 DeepSeek 的流式数据转换为应用事件。
- `src/main/tools.ts` 定义工具及其参数 schema，统一处理参数校验与执行结果。
- `src/main/reading-request.ts` 消费模型事件并完成一轮工具执行与结果回填。
- `src/main/index.js` 管理窗口，加载本地配置并处理模型调用。API Key 由主进程读取。
- `src/main/preload.cjs` 提供提交提示词和接收进度更新的方法。
- `src/renderer/` 负责输入、调用状态和回复展示。

运行 `npm run typecheck` 可检查主进程的 TypeScript 类型。
