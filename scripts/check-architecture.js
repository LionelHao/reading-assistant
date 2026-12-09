import { readdirSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { isBuiltin } from 'node:module';
import ts from 'typescript';

const violations = [];
for (const relative of readdirSync('src', { recursive: true })) {
  const path = relative.replaceAll('\\', '/');
  if (!/\.(?:[cm]?js|ts)$/.test(path)) continue;
  const file = ts.createSourceFile(path, readFileSync('src/' + path, 'utf8'), ts.ScriptTarget.Latest, true);
  function check(node) {
    const fail = (why) =>
      violations.push(
        path + ':' + (1 + file.getLineAndCharacterOfPosition(node.getStart()).line) + ' ' + why,
      );
    const specifier =
      ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
        ? node.moduleSpecifier
        : ts.isCallExpression(node) &&
            (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText() === 'require')
          ? node.arguments[0]
          : null;
    if (specifier && ts.isStringLiteralLike(specifier)) {
      const name = specifier.text;
      const target = name.startsWith('.') ? posix.join(posix.dirname(path), name) : name;
      if (path === 'shared/reading-rag.cjs') fail('共享 RAG 必须可独立在 JavaScriptCore 中运行');
      if (path.startsWith('main/domain/') && !/^(main\/domain\/|shared\/)/.test(target))
        fail('领域层不得导入 ' + name);
      if (
        path.startsWith('main/ai/graphs/') &&
        (isBuiltin(name) ||
          /^(electron|main\/(bootstrap|ipc|infrastructure|.*-store|.*-sync|github))/.test(target))
      )
        fail('工作流通过端口访问宿主能力');
      if (path.startsWith('renderer/') && (isBuiltin(name) || /^(electron|main\/)/.test(target)))
        fail('窗口只能使用 preload 白名单');
      if (/^(@langchain\/|langchain\b|langsmith\b)/.test(name) && !path.startsWith('main/ai/'))
        fail('模型框架依赖归入 main/ai');
      if (/^langsmith\b/.test(name) && !path.startsWith('main/ai/observability/'))
        fail('LangSmith 只能由脱敏指标适配器访问');
    }
    if (
      (ts.isStringLiteralLike(node) || ts.isTemplateTail(node)) &&
      node.text.includes('/chat/completions') &&
      path !== 'main/ai/models/reading-chat-model.ts'
    )
      fail('模型请求必须通过统一适配器');
    if (ts.isObjectLiteralExpression(node) && path.startsWith('main/')) {
      const value = (key) =>
        node.properties.find(
          (p) => ts.isPropertyAssignment(p) && p.name.getText().replace(/['"]/g, '') === key,
        )?.initializer;
      const role = value('role'),
        content = value('content');
      if (
        role &&
        ts.isStringLiteralLike(role) &&
        role.text === 'system' &&
        content &&
        (ts.isStringLiteralLike(content) || ts.isTemplateExpression(content))
      )
        fail('固定系统提示应在 prompts/ 登记');
    }
    ts.forEachChild(node, check);
  }
  check(file);
}
if (violations.length) throw new Error(violations.join('\n'));
console.log('领域、工作流、宿主、模型和共享运行时的依赖检查通过。');
