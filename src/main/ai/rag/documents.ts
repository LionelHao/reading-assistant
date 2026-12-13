import '../observability/bootstrap.ts';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Document } from '@langchain/core/documents';
import { z } from 'zod';

export const projectRoot = realpathSync(fileURLToPath(new URL('../../../../', import.meta.url)));
const sources = [
  'README.md',
  'AGENTS.md',
  'prompts/README.md',
  'src/main/ai/observability/README.md',
  'docs/adr/0001-agent-runtime.md',
  'docs/architecture/agent-runtime.md',
  'docs/agent-tutorial/README.md',
  'docs/articles/book-rag-evidence-first.md',
  'docs/book-to-knowledge-architecture.md',
  'docs/design/reading-workspace-interaction.md',
  'docs/ios-native-plan.md',
  'docs/reading-assistant-prd.md',
  'evals/README.md',
  'ios/README.md',
];
const identity = z.object({ source: z.string().trim().min(1), title: z.string().trim().min(1) });
const parsed = z.discriminatedUnion('kind', [
  identity.extend({ kind: z.literal('pdf'), pages: z.array(z.string()) }),
  identity.extend({ kind: z.enum(['markdown', 'txt', 'epub', 'web']), text: z.string() }),
]);
export type PageMetadata = {
  source: string;
  title: string;
  version: string;
  page: number | null;
  kind: z.infer<typeof parsed>['kind'];
};
export type RagPage = Document<PageMetadata>;

// 只接受已解析的正文。source 是引用标识，绝不把它当作要打开的 URL 或路径。
export function toDocuments(input: unknown): RagPage[] {
  const item = parsed.parse(input);
  const { source, title, kind } = item;
  const pages = item.kind === 'pdf' ? item.pages : [item.text];
  const version = createHash('sha256')
    .update(JSON.stringify([kind, pages]))
    .digest('hex');
  return pages.flatMap((pageContent, index) =>
    pageContent.trim()
      ? [
          new Document<PageMetadata>({
            pageContent,
            metadata: { source, title, kind, version, page: kind === 'pdf' ? index + 1 : null },
          }),
        ]
      : [],
  );
}

export function projectDocuments(root = projectRoot): RagPage[] {
  const base = realpathSync(root);
  return sources.flatMap((source) => {
    const path = join(base, source);
    const info = statSync(path, { throwIfNoEntry: false });
    if (!info) return [];
    if (!info.isFile() || realpathSync(path) !== path) throw new Error('文档必须是项目内的普通文件。');
    const text = readFileSync(path, 'utf8');
    const title = text.match(/^# +(.+)$/m)?.[1] ?? source;
    return toDocuments({ source, title, kind: 'markdown', text });
  });
}
