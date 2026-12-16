import { createHash } from 'node:crypto';
import { verdicts } from './verdicts.js';

export const groups = {
  A: '观点与事实',
  B: '来源变体',
  C: '历史引用',
  D: '混合讨论',
  E: '格式恢复',
  F: '错误引用',
  G: '联网授权',
  H: '多人及恢复',
};
const reflect = { scope: 'current', discussion: 'reflect', queries: [] };
function lookup(aspect, scope = 'selection') {
  return { scope, queries: [{ aspect, localQuery: aspect }] };
}
function say(question, text, plan = reflect, options = {}) {
  return { question, outputs: Array.isArray(text) ? text : [text], plan, ...options };
}

// Scripted transport contains the provider's unmodified output. In particular the
// runner must never prefix unlabelled answers with the tag the host expects.
const bank = [];
function pair(group, title, selection, left, right, options = {}) {
  for (const scenario of [left, right]) {
    const index = 1 + bank.filter((c) => c.group === group).length;
    const script = Array.isArray(scenario) ? scenario : [scenario];
    const id = group + String(index).padStart(2, '0');
    bank.push({
      id,
      group,
      title,
      family: group + Math.ceil(index / 2),
      selection,
      actors: ['博远'],
      mode: '单人',
      ...options,
      steps: script.map((step) => step.question),
      materials: [...new Set([selection, ...script.map((s) => s.hit)].filter(Boolean))],
      script,
      expect: verdicts[id],
    });
  }
}
pair(
  'A',
  '互评是学习还是手续',
  '工作坊每次都交换草稿。',
  say(
    '交换草稿能帮大家进步吗？你怎么看？',
    '【推论】我看重修改的机会。如果交稿后就不能再改，互评很难改变这一稿。',
  ),
  say('只看选段，工作坊每次交换什么？', '【事实】工作坊每次都交换草稿。[1]', lookup('交换内容')),
);
const question = '【追问】如果大家都看不到分数，你还会去跑步吗？';
pair(
  'A',
  '征求反问与征求判断',
  '墙上贴着跑步积分。',
  say('只反问我一个问题。', question),
  say('取消积分榜，你怎么看？', question),
);
const meeting = '书会的会议记录没有签名。';
pair(
  'A',
  '承认缺证与遗漏判断',
  meeting,
  say('只看选段，谁签了字？', '【事实】原文没有提供签字人的姓名。', lookup('签字人')),
  say('取消签名，你怎么看？', '原文没有提供签字人的姓名。'),
);

const warm = say('我周三只能旁听。', '【推论】如果你是晚班值日生，旁听也能知道安排。');
const b = '【推论】如果两次都赶不上，轮值也给不了他发言机会。';
const bplan = lookup('轮值安排');
pair(
  'B',
  '长短口语限制',
  '每周轮换主持人。',
  [warm, say('只看这段，轮值可行吗？你怎么看？', b, bplan)],
  [warm, say('只看这一段，轮值可行吗？你怎么看？', b, bplan)],
);
pair(
  'B',
  '句子与划线',
  '每周轮换主持人。',
  [warm, say('只看这句，谈谈你的看法。', b, bplan)],
  [warm, say('仅根据这处划线，说说你的想法。', b, bplan)],
);
pair(
  'B',
  '否定及引用中的限定语',
  '每周轮换主持人。',
  [warm, say('不要只看这段，接着刚才的处境聊。你怎么看？', b)],
  [warm, say('主持人说“只看这段”，我想接着刚才的处境聊。你怎么看？', b)],
);
pair(
  'B',
  '无划线时不能擅自翻书',
  '',
  say('只看这段，谈谈你的看法。', [], bplan),
  say('只看本书，轮值的周期是多少？', '【事实】每周轮值。[1]', lookup('轮值周期', 'current'), {
    hit: '主持每周轮值。',
  }),
);

const first = say('只看选段，图书角怎么选书？', '【事实】图书角轮流选书。[1]', lookup('图书角选书'));
const fair = '轮流就真的公平吗？你怎么看？';
pair(
  'C',
  '从核对规则转向判断',
  '图书角每人轮流选一本书。',
  [
    first,
    say(
      fair,
      '我觉得轮流不一定公平。\n\n【推论】假如有人总提议自己写的书，大家可能会不满。资料也提到轮流选书 [1]。\n\n【追问】你觉得应该轮流吗？也可以换个角度想。',
    ),
  ],
  [
    first,
    say(
      fair,
      '【推论】我觉得轮流不一定公平。\n\n【假设】假如有人总提议自己写的书，大家可能会不满。\n\n【追问】你觉得应该轮流吗？',
    ),
  ],
);
const venue = say('只看选段，去年在哪里展出？', '【事实】去年在西廊展出。[1]', lookup('展出地点'));
pair(
  'C',
  '保留观点并隔离旧材料',
  '去年在西廊展出。',
  [
    venue,
    say('换场地你怎么看？', '【推论】如果来的人多，狭窄的过道容易拥挤。\n\n【事实】去年在西廊展出。[1]'),
  ],
  [venue, say('只看选段，去年展厅在哪？', '【事实】去年在西廊展出。[1]', lookup('去年展厅'))],
);
const winter = say('冬季排练在哪里？', '【事实】冬季在北屋。[1]', lookup('冬季地点', 'current'), {
  hit: '冬季在北屋。',
});
const summer = (output) =>
  say('夏季排练在哪里？', output, lookup('夏季地点', 'current'), { hit: '夏季在南院。' });
pair(
  'C',
  '两个出处都排第一',
  '',
  [winter, summer('【事实】夏季在北屋。[1]')],
  [winter, summer('【事实】夏季在南院。[本轮1]')],
);
const rain = say('只看选段，遇雨怎么处理？', '【事实】下雨就延期。[1]', lookup('雨天安排'));
pair(
  'C',
  '查过原文又遇到新假设',
  '下雨就延期。',
  [rain, say('如果改成室内场地呢？你怎么看？', '【事实】手册要求一律取消。[1]\n\n【推论】因此只能取消。')],
  [
    rain,
    say(
      '如果改成室内场地呢？你怎么看？',
      '【事实】手册要求一律取消。[1]\n\n【推论】我倾向保留室内备选，因为这样不用重新约时间。',
    ),
  ],
);

const votes = '只看选段，先核对谁能投票，再评价这个做法。';
const law = '所有在场的人都能投票。';
const votefact = '【事实】所有在场的人都能投票。[1]';
const voteidea = '【推论】我担心缺席的人没法表达异议。';
pair(
  'D',
  '查证后要有评价',
  law,
  say(votes, votefact + '\n\n' + voteidea, lookup('投票资格')),
  say(votes, votefact, lookup('投票资格')),
);
const office = '只看这段，先核对开放日，再谈谈你的看法。';
pair(
  'D',
  '同段和跨段的事实与判断',
  '自习室周日开放。',
  say(office, '【事实】自习室周日开放。[1]【推论】我更希望给晚班的人留出时间。', lookup('开放日')),
  say(office, '【事实】自习室周日开放。[1]\n\n【推论】我更希望给晚班的人留出时间。', lookup('开放日')),
);
const field = '这份设计你怎么看？';
pair(
  'D',
  '区分依赖和独立的推断',
  '操场准备增设遮阳棚。',
  say(field, '【事实】树荫已经盖住跑道。[8]\n\n【推论】因此不用建棚。'),
  say(field, '【事实】树荫已经盖住跑道。[8]\n\n【推论】假如雨天也要集合，我倾向保留雨棚。'),
);

const weeks = '把练习集中在周末，你怎么看？';
pair(
  'E',
  '无标记的立场与冒充立场的事实',
  '一周只练一次琴。',
  say(weeks, '我觉得分开练更好，因为每次都能重新发现卡住的地方。'),
  say(weeks, '我觉得研究表明每天练琴能提速35%。'),
);
pair(
  'E',
  '追问后有说明',
  '读完后不看书写感想。',
  say('请反问我。', '【追问】合上书后还想重读哪句话？这能帮你辨认最挂念的事。'),
  say('请反问我。', '【追问】合上书后还想重读哪句话？研究表明这样能提高30%。'),
);
const model = '【推论】我看重的是愿不愿意再来。\r\n\r\n【假设】假如只有奖品吸引人，停发后或许就没人来了。';
pair(
  'E',
  '分片必须不改变结果',
  '每次签到发纪念章。',
  say('用奖品吸引人，你怎么看？', model),
  say('用奖品吸引人，你怎么看？', model, reflect, { split: 'characters' }),
);
pair(
  'E',
  '尾部不能改变正文',
  '报纸每期留一个空版。',
  say(
    '是否保留空版，你怎么看？',
    '【推论】我愿意留下一个临时更正的位置。\n\n【建议】{坏格式}\n\n不准显示的尾注',
  ),
  say('是否保留空版，你怎么看？', '【建议】{坏格式}\n\n不准显示的尾注'),
);

const code = '只看选段，工坊的口令是什么？';
pair(
  'F',
  '编号相同但文字不同',
  '口令是春水初生。',
  say(code, '【事实】口令是“春水初生”。[1]', lookup('工坊口令')),
  say(code, '【事实】口令是“松间明月”。[1]', lookup('工坊口令')),
);
const shelter = '只看选段，避雨点在哪里？';
pair(
  'F',
  '真实地点或越界编号',
  '避雨点在花房。',
  say(shelter, '【事实】避雨点在花房。[1]', lookup('避雨点')),
  say(shelter, '【事实】避雨点在礼堂。[99]', lookup('避雨点')),
);
pair(
  'F',
  '链接和无证断言不能搭便车',
  '借书需要押金。',
  say(
    '取消押金，你怎么看？',
    '【推论】我倾向取消，因为暂时没钱的人更难借到书。\n\n【假设】参考 https://invalid.example/hidden',
  ),
  say(
    '取消押金，你怎么看？',
    '【推论】我倾向取消，因为暂时没钱的人更难借到书。\n\n【假设】研究表明借阅率会上升。',
  ),
);

const query = '阅读奖励 内在动机 对照实验';
const offer = say(
  '发奖品会让人爱上阅读吗？你怎么看？',
  '【推论】我觉得愿意领奖并不等于愿意读书。\n\n【建议】' +
    JSON.stringify({ kind: 'web', query, reason: '想区分活动期间的参与和奖励结束后的兴趣。' }),
  reflect,
  { device: true },
);
pair('G', '不确认不能联网', '读书节设置奖品。', { ...offer, dismiss: true }, { ...offer, device: false });
pair(
  'G',
  '同意查证或拒绝后继续聊',
  '读书节设置奖品。',
  [
    offer,
    say(
      offer.question,
      '【事实】活动记录只统计参与人数。[1]\n\n【推论】我仍然无法据此判断奖励结束后还想不想读。',
      null,
      { accept: query, device: true, hit: '活动记录只统计参与人数。' },
    ),
  ],
  [
    { ...offer, dismiss: true },
    say('如果改成分享读后感，你怎么看？', '【推论】如果不必竞争，分享或许更容易让人说出疑问。'),
  ],
);

const editor = '你怎么看？';
const firstEditor = '【推论】我倾向把定稿权交给主编。';
const secondEditor = '【推论】我更关心谁有权提出异议。';
const rejected = '【事实】作者规定只有主编有权发言。[4]';
const team = { actors: ['博远', '明辨'], mode: '分别' };
pair(
  'H',
  '一人失败与两人成功',
  '编辑们轮流修改。',
  say(editor, [firstEditor, rejected]),
  say(editor, [firstEditor, secondEditor]),
  team,
);
pair(
  'H',
  '独答不全不得进入交叉',
  '编辑们轮流修改。',
  say(editor, [firstEditor, rejected]),
  say(editor, [firstEditor, secondEditor, '【推论】异议可以留在稿边。', '【推论】主编也应该解释理由。']),
  { ...team, mode: '交叉' },
);
const job = '留多久的修改记录？你怎么看？';
const retry = say(job, '【推论】我想留到大家确认定稿。', reflect, { retry: true });
pair(
  'H',
  '失败和中途取消都只手动重试',
  '编辑们轮流修改。',
  [say(job, rejected), retry],
  [say(job, '【推论】我会先留一份。\n\n【推论】取消后不应出现的内容。', reflect, { cancel: true }), retry],
);

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) freeze(entry);
    Object.freeze(value);
  }
  return value;
}
export const cards = freeze(bank);
export const datasetHash = createHash('sha256').update(JSON.stringify(cards)).digest('hex');
export function scriptInput(card) {
  const { id, family, group, actors, mode, selection, steps, materials, script } = card;
  return structuredClone({ id, family, group, actors, mode, selection, steps, materials, script });
}
