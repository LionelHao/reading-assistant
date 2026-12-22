import assert from 'node:assert/strict';
import test from 'node:test';
import { writingMessages } from '../src/main/ai/chains/writing.ts';
import { prompt } from '../src/main/ai/prompts/index.ts';
import { agentTools } from '../src/main/ai/tools/registry.ts';
import { writingSources } from '../src/main/domain/writing.ts';

test('099 AC-1 单人阅读和多人共同查阅用同一份资料说明，保留各自的回答约定', () => {
  const rules = prompt('agent.rules');
  const persona = '合成伙伴，保留原样的 {{rules}}';
  const answer = prompt('agent.answer', { persona, rules });
  const shared = prompt('agent.shared', { rules });
  assert.match(answer, /阅读伙伴.*书、文章或文档.*划出一段话/u);
  assert.ok(answer.includes(persona));
  assert.match(answer, /直接回答.*无需凑引用.*寻找反例或接续旧话/u);
  assert.match(answer, /来源 number.*逐字引语须核对原文.*不能移用历史编号/u);
  assert.match(shared, /多位阅读伙伴.*共用本次查阅结果和轮数.*firstRound.*仅输出 READY/u);
  assert.ok(!shared.includes(persona));
  for (const system of [answer, shared]) {
    assert.equal(system.split(rules).length, 2);
    assert.doesNotMatch(system, /writing_search|\bworks\b/u);
  }
  assert.match(rules, /currentDocument.*selection.*history.*发言人.*incomplete.*recall.*round.*新编号/u);
  assert.match(rules, /sources 里标为 true.*只用当前提供的工具/u);
  const described = Array.from(rules.matchAll(/^• (\w+) /gmu), (match) => match[1]);
  assert.deepEqual(described.sort(), [...agentTools.search.parameters.properties.source.enum].sort());
  assert.match(rules, /discussions.*这本书或其他书.*其他场次.*最多取三场.*更正.*伙伴的猜测/u);
  assert.match(rules, /work.*项目介绍.*知识笔记和参考资料/u);
  assert.match(rules, /daily.*日记/u);
  assert.match(rules, /viewpoints.*已归档的个人观点/u);
  assert.match(rules, /inbox.*随手记.*剪藏.*不代表读者认同/u);
});

test('099 AC-1 至 AC-4 主题明确可直搜，按需列目录、选文档、核对原文，保留查阅限制', () => {
  const rules = prompt('agent.rules');
  assert.match(rules, /主题明确.*直接用 search.*同义表达查 shelf/u);
  assert.match(rules, /先用 list.*shelf 列其他书目.*current.*章节.*work 列项目/u);
  assert.match(rules, /list.*source=vault.*目录.*文档数.*list.*source=vault.*目录 ref.*标题和简介/u);
  assert.match(rules, /文档 ref.*query.*read.*不能作为原文证据/u);
  assert.match(rules, /不能把部分列表当成全部.*不能凭标题推断正文/u);
  assert.match(rules, /只看划线.*邻段也不读.*只看本书.*别查知识库.*不翻旧讨论.*当次新增查阅/u);
  assert.match(rules, /最多查三轮.*依据足够就停.*本轮明确授权且设备允许时才能联网/u);
  assert.match(rules, /区分未查询、无匹配、服务不可用和只有旧版本/u);
});

test('099 AC-1 写作讨论保留本篇选文和独立的资料范围，查阅与入稿分开', () => {
  const partner = { name: '合成伙伴', soul: '先问作者想写什么。' };
  const input = {
    action: 'discuss',
    partner,
    question: '这句会不会太绝对？',
    selection: '我永远不会再买书了。',
    title: '',
    body: '',
    history: [],
    materials: [],
  };
  const [system, user] = writingMessages(input);
  assert.equal(system.role, 'system');
  assert.ok(system.content.startsWith(prompt('writing.common')));
  assert.ok(system.content.includes(JSON.stringify(partner)));
  assert.equal(JSON.parse(user.content).selection, input.selection);
  assert.ok(!system.content.includes(input.selection));
  assert.match(system.content, /写作伙伴.*念头.*整篇草稿.*划出.*不要直接替他改稿/u);
  assert.match(system.content, /本篇讨论.*writing_search.*只选工具中列出的 source/u);
  for (const source of writingSources) assert.ok(system.content.includes(' ' + source + '。'), source);
  assert.match(system.content, /不能直接调阅其他场次的阅读对话或联网取材.*写进稿件前需由作者另行选择/u);
  assert.doesNotMatch(system.content, /\b(?:list|read|recall|vault|discussions|webSearch)\b/u);
  for (const action of ['draft', 'suggest', 'rewrite']) {
    const [other] = writingMessages({
      ...input,
      action,
      selection: action === 'draft' ? '' : input.selection,
    });
    assert.doesNotMatch(other.content, /writing_search|\bvault\b/u);
  }
});
