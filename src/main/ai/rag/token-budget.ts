import { Tiktoken } from 'js-tiktoken/lite';
import ranks from 'js-tiktoken/ranks/cl100k_base';
import { z } from 'zod';

let encoder: Tiktoken | undefined;
export function countTokens(value: unknown) {
  encoder ??= new Tiktoken(ranks);
  // 按普通文本处理资料中的特殊标记。这里计量模拟消息，不代表供应商账单。
  return encoder.encode(JSON.stringify(value), [], []).length;
}

export const limitsSchema = z.strictObject({
  maxRetries: z.int().min(0).max(2).default(2),
  tokenBudget: z.int().min(0).max(64000).default(12000),
});

const caps = { rewrite: 512, draft: 384, reflect: 96 };
type Stage = keyof typeof caps;

export function tokenLedger(limit: number) {
  z.int().min(0).max(64000).parse(limit);
  let used = 0;
  const entries: { stage: Stage; input: number; reserved: number; output: number }[] = [];
  return {
    // 单向串行调用，先保证能容纳最大输出，结算时只扣实际模拟输出。
    run<T>(stage: Stage, messages: unknown, simulate: () => T) {
      const input = countTokens(messages);
      const reserved = caps[stage];
      if (used + input + reserved > limit) return { ok: false as const, reason: 'token_budget' as const };
      const value = simulate();
      const output = countTokens(value);
      if (output > reserved) throw new Error('模拟输出超出阶段上限，已停止。');
      entries.push({ stage, input, reserved, output });
      used += input + output;
      return { ok: true as const, value };
    },
    report: () => ({ limit, used, remaining: limit - used, entries }),
  };
}
