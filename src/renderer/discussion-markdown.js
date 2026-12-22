import MarkdownIt from '../../node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs';

const markdown = new MarkdownIt({ html: false, breaks: true });
markdown.validateLink = (url) => /^https?:\/\//i.test(url);
// 讨论里的图片仅展示替代文字，打开外部来源由读者主动触发。
markdown.renderer.rules.image = (tokens, index, options, env, renderer) =>
  markdown.utils.escapeHtml(renderer.renderInlineAsText(tokens[index].children, options, env));

export function renderDiscussionReply(text, { cjkEmphasis = false } = {}) {
  // 中文标点紧挨汉字时可能让两个相邻的粗体串在一起。在解析期间隔开
  // 标点和星号，移除临时字符后，代码示例与正文中都不残留额外字符。
  const joiner = '\u2060';
  if (!cjkEmphasis || !text.includes('**') || text.includes(joiner)) return markdown.render(text);
  const source = text.replace(/\*\*([^\s*](?:[^*\n]*[^\s*])?)\*\*/gu, (pair, inner) =>
    /^\p{P}|\p{P}$/u.test(inner) && /\p{Script=Han}/u.test(inner)
      ? '**' + joiner + inner + joiner + '**'
      : pair,
  );
  return markdown.render(source).replaceAll(joiner, '');
}
