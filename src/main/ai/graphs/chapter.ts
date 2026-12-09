import '../observability/bootstrap.ts';
import { END, START, StateGraph, StateSchema } from '@langchain/langgraph';
import { z } from 'zod';
import type { ModelRequest } from '../../llm.ts';
import type { AssistantMessage, Usage, StopReason } from '../../types.ts';
import { prompt } from '../prompts/index.ts';
import { traceStep } from '../observability/runtime.ts';
import { parseDraft, type Draft, type Span } from './chapter-draft.ts';

interface Call {
  stage: 'extract' | 'merge';
  elapsedMs: number;
  usage?: Usage;
  stop: StopReason;
  retry: boolean;
  invalid?: boolean;
}
interface Checkpoint {
  batches: Draft[];
  merges: Record<string, Draft>;
  runs: Call[];
}
interface ChapterRun {
  title: string;
  batches: Span[][];
  signal: AbortSignal;
  checkpoint: Checkpoint;
  generate(request: ModelRequest): { result(): Promise<AssistantMessage> };
  persist(): void;
  checkModel(): void;
}

type Key = number | string;
type Work = { stage: 'extract'; key: number } | { stage: 'merge'; key: string; children: Key[] };

/** 保留已有 4 路归并的「层号:组首项」键。末尾的单项直接进入下一层。 */
function schedule(count: number) {
  const tasks: Work[] = [];
  let keys: Key[] = Array.from({ length: count }, (_, index) => index);
  for (let index = 0; index < count; index++) tasks.push({ stage: 'extract', key: index });
  for (let level = 0; keys.length > 1; level++) {
    const combined: Key[] = [];
    for (let index = 0; index < keys.length; index += 4) {
      const children = keys.slice(index, index + 4);
      if (children.length === 1) {
        combined.push(children[0]);
        continue;
      }
      const key = `${level}:${index}`;
      tasks.push({ stage: 'merge', key, children });
      combined.push(key);
    }
    keys = combined;
  }
  return tasks;
}

const state = new StateSchema({
  cursor: z.int().nonnegative(),
  retry: z.boolean(),
  raw: z.string().optional(),
});
type State = typeof state.State;

export async function runChapter(run: ChapterRun): Promise<Draft> {
  const { batches, signal, checkpoint, checkModel, persist } = run;
  if (!batches.length) throw new Error('章节没有可提炼的原文。');
  const tasks = schedule(batches.length);
  const resultKey = tasks[tasks.length - 1].key;
  const read = (key: Key) => (typeof key === 'number' ? checkpoint.batches[key] : checkpoint.merges[key]);
  const pending = tasks.filter((job) => !read(job.key));

  async function request(current: State, payload: Span[] | Draft[]) {
    signal.throwIfAborted();
    checkModel();
    const task = pending[current.cursor];
    const merging = task.stage === 'merge';
    const final = task.key === resultKey;
    const system =
      prompt('chapter.study', {
        mode: prompt(merging ? 'chapter.merge' : 'chapter.extract'),
        limit: prompt(final ? 'chapter.final' : 'chapter.batch'),
      }) + (current.retry ? '\n' + prompt('chapter.retry') : '');
    const start = performance.now();
    const reply = await run
      .generate({
        phase: merging ? 'chapter_merge' : 'chapter_extract',
        promptId: 'chapter.study',
        messages: [
          { role: 'system', content: system },
          {
            role: 'user',
            content: JSON.stringify({
              chapter: run.title,
              [merging ? 'items' : 'spans']: payload,
            }),
          },
        ],
        tools: [],
        toolChoice: 'none',
        signal,
      })
      .result();
    checkpoint.runs.push({
      stage: task.stage,
      elapsedMs: Math.round(performance.now() - start),
      ...(reply.usage && { usage: reply.usage }),
      stop: reply.stopReason,
      retry: current.retry,
    });
    persist();
    signal.throwIfAborted();
    checkModel();
    if (reply.errorMessage || reply.stopReason === 'error' || reply.stopReason === 'aborted') {
      throw new Error('模型请求未完成，请重试此章节。');
    }
    const raw =
      reply.stopReason === 'stop'
        ? reply.content
            .filter((block) => block.type === 'text')
            .map((block) => block.text)
            .join('')
        : '';
    return { raw };
  }

  function validate(current: State) {
    signal.throwIfAborted();
    checkModel();
    const job = pending[current.cursor];
    const allowed = new Set(
      job.stage === 'extract'
        ? batches[job.key].map((span) => span.id)
        : job.children.flatMap((key) => {
            const { summary, points } = read(key);
            return [...summary, ...points].flatMap((item) => item.refs);
          }),
    );
    let draft: Draft | null = null;
    let invalidJson = false;
    try {
      draft = parseDraft(current.raw ?? '', allowed, job.key === resultKey);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      invalidJson = true;
    }
    if (!draft) {
      checkpoint.runs[checkpoint.runs.length - 1].invalid = true;
      persist();
      if (!current.retry) return { retry: true, raw: '' };
      throw new Error(
        invalidJson
          ? '模型输出不是有效的 JSON，请重试此章节。'
          : '模型未返回完整且有出处的提炼结果，请重试此章节。',
      );
    }
    if (job.stage === 'extract') checkpoint.batches[job.key] = draft;
    else checkpoint.merges[job.key] = draft;
    persist();
    return { cursor: current.cursor + 1, retry: false, raw: '' };
  }

  const next = ({ cursor }: State) => pending[cursor]?.stage ?? END;
  const graph = new StateGraph(state)
    .addNode('extract', (current) => {
      const job = pending[current.cursor];
      if (job.stage !== 'extract') throw new Error('章节提取任务无效。');
      return traceStep(
        'reading.chapter.extract',
        'chain',
        () => ({ batch: job.key, retry: current.retry, spans: batches[job.key].length }),
        () => request(current, batches[job.key]),
        ({ raw }) => ({ characters: raw.length }),
      );
    })
    .addNode('merge', (current) => {
      const job = pending[current.cursor];
      if (job.stage !== 'merge') throw new Error('章节合并任务无效。');
      return traceStep(
        'reading.chapter.merge',
        'chain',
        () => ({ group: job.key, retry: current.retry, items: job.children.length }),
        () => request(current, job.children.map(read)),
        ({ raw }) => ({ characters: raw.length }),
      );
    })
    .addNode('validate', validate)
    .addConditionalEdges(START, next)
    .addEdge('extract', 'validate')
    .addEdge('merge', 'validate')
    .addConditionalEdges('validate', next)
    .compile();
  // 一个任务至多两次生成、两次验证。SQLite 检查点是恢复时的唯一事实来源。
  return traceStep(
    'reading.chapter',
    'chain',
    () => ({ batches: batches.length, pending: pending.length, reused: tasks.length - pending.length }),
    async () => {
      await graph.invoke({ cursor: 0, retry: false }, { signal, recursionLimit: pending.length * 4 + 3 });
      signal.throwIfAborted();
      checkModel();
      return read(resultKey);
    },
    ({ summary, points }) => ({ summaries: summary.length, points: points.length }),
  );
}
