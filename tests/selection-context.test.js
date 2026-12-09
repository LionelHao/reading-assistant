import test from 'node:test';
import assert from 'node:assert/strict';
import rag from '../src/shared/reading-rag.cjs';
import { createPortableRag } from '../src/main/portable-rag.js';
import { promptAsset } from '../src/main/ai/prompts/index.ts';

const template = promptAsset('portable.answer');

const book = {
  id: 'book',
  title: '人物传记',
  kind: 'pdf',
  pages: ['第一处赫拉利。事实是，赫拉利曾在牛津求学。', '另一页也介绍赫拉利的著作。'],
};
const anchor = { page: 1, text: '赫 拉 利', sourcePrefix: '事实是，', sourceSuffix: '曾在牛津求学。' };
function prepare(question, selection = anchor, origin = book) {
  return rag.prepare(
    {
      question,
      anchor: selection,
      document: book.id,
      title: book.title,
      history: [{ question: '上一个问题', reply: '上次透露的信息' }],
    },
    [origin],
    [],
    template,
  );
}

test('指代问题保留原选区、可定位的同页上下文，并用带 OCR 空格的人名检索其他页', () => {
  const result = prepare('介绍下他');
  const evidence = JSON.parse(result.messages.at(-1).content).evidence;
  assert.deepEqual(
    evidence.map((s) => s.text),
    [anchor.text, ...book.pages],
  );
  assert.equal(result.sources[1].start, 0);
  for (const source of result.sources.slice(1)) {
    assert.equal(book.pages[source.page - 1].slice(source.start, source.end), source.text);
  }
  assert.deepEqual(
    result.sources.map((s) => s.number),
    [1, 2, 3],
  );
});

test('只看选区时，请求中没有相邻段落、检索命中或上一轮回答', () => {
  for (const question of [
    '只看选区，介绍下他',
    '仅根据选中的文字介绍他',
    '只解释这段选中的原文',
    '只解释这段所选原文',
    'Only use the selected text',
  ]) {
    const result = prepare(question);
    assert.equal(result.scope, 'selection', question);
    assert.deepEqual(
      result.messages.map((m) => m.role),
      ['system', 'user'],
    );
    assert.deepEqual(
      JSON.parse(result.messages[1].content).evidence.map((s) => s.text),
      [anchor.text],
    );
    assert.doesNotMatch(result.messages[1].content, /牛津|上次透露/);
  }
});

test('限定来源隔离上一轮问题和回答，普通追问保留同一份历史', () => {
  for (const [question, expected] of [
    ['仅查书架中的赫拉利', 'shelf'],
    ['只在书架里查其他书中的赫拉利', 'other'],
    ['仅在项目知识库中查找赫拉利', 'projects'],
    ['只根据当前文章解释他是谁', 'current'],
    ['只解释这段选中的原文', 'selection'],
  ]) {
    const result = prepare(question);
    assert.equal(result.scope, expected, question);
    assert.deepEqual(
      result.messages.map((message) => message.role),
      ['system', 'user'],
    );
    assert.doesNotMatch(JSON.stringify(result.messages), /上一个问题|上次透露的信息/);
  }
  for (const question of ['那他还有哪些著作？', '书架里还有关于他的书吗？', '项目知识库有没有提到他？']) {
    const result = prepare(question);
    assert.deepEqual(
      result.messages.slice(1, -1),
      [
        { role: 'user', content: '上一个问题' },
        { role: 'assistant', content: '上次透露的信息' },
      ],
      question,
    );
  }
});

test('长页内出现同名时使用选区实测前后文，跨页时不把后页文字误归到首页', () => {
  const long = { ...book, pages: ['赫拉利甲。'.repeat(250) + '事实是，赫拉利曾在牛津求学。'] };
  assert.equal(prepare('他是谁', anchor, long).sources[1].text, '事实是，赫 拉 利曾在牛津求学。');
  const ambiguous = { ...anchor, sourcePrefix: '', sourceSuffix: '', text: '赫拉利' };
  assert.ok(prepare('怎么理解', ambiguous, long).sources.length === 1);
  const multi = rag.prepare(
    { question: '怎么理解', anchor, document: book.id, title: book.title, endPage: 2 },
    [long],
    [],
    template,
  );
  assert.ok(
    !multi.sources.some((s) => s.text.includes(anchor.sourcePrefix + anchor.text + anchor.sourceSuffix)),
  );
});

test('明确范围先于问题中提及的其他资料类型，普通跨库问题仍按意图检索', () => {
  const cases = [
    ['仅依据当前文章，判断是否需要知识库支持', 'current'],
    ['只根据当前文章核实，不引用其他书的说法', 'current'],
    ['只看选区，对照书架和项目笔记解释一下', 'selection'],
    ['只在当前选区里查找其他书籍', 'selection'],
    ['仅对选中内容进行分析，能用项目笔记吗', 'selection'],
    ['只根据所选段落说明项目笔记', 'selection'],
    ['请仅根据此选段判断', 'selection'],
    ['只看书架和知识库中的资料', 'all'],
    ['只查书架，知识库和书架有何区别？', 'shelf'],
    ['不要查书架，解释这句话', 'current'],
    ['不用检索知识库，解释本页原文', 'current'],
    ['仅在项目知识库查找书架记录', 'projects'],
    ['只用书架，判断知识库里提到的事情', 'shelf'],
    ['仅在书架里找，其他书里有没有提到项目笔记', 'other'],
    ['不要查知识库，在书架搜相似案例', 'shelf'],
    ['不要查书架，只参考项目笔记', 'projects'],
    ['仅参考本篇原文，不要检索其他文章', 'current'],
    ['只用这本书的证据，项目知识库能否证实？', 'current'],
    ['Only use the current article to evaluate the project notes.', 'current'],
    ['在书架和项目知识库里核实内容', 'all'],
  ];
  for (const [question, expected] of cases) assert.equal(rag.scope(question), expected, question);
  assert.equal(rag.explicitScope('检查这个说法是否属实'), null);
  assert.equal(rag.explicitScope('只在书架搜其他书里的说法'), 'shelf');
});

test('限制范围在读取数据前生效，禁用的数据源不会被调用', async () => {
  const reads = [];
  const library = {
    async list() {
      reads.push('list');
      return { items: [book, { ...book, id: 'other' }] };
    },
    bodyPath(id) {
      reads.push(id);
      return new URL(import.meta.url);
    },
    async text() {
      return { body: book };
    },
  };
  const projects = {
    async snapshotVersion() {
      reads.push('projects');
      return 'v1';
    },
    async exportSnapshot() {
      return { rows: [{ kind: 'project', title: '人物传记', text: '项目中研究赫拉利。' }] };
    },
  };
  const portable = createPortableRag(library, projects);
  for (const [question, expected] of [
    ['只看选区，项目笔记与书架里有赫拉利吗？', []],
    ['仅依据当前文章，判断是否需要知识库支持', ['list', 'book']],
    ['只在知识库里找书架提到的赫拉利', ['projects']],
    ['仅查书架，判断知识库提到的赫拉利是谁', ['list', 'book', 'other']],
    ['只在书架里查其他书中提到的赫拉利', ['list', 'other']],
  ]) {
    reads.length = 0;
    const result = await portable.prepare({ question, anchor, document: book.id, title: book.title });
    assert.deepEqual(reads, expected, question);
    assert.deepEqual(result.prompt, { id: template.id, version: template.version, sha256: template.sha256 });
    assert.equal(result.messages[0].content, template.text);
  }
  reads.length = 0;
  await assert.rejects(portable.prepare({ question: '搜索所有书籍' }, AbortSignal.abort()), {
    name: 'AbortError',
  });
  assert.deepEqual(reads, []);
});
