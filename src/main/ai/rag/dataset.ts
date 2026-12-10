// 第十一课和第十二课使用同一套题。参考答案只交给评审，不参与检索或生成。
export const ragDataset = [
  {
    id: 'prompts',
    question: '修改提示词后，怎样更新清单？',
    source: 'prompts/README.md',
    phrase: 'node scripts/check-prompts.js --update',
    reference: '在仓库根目录执行 node scripts/check-prompts.js --update，核对受影响模板的版本与 SHA-256。',
  },
  {
    id: 'tracing',
    question: 'LangSmith 完整追踪 READING_LANGSMITH_MODE 怎么开启？',
    source: 'src/main/ai/observability/README.md',
    phrase: 'READING_LANGSMITH_MODE=full',
    reference: '配置独立的 LangSmith 密钥和目标环境，设置 READING_LANGSMITH_MODE=full 后重启应用。',
  },
  {
    id: 'pdf',
    question: 'PDF 单文件上限是多少？',
    source: 'README.md',
    phrase: '512 MiB',
    reference: 'PDF 单文件上限为 512 MiB。',
  },
  {
    id: 'tool',
    question: '模型试用 count_occurrences 怎样统计词语？',
    source: 'docs/agent-tutorial/README.md',
    phrase: 'count_occurrences',
    reference: '用 text 传原文，用 term 传待查片段。按字面量统计不重叠的出现次数。',
  },
  {
    id: 'icloud',
    question: 'iCloud 怎样同步书架？',
    source: 'ios/README.md',
    phrase: 'Mac 书架自动发布',
    reference: 'Mac 自动发布资料和已结束的讨论。手机通过已授权的同步文件夹接收更新，上传已完成的问答。',
  },
] as const;

export type Example = (typeof ragDataset)[number];
