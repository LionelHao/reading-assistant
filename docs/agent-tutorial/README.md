# 在「模型试用」里学 Agent 开发

这组提交沿着同一条请求往下走。打开 GitHub 的单次提交，按每课的“阅读顺序”看差异，再运行练习。三个主题分别是 Prompt 管理、系统消息和工具定义。

在仓库根目录使用 Node.js 22.18 或更新版本，首次运行 `npm ci`。下文的命令均可离线运行，不读取本机密钥。点击桌面应用的「试算字符数」会直接提交给真实模型，可能产生费用。

## 1 · 让一条 Prompt 接受不同的原文

想把「读书让人保持好奇。」换成「晨光透过树叶」，应该动哪一行？

**阅读顺序**

1. 打开 [model/demo.md](../../prompts/model/demo.md)。把变化的原文写作 `{{text}}`，把固定指令留在 Markdown。
2. 在[清单](../../prompts/manifest.json)搜索 `model.demo`。它是一条 `user` 模板，`variables` 声明必填参数 `text`。清单还关联了测试文件。
3. 在 [reader.js](../../src/main/ipc/reader.js) 搜索 `model:example`。这个入口传入默认原文，生成的完整问题和修改前相同。只换例句时改这里的值即可。
4. [catalog.ts](../../src/main/ai/prompts/catalog.ts) 检查变量和模板哈希。替换只执行一遍，所以原文里即使含有 `{{text}}`，也能原样保留。

**动手试一遍**

```bash
node --input-type=module <<'JS'
import { prompt, promptMetadata } from './src/main/ai/prompts/index.ts';
for (const text of ['读书让人保持好奇。', '晨光透过树叶']) {
  console.log(prompt('model.demo', { text }));
  console.log(promptMetadata('model.demo'));
}
JS
```

第二条问题应含「晨光透过树叶」。两份元数据都显示版本 2，且 SHA-256 相同。试着省略 `{ text }`，渲染会在调用模型前报“变量不匹配”。

**修改指令时**，例如把“一句话”改成“只回复数字”，先更新[规格和验收样例](../../specs/009-agent-tutorial/spec.md)，再编辑模板。以下命令会更新清单并展示差异。检查版本与哈希是否只影响预期的模板。模板使用继承时还要检查子模板。

```bash
node scripts/check-prompts.js --update
git diff -- prompts/
npm run check:prompts
node --import ./scripts/offline-env.js --test tests/prompts.test.js
```

[测试中的“教学 1”](../../tests/prompts.test.js) 固定了默认问题。改变约定后需要同步更新该断言和 [Electron 窗口验收](../../scripts/check-electron-main.js)。只想学习后续步骤时，保留仓库提供的默认文案即可。

## 2 · 让系统规则和用户问题各占一条消息

打开 [trial_system.md](../../prompts/model/trial_system.md)。其中的“保留空格、标点和换行”约束模型如何准备参数。“统计哪句话”则由读者决定。之前试用只发用户消息，这次给试用增加了独立的系统模板。正式讨论仍使用自己的模板。

**阅读顺序**

1. 在[清单](../../prompts/manifest.json)里找到 `model.trial_system`。登记的角色为 `system`。编辑提示正文后，沿用第一课的更新命令。
2. 在 [executeTrial](../../src/main/reading-request.ts) 看 `messages`。代码在请求开始前组装一次消息，还把同一个 `promptId` 交给模型适配器。每次调用都可以通过版本和哈希定位到当时的规则。
3. [消息转换器](../../src/main/ai/models/messages.ts) 把两种角色分别转换成 LangChain 的 `SystemMessage` 和 `HumanMessage`。即使读者输入以 `system:` 开头，其角色仍是 user。消息分离便于检查输入，工具权限还要靠执行代码控制。

| 请求 | 消息顺序 | 模型可做的事 |
| --- | --- | --- |
| 第一次 | system → user | 直接回答，或请求工具 |
| 工具返回后 | system → user → assistant → tool | 根据工具结果作答，工具选择为 none |

**动手试一遍**

```bash
node --import ./scripts/offline-env.js --test --test-name-pattern='教学 2|试用面板只回填|并发试算' tests/model-runtime.test.js tests/trace-workflows.test.js
```

在[请求测试](../../tests/model-runtime.test.js)里对比两次请求开头的消息，确认系统提示只出现一次。在[追踪测试](../../tests/trace-workflows.test.js)里查看两个模型节点的 `promptId`、`promptVersion` 和 `promptHash`。测试用模拟回复检查代码发送了什么，无法证明模型在每个问题上都会遵守提示。

练习时可以把系统模板的第一句改为“用读者提问的语言回答，先给出结果，再用一句话解释依据。”更新清单并重跑上面的测试。若已启用 LangSmith full，用合成文字发起新试算，打开 `reading.trial → reading.model → Input → System` 查看变化。旧追踪保留修改前的消息。full 会上传当次问答与工具内容，详见[观测指南](../../src/main/ai/observability/README.md)。

## 3 · 用 LangChain 定义一个本地工具

在「模型试用」里输入“请调用 count_occurrences，统计「读书，读书，再读书」中「读书」出现了几次”。期望结果是 3。换成“这段话有多少个字符”，对应的工具仍是 `count_text`。

### 从描述读到执行

1. **说明用途。** 比较 [count_occurrences.md](../../prompts/tools/count_occurrences.md) 与 [count_text.md](../../prompts/tools/count_text.md)。前者数片段，后者数 Unicode 码点。工具描述影响模型如何选择工具。
2. **限定参数。** 在[工具注册表](../../src/main/ai/tools/registry.ts)找 `schemas.count_occurrences`。`text` 是原文，`term` 是待查片段。两项都不能是空串，严格对象会拒绝多出的字段。空格本身可以是查找目标，因此没有调用 `trim()`。
3. **实现计算。** 搜索 `const countOccurrences = tool(`。LangChain 的 [tool 函数](https://docs.langchain.com/oss/javascript/langchain/tools) 把执行函数与名称、描述和参数规则关联起来。示例用 `indexOf` 查找字面量，每次跳过已命中的长度。`aaaa` 中的 `aa` 算两次，点号只匹配点号。
4. **授予权限。** `trialTools` 只列出两项计数工具。模型能看到的 `toolSpecs` 和执行时的 `lookup` 共用这份名单。若模型请求读取书架，宿主会拒绝。登记一个工具不会自动开放所有工作流的权限。
5. **对照回填。** [试用入口](../../src/main/reading-request.ts) 把工具结果追加到消息。第二次请求的 `tool_call_id` 应当与第一次模型输出的调用 ID 一致。将工具名加入[追踪名称白名单](../../src/main/ai/observability/runtime.ts)，才能在调用树中直接认出它。

### 先绕开模型，单独验证计算

```bash
node --import ./scripts/offline-env.js --input-type=module <<'JS'
import { runTool } from './src/main/tools.ts';
const reply = await runTool({
  type: 'toolCall',
  id: 'match-1',
  name: 'count_occurrences',
  argumentsJson: JSON.stringify({ text: '读书，读书，再读书', term: '读书' }),
});
console.log(reply.toolCallId, reply.isError, reply.content);
JS
```

预期输出为 `match-1 false {"occurrences":3}`。将 `term` 设为 `''`，应看到 `isError` 变成 true。这个练习验证了参数与执行器。再运行下面的测试，检查模拟模型如何接收结果。

```bash
node --import ./scripts/offline-env.js --test --test-name-pattern='教学 3|注册表共享' tests/model-runtime.test.js tests/trace-workflows.test.js
```

### 再从 LangSmith 看一遍

如需真实调用，先完全退出已打开的开发应用。确认 [LangSmith 配置](../../src/main/ai/observability/README.md) 指向你的开发环境，在 macOS 终端执行 `READING_LANGSMITH_MODE=full npm start`。该命令只对本次启动生效，应用运行期间其他操作也会上传内容。仅使用允许上传的测试数据，模型请求可能计费。

在窗口右下角展开「模型试用」，输入本课第一句示例，点击「调用模型」。在 LangSmith 的 Tracing 页面选 Local，打开最新的 `reading.trial`。模型实际选择工具时，应能依次看到下表中的节点。

| 节点 | 查看哪里 | 应看到什么 |
| --- | --- | --- |
| 第一个 reading.model | Tools、Input、Output | 两个可用工具、系统规则和用户问题、模型提出的工具参数 |
| count_occurrences | Input、Output | text、term、调用 ID 和 `{"occurrences":3}` |
| 第二个 reading.model | Input、Output | 工具回填及最终回答 |

如果只有一次模型调用，先看第一个节点的 Tools 和 Output。模型可以选择直接回答。单独运行工具得到 3，只能说明计算正确。要确认这次回答真的调用过工具，还需看调用树和回填 ID。

接下来从[第四课](../rag-tutorial/04.md)开始，用项目里的文档搭建 RAG 资料库。
