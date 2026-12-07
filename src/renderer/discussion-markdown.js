import MarkdownIt from '../../node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs';

const markdown = new MarkdownIt({ html: false, breaks: true });
markdown.validateLink = url => /^https?:\/\//i.test(url);
// 讨论里的图片仅展示替代文字，打开外部来源由读者主动触发。
markdown.renderer.rules.image = (tokens, index, options, env, renderer) =>
  markdown.utils.escapeHtml(renderer.renderInlineAsText(tokens[index].children, options, env));

export function renderDiscussionReply(text) {
  return markdown.render(text);
}
