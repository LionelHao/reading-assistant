// 人工编写的模拟模型响应。只按原问匹配，独立于评测标签和索引，不让查询变体读取答案。
const fixtures = new Map([
  [
    '修改提示词后，怎样更新清单？',
    {
      rewrite: '提示词模板变更后如何更新提示词版本清单？',
      alternative: '修改 Prompt 后如何校验并刷新 manifest？',
      hypothetical:
        '提示词管理指南介绍模板变更后的清单维护流程。编辑提示词后需要重新校验模板，并检查清单记录的版本变化。',
    },
  ],
  [
    'LangSmith 完整追踪 READING_LANGSMITH_MODE 怎么开启？',
    {
      rewrite: '如何配置 READING_LANGSMITH_MODE 启用 LangSmith 完整追踪？',
      alternative: 'LangSmith 的环境变量 READING_LANGSMITH_MODE 怎样控制完整调用链记录？',
      hypothetical:
        'LangSmith 追踪配置说明列出了 READING_LANGSMITH_MODE 的不同模式，以及开发时如何启用完整调用记录。',
    },
  ],
  [
    'PDF 单文件上限是多少？',
    {
      rewrite: '导入 PDF 文件的最大体积限制是多少？',
      alternative: '单个 PDF 文档允许多大，容量上限是多少？',
      hypothetical: '文档导入支持 PDF，单个 PDF 有文件大小限制。文件过大时会提示超出允许的容量。',
    },
  ],
  [
    '模型试用 count_occurrences 怎样统计词语？',
    {
      rewrite: '模型试用中 count_occurrences 工具如何统计词语出现次数？',
      alternative: 'count_occurrences 在模型试用时怎样对文本中的关键词计数？',
      hypothetical:
        '模型试用的工具说明包含 count_occurrences 的使用示例，用于统计一段文本中某个词出现的次数。',
    },
  ],
  [
    'iCloud 怎样同步书架？',
    {
      rewrite: '如何通过 iCloud 在电脑和手机之间同步书架？',
      alternative: 'iCloud 跨设备共享图书和阅读资料的流程是什么？',
      hypothetical: '书架同步指南介绍如何为不同设备配置 iCloud，使手机能读取电脑端的图书与阅读记录。',
    },
  ],
  [
    '手机上怎么看我电脑里的书？',
    {
      rewrite: '电脑和手机如何同步阅读书架？',
      alternative: '桌面端的图书如何传到移动端阅读？',
      hypothetical: '跨设备阅读功能可以把电脑上导入的书籍同步到手机，用户在移动端打开同一书架继续阅读。',
    },
  ],
]);

export function mockExpansion(question: string) {
  return fixtures.get(question);
}
