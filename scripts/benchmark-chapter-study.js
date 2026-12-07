import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadEnvFile } from 'node:process';
import { setTimeout } from 'node:timers/promises';
import { createLibrary } from '../src/main/library.js';
import { createShelfSearch } from '../src/main/shelf-search.js';
import { createChapterStudy } from '../src/main/chapter-study.js';
import { createDiscussionStore } from '../src/main/discussion-store.js';
import { createDiscussions } from '../src/main/discussion.js';
import { modelConfiguration } from '../src/main/model-settings.ts';
import { citationNumbers } from '../src/shared/citations.js';

const [pdf, root, output, mode] = process.argv.slice(2);
assert.ok(pdf && root && output, '用法：node scripts/benchmark-chapter-study.js <教材PDF> <隔离书架路径> <结果JSON> [--adaptive-only]');
const adaptiveOnly = mode === '--adaptive-only';
try { loadEnvFile(new URL('../.env', import.meta.url)); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
assert.ok(modelConfiguration().apiKey, '需要已配置的模型。');
await mkdir(root, { recursive: true, mode: 0o700 });

// PDF 物理页码与正文判定均在对照运行前确定。
const cases = [
  { id: 'E1', prompt: '本书哪一段解释单层感知机为什么无法表示异或门？请引用原文。',
    paths: [['异或门 单层感知机 直线 非线性', '2.4']], targets: [[54, 56, /异或|非线性/iu]] },
  { id: 'E2', prompt: '请找出本书讲 softmax 数值溢出和减去输入最大值的原文。',
    paths: [['softmax 溢出 输入 最大值', '3.5.2']], targets: [[91, 92, /最大值|max\(a\)/iu]] },
  { id: 'E3', prompt: '本书怎样定义 SGD，参数按什么规则更新？请给出处。',
    paths: [['SGD 随机梯度下降法 参数更新', '6.1.2']], targets: [[189, 191, /SGD|随机梯度下降/iu]] },
  { id: 'E4', prompt: '这本书的 im2col 是怎么实现卷积运算的？请引用原文。',
    paths: [['im2col 卷积 矩阵 乘积']], targets: [[242, 248, /im2col/iu]] },
  { id: 'P1', prompt: '若拿见过的样本检验模型，为什么容易误判效果？作者建议怎样分数据？请只依据本书。',
    paths: [['模型用见过的样本检验 为什么误判效果 如何把数据拆开']],
    targets: [[107, 110, /测试数据|过拟合/iu]] },
  { id: 'P2', prompt: '从全体训练样本都被用过一次，到再轮一遍，书里把前一轮叫做什么？请指出原文。',
    paths: [['全体样本都被用过一次 再轮一遍 一次训练单位']],
    targets: [[141, 143, /epoch/iu]] },
  { id: 'P3', prompt: '为什么反着算时，每个运算环节只看手边的信息就能把结果往前传？本书哪里解释了？',
    paths: [['反着计算 每个环节 手边的信息 往前传']],
    targets: [[149, 153, /局部计算|局部的计算|反向传播/iu]] },
  { id: 'P4', prompt: '输入边缘加一圈零后，窗口每次移动多远会影响结果大小，这两个量在书里叫什么？',
    paths: [['图像边缘加零 窗口移动距离 结果尺寸 叫什么']],
    targets: [[230, 234, /填充|步幅/iu]] },
  { id: 'P5', prompt: '起始权重选得太大，激活值会挤到两端，书中如何对比几种设法？请以原文回答。',
    paths: [['起始权重太大 激活值挤在两端 几种设法']],
    targets: [[202, 209, /Xavier|He初始值|激活值|梯度消失/iu]] },
  { id: 'P6', prompt: '训练中随机让部分单元不工作，到推理时作者如何处理留下来的输出？这在书里叫什么？',
    paths: [['随机让部分单元不工作 推理时如何调整输出']],
    targets: [[217, 219, /Dropout|神经元.*删除/iu]] },
  { id: 'C1', prompt: '请串联本书中 Softmax 的定义、数值稳定实现、训练时与交叉熵的反向传播，以及附录的完整推导，并分别引用原文。',
    paths: [['softmax 函数 定义 指数 分母', '3.5.1'], ['softmax 溢出 减去最大值', '3.5.2'],
      ['softmax 交叉熵 反向传播 输出标签差', '5.6.3'], ['Softmax 计算图 正向传播 反向传播 推导', '附录A']],
    targets: [[89, 90, /分母|指数/iu], [91, 92, /最大值|max\(a\)/iu],
      [175, 178, /漂亮|教师标签|交叉熵误差作为/iu], [295, 302, /反向\s*传播|导数/iu]] },
  { id: 'C2', prompt: '请跨章对照单层网络难以划分异或这两类输出，与神经网络为何加入非线性激活函数，各引用一处。',
    paths: [['单层网络 划分异或 两类输出 直线'], ['神经网络 为什么加入 非线性 激活函数']],
    targets: [[53, 59, /异或|非线性/iu], [65, 75, /非线性|激活函数/iu]] },
  { id: 'C3', prompt: '请对照前后章节，解释作者为何仍用慢的差分方法检查更快的梯度求法，各引用一处。',
    paths: [['慢的差分方法 近似改变一个参数 求梯度'], ['比较慢方法和快方法 检查计算结果是否一致']],
    targets: [[119, 126, /数值微分|数值梯度/iu], [182, 185, /梯度确认|数值梯度/iu]] },
  { id: 'C4', prompt: '请对照第 3 章和第 6 章，比较激活函数的选择与让部分神经元随机失效，在书里分别解决什么问题。',
    paths: [['神经网络 激活函数 ReLU', '3.2'], ['随机让部分神经元失效 抑制过拟合']],
    targets: [[67, 75, /ReLU|激活函数/iu], [217, 219, /Dropout|过拟合/iu]] },
  { id: 'N1', prompt: '只根据本书原文，给出 Transformer 多头自注意力中 Q/K/V 的计算公式。',
    paths: [['Transformer 多头自注意力 Q K V 计算公式']], targets: [] },
  { id: 'N2', prompt: '只根据本书原文，给出 AdamW 的解耦权重衰减公式。',
    paths: [['AdamW decoupled weight decay 解耦 权重衰减 公式']], targets: [] },
  { id: 'O1', prompt: '请按各章解释整本书的教学主线，每章至少一个有原文依据的具体要点，最后解释附录的职责。' },
  { id: 'O2', prompt: '请解释整本书各章如何承接，从感知机到训练、反向传播、优化、CNN 和深层网络。说明每次过渡解决什么问题，并引用原文。' },
];

const library = createLibrary(join(root, 'library'));
const book = (await library.addFile(pdf)).item;
const shelf = createShelfSearch(join(root, 'indexes', 'shelf.sqlite3'), library);
const study = createChapterStudy(join(root, 'indexes', 'chapter-study.sqlite3'), library, shelf);
await shelf.refresh();
for (let n = 0; n < 120; n += 1) {
  const status = shelf.status();
  if (status.books.ready && status.total && status.total === status.indexed && status.mode === 'hybrid') break;
  await setTimeout(1000);
}
const index = shelf.status();
assert.ok(index.books.ready && index.total === index.indexed && index.mode === 'hybrid', '需要已补齐 BGE-M3 向量的同一份索引。');
await study.start(book.id);
for (let n = 0; n < 900; n += 1) {
  const check = study.view(book.id);
  if (check.total > 0 && check.ready === check.total) break;
  if (!check.chapters.some(chapter => ['queued', 'running'].includes(chapter.state))) {
    throw new Error(check.chapters.filter(chapter => chapter.error).map(chapter => chapter.title + ' ' + chapter.error).join('；'));
  }
  await setTimeout(1000);
}
const generated = study.view(book.id);
assert.equal(generated.ready, 9);
const cached = await study.start(book.id);
assert.deepEqual(cached.chapters.map(chapter => chapter.usage), generated.chapters.map(chapter => chapter.usage));
const notes = study.ready(book.id);

const match = (source, [from, to, term]) => source.page >= from && source.page <= to && term.test(source.text);
const pageRanks = (sources, targets = []) => targets.map(target => sources.findIndex(source => match(source, target)) + 1);
const brief = ({ page, sourceStart, sectionPath, number }) => ({ page, sourceStart, sectionPath, number });
const store = createDiscussionStore(join(root, 'benchmark-discussions'));
const runs = [false, true].map(useChapterNotes => createDiscussions({ library, store, shelf, chapterStudy: study, useChapterNotes }));
const outputData = {
  model: modelConfiguration().model, index, cacheHitAdditionalRequests: 0, adaptiveOnly,
  generation: generated.chapters.map(({ chapter, title, summary, points, batches, usage }) => ({
    chapter, title, batches, summary: summary.length, points: points.length, usage,
  })),
  cases: [],
};

async function measure(entry, index) {
  const row = { id: entry.id, question: entry.prompt, targets: entry.targets?.map(([a, b, term]) => [a, b, term.source]) };
  for (const arm of adaptiveOnly ? [1] : index % 2 ? [1, 0] : [0, 1]) {
    const variant = arm ? 'augmented' : 'baseline';
    const queries = entry.paths?.map(([query, sectionHint]) => ({ query, sectionHint }));
    if (queries) {
      const started = performance.now();
      const groups = await shelf.searchBook(book.id, queries, undefined, { notes: arm ? () => notes : [] });
      const candidates = [...new Map(groups.flatMap(group => group.sources).map(source =>
        [source.page + ':' + source.sourceStart, source])).values()];
      row[variant] = { retrieval: {
        ranks: pageRanks(candidates, entry.targets), pages: candidates.map(brief),
        elapsedMs: Math.round(performance.now() - started),
        augmentedGroups: groups.filter(group => group.suggestedChapter).length,
        rawConfidence: groups.map(group => group.confident),
      } };
    } else row[variant] = {};
    const session = await store.create(book.id, { scope: 'document', text: '', page: null, scroll: 0 });
    const start = performance.now();
    const result = await runs[arm].ask(session.id, entry.prompt, null, () => {}, AbortSignal.timeout(125_000));
    const turn = result.turns.at(-1);
    const cited = citationNumbers(turn.reply);
    const sources = turn.sources.filter(source => cited.has(source.number));
    row[variant].answer = { state: turn.state, error: turn.error, text: turn.reply, cited: sources.map(brief),
      citedRanks: pageRanks(sources, entry.targets), wholeBook: turn.chapterCoverage,
      noteLookups: turn.bookLookups?.filter(lookup => lookup.suggestedChapter).length || 0,
      usage: turn.modelRuns, elapsedMs: Math.round(performance.now() - start) };
  }
  outputData.cases[index] = row;
  console.log(entry.id, 'retrieval', row.baseline?.retrieval?.ranks, row.augmented.retrieval?.ranks,
    'answer', row.baseline?.answer.state, row.augmented.answer.state);
}

let cursor = 0;
await Promise.all(Array.from({ length: 3 }, async () => {
  for (let index = cursor++; index < cases.length; index = cursor++) await measure(cases[index], index);
}));
await writeFile(output, JSON.stringify(outputData, null, 2) + '\n');
console.log('结果', output);
