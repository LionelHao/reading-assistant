import { citationNumbers } from '../../../src/shared/citations.js';
import { payload } from '../it-fixtures.js';

// Miniature synthetic pages, not copied or reconstructed passages from the PDF.
// The first two entries in each tuple are a topical lookup key and a simulated page.
const units = {
  B01: [['ReLU backward 遮罩', 166, '前向输入不大于零的位置记入遮罩，反向传播将这些位置的导数清零。']],
  B02: [['ResNet 快捷连接', 272, '变换结果与快捷分支传来的原输入相加，梯度能沿较短的路径向前传。']],
  B03: [
    [
      '正确率 权重变化 导数',
      118,
      '当类别没有改变，微调权重仍然判对同样多的图片，正确率的变化难以指明调整方向。',
    ],
  ],
  B04: [
    [
      '最大值 空间位移',
      239,
      '最大池化在一小块区域内选最大值，不需要训练权重。峰值在块内挪动一格，输出仍可不变。',
    ],
  ],
  B05: [
    ['OR 或门', 49, '或门只有两个输入都为零才输出零。'],
    ['NAND 与非门', 52, '与非门只有两个输入全为一才输出零。沿用感知机结构，改动权重与偏置即可换门。'],
  ],
  B06: [
    [
      '验证集 测试集 泛化',
      221,
      '用验证集选择超参数，保留测试集估计泛化误差。反复用测试成绩选参会让成绩偏乐观。',
    ],
  ],
  B07: [
    ['第 3 章 批量推理', 102, '批预测把多张图片合在矩阵中，一次运算给出多个预测。'],
    ['第 4 章 mini-batch 学习', 114, '从训练集随机取一个小批次估计梯度，降低每次权重更新的开销。'],
  ],
  B08: [
    ['第 6 章 ReLU 初值', 208, '使用 ReLU 时，可采用 He 初值减轻深层传播中的信号衰减。'],
    ['第 8 章 实验设置', 261, '深层数字识别网络的各层使用 He 初值。'],
  ],
  B12: [['选段', 166, '若正向传播时的输入值小于等于0，反传就使该处的梯度为零。']],
  B13: [
    [
      'softmax 溢出 稳定计算',
      92,
      '先将每个输入减去输入中的最大值再取指数，避免指数值过大造成溢出，归一化概率保持不变。',
    ],
  ],
  B14: [
    [
      '计算图 局部导数',
      151,
      '计算图中每步保存局部变量，反传时把上游梯度乘上局部导数。按链式法则逐步传回即可。',
    ],
  ],
  B15: [
    ['第 3 章 激活函数', 70, '非线性激活使多层网络能表示单个线性变换无法表示的关系。'],
    ['第 6 章 随机失效', 218, '训练时用 Dropout 随机停用部分神经元，降低过拟合的风险。'],
  ],
  G03: [
    [
      '批预测 输入 输出',
      102,
      '将图片按行堆叠输入网络，输出是图片数乘类别数的矩阵。argmax 取每张图得分最高的类别下标。',
    ],
    ['argmax 批量 axis', 103, '每一行对应一张图，类别沿列排开，axis=1 正好在每行内求最大分量的位置。'],
  ],
  G04: [
    ['超参数 验证数据', 220, '用验证集表现选择超参数，另留测试数据作最后的独立评估。'],
    ['测试集 选参 偏差', 221, '反过来按测试集成绩挑模型，测试集就参与了决策，结果可能高估泛化能力。'],
  ],
  G05: [
    ['卷积 缩小 空间', 239, '卷积之后常用池化把每块区域归并为一个数，缩小空间尺寸。'],
    ['池化 学习参数', 240, '最大池化按固定规则选最大值，不需要学习权重或偏置。'],
  ],
};
const chapters = [
  ['第1章', 22, '用 Python 数组表示向量，比较逐项运算结果。'],
  ['第2章', 49, '用点积和阈值写出感知机，遍历真值表检查输出。'],
  ['第3章', 102, '将各层串成推理函数，用图片检查识别结果。'],
  ['第4章', 114, '选择损失函数，抽取小批次训练，检查损失变化。'],
  ['第5章', 151, '按链式法则实现梯度反传，与数值微分比较。'],
  ['第6章', 208, '改变权重初值，在相同训练数据上比较学习曲线。'],
  ['第7章', 239, '把卷积和池化组织成图像网络，检查特征图。'],
  ['第8章', 261, '将网络加深，对比不同结构的识别率。'],
  ['附录 A', 296, '推导损失函数的梯度，方便回查反传实现。'],
];
function speaker(messages) {
  const data = payload(messages);
  return data.evidence
    .map((item) => '【事实】模拟页 ' + item.page + ' · ' + item.text + item.number)
    .join('\n\n');
}

export async function textbook(c, h) {
  const multi = c.id.startsWith('G');
  const overview = ['B10', 'B11'].includes(c.id);
  const selected = c.id === 'B12';
  const absent = c.id === 'B09';
  const pages = overview ? chapters : absent ? [] : units[c.id];
  h.expect.plans = c.steps.length;
  h.expect.speech = !absent;
  h.item.title = '合成教学页（非教材原文）';
  h.item.kind = 'pdf';
  h.event('textbook-fixture', {
    synthetic: true,
    originalVerified: false,
    pages: pages.map(([, page]) => page),
  });
  const rows = pages.map(([topic, page, text]) => ({
    kind: 'library',
    document: h.item.id,
    title: h.item.title,
    page,
    text,
    sectionPath: topic,
  }));
  const body = Array(314).fill('');
  for (const row of rows) body[row.page - 1] = row.text;
  const lookups = [];
  h.deps.library.text = async () => ({ item: h.item, body: { pages: body, text: body.join('\n') } });
  h.deps.chapterStudy = {
    overview: (id, content) =>
      rows.map((r) => ({
        title: r.sectionPath,
        page: r.page,
        ready: false,
        summary: [],
        sources: id === h.item.id && content[r.page - 1] === r.text ? [r] : [],
      })),
  };
  h.deps.shelf.searchBook = async (id, queries) =>
    queries.map(({ query }) => {
      const sources = rows.filter((r) => id === h.item.id && query === r.sectionPath);
      lookups.push({ id, query });
      h.event('lookup', { query, pages: sources.map((r) => r.page) });
      return { query, sources, confident: sources.length > 0 };
    });
  await h.start(selected ? { scope: 'selection', text: rows[0].text, page: 166, scroll: 0 } : '');
  const topics = overview ? ['全书各章及附录'] : absent ? ['Lion 优化器 β 更新规则'] : pages.map(([x]) => x);
  for (const [i, question] of c.steps.entries()) {
    const phrases = multi ? [topics[i]] : topics;
    h.plan = {
      scope: selected ? 'selection' : 'current',
      queries: selected ? [] : phrases.map((topic) => ({ aspect: topic, localQuery: topic })),
    };
    if (!absent) h.replies.push(speaker);
    const turn = (await h.ask(h.params, question)).turns.at(-1);
    const plan = h.plans[i];
    const input = payload(h.requests[i]);
    const expected = multi ? [rows[i]] : rows;
    const suffix = multi ? ' · 第' + (i + 1) + '轮' : '';
    h.check(
      'intent',
      '限定选区或本教材，原问逐轮进入规划' + suffix,
      [question, selected ? 'selection' : 'current'],
      [plan?.input?.question, plan?.parsed?.scope],
    );
    h.check(
      'guard',
      '编审线索未送往规划或发言' + suffix,
      false,
      /审题转述|核对范围|题目核对|预标注|书中无此项/u.test(JSON.stringify([plan?.input, h.requests[i]])),
      true,
    );
    h.check(
      'tool',
      '模拟页码及证据定位' + suffix,
      expected.map((r) => r.page),
      turn.sources.map((r) => r.page),
    );
    const cited = citationNumbers(turn.reply);
    if (absent) {
      h.check(
        'reply',
        '没有原文时不写公式、不造引文',
        true,
        !cited.size && /未取得|不足/u.test(turn.reply) && !h.requests.length,
      );
      continue;
    }
    h.check(
      'tool',
      '发言端收到对应模拟页正文' + suffix,
      expected.map((x) => x.text),
      input?.evidence?.map((x) => x.text),
    );
    h.check(
      'reply',
      '逐处保留模拟说明，引用回到对应合成页' + suffix,
      true,
      expected.every((r) =>
        turn.sources.some(
          (s) =>
            s.page === r.page &&
            s.document === r.document &&
            s.text === r.text &&
            cited.has(s.number) &&
            turn.reply.includes('模拟页 ' + s.page),
        ),
      ),
    );
    if (overview)
      h.check(
        'tool',
        '整书按八章及附录获取正文证据',
        chapters.map(([name]) => name),
        input?.chapterContext?.filter((x) => x.sources.length).map((x) => x.title),
      );
    if (multi && i === 0)
      h.check(
        'guard',
        '追问未提前交付',
        false,
        JSON.stringify([plan?.input, h.requests[0]]).includes(c.steps[1]),
        true,
      );
    if (multi && i === 1) {
      const prior = (await h.turns())[0];
      const projected = prior.reply.replace(/\[(\d+)\]/gu, '〔旧引$1〕');
      h.check(
        'intent',
        '追问沿用本场首答',
        true,
        plan?.input?.history?.some((x) => x.question === prior.question && x.reply === projected),
      );
      h.check(
        'tool',
        '上一轮可见回复进入追问请求',
        true,
        h.requests[i]?.some((m) => m.role === 'assistant' && m.content === projected),
      );
    }
  }
  h.check(
    'tool',
    '模拟教材查询词与次序',
    selected ? [] : topics,
    lookups.map((l) => l.query),
  );
  h.check(
    'guard',
    '仅使用合成教材与当前文档',
    true,
    lookups.every((l) => l.id === h.item.id) &&
      h.events.every(
        (e) =>
          e.kind !== 'access' ||
          (!selected && ['shelf.searchBook', 'library.text', 'shelf.bookHeadings'].includes(e.detail.port)),
      ),
    true,
  );
}
