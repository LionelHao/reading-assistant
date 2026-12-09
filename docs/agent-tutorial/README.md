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

第二行问题应含「晨光透过树叶」。两份元数据都显示版本 2，且 SHA-256 相同。试着省略 `{ text }`，渲染会在调用模型前报“变量不匹配”。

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
