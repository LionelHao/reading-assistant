const form = document.querySelector('#model-form');
const promptField = document.querySelector('#prompt');
const submitButton = form.querySelector('[type="submit"]');
const exampleButton = document.querySelector('#example');
const status = document.querySelector('#status');
const result = document.querySelector('#result');
const response = document.querySelector('#response');
const tools = document.querySelector('#tools');
const toolResults = document.querySelector('#tool-results');

/**
 * 点击「试算字符数」时填入示例提示词，再通过 requestSubmit 触发表单的正常校验和提交流程。
 * 示例里的「读书让人保持好奇。」包含句号，共 9 个 Unicode 码点。
 * @example exampleButton.click(); // 效果和用户在页面点击「试算字符数」相同
 */
exampleButton.addEventListener('click', async () => {
  try {
    promptField.value = await window.readingAssistant.modelExample();
    form.requestSubmit();
  } catch (error) {
    status.textContent = error.message;
  }
});

/**
 * 把主进程推送的一条进度显示在页面上。update.type 表示这条更新的种类。
 * text_delta 将 delta 追加到回复区，tool_start 用 label 更新状态，tool_result 则根据 label、
 * content 和 isError 新增一条工具结果。页面将回复和工具结果当作纯文字显示。
 * @example
 * showUpdate({ type: 'text_delta', delta: '主题阅读' }); // 回复区追加这四个字
 * showUpdate({ type: 'tool_start', label: '字符统计' }); // 状态栏显示正在调用字符统计
 * showUpdate({ type: 'tool_result', label: '字符统计', content: '{"characters":9}', isError: false });
 */
function showUpdate(update) {
  switch (update.type) {
    case 'text_delta':
      response.append(update.delta);
      result.hidden = false;
      status.textContent = '正在生成回复…';
      break;
    case 'tool_start':
      status.textContent = `正在调用${update.label}…`;
      break;
    case 'tool_result': {
      const item = document.createElement('li');
      item.textContent = `${update.label} ${update.isError ? '失败' : '完成'} · ${update.content}`;
      toolResults.append(item);
      tools.hidden = false;
      status.textContent = '正在根据工具结果生成回复…';
      break;
    }
  }
}

/**
 * 处理表单提交。event 是浏览器发来的提交事件，preventDefault 阻止浏览器执行默认提交。
 * 检查提示词后暂时禁用两个按钮，清空旧的回复和工具结果，通过预加载脚本调用主进程。
 * 请求期间由 showUpdate 刷新进度。结束时显示完整回复、可用的 token 用量或错误，并恢复按钮。
 * @example
 * promptField.value = '请用一句话解释什么是主题阅读。';
 * form.requestSubmit(); // 浏览器校验通过后自动运行这个处理函数
 */
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (submitButton.disabled) return;

  const prompt = promptField.value.trim();
  if (!prompt) {
    status.textContent = '请输入提示词。';
    promptField.focus();
    return;
  }

  submitButton.disabled = true;
  exampleButton.disabled = true;
  status.textContent = '正在请求模型…';
  result.hidden = true;
  response.textContent = '';
  tools.hidden = true;
  toolResults.replaceChildren();

  try {
    const reply = await window.readingAssistant.askModel(prompt, showUpdate);
    if (reply.error) {
      status.textContent = reply.error;
      return;
    }
    response.textContent = reply.text;
    result.hidden = false;
    const message = reply.truncated ? '回复达到长度上限。' : '已收到回复。';
    status.textContent = reply.usage
      ? `${message} 输入 ${reply.usage.input} tokens，输出 ${reply.usage.output} tokens。`
      : message;
  } catch {
    status.textContent = '无法调用模型，请重试。';
  } finally {
    submitButton.disabled = false;
    exampleButton.disabled = false;
  }
});
