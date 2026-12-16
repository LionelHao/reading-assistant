export const ratings = ['有帮助', '部分有用', '没帮上'];
const sharedReasons = ['有新角度', '点出了盲点', '误解了我', '引用有误', '没答到点上', '太啰嗦'];
export const singleReasons = ['讲清了原文', ...sharedReasons];
export const writingReasons = ['贴合写作意图', '保留了我的语气', ...sharedReasons];
export const overallReasons = [
  '问题更清楚了',
  '有新思路',
  '前后有承接',
  '回应了反驳',
  '反复绕圈',
  '越聊越偏',
  '前后矛盾',
];

interface Turn {
  id: string;
  state: string;
  reply?: string;
  speeches?: { id: string; state: string; text: string }[];
}

/** 同一轮的部分发言可能已经完成。旧客户端用的合并文本不能再算一条。 */
export function replyRounds(turns: Turn[]) {
  const rounds = new Map<string, number>();
  const seen = new Set<string>();
  function unique(id: string) {
    if (seen.has(id)) throw new Error('无法区分重复的讨论记录。');
    seen.add(id);
  }
  turns.forEach((turn, index) => {
    unique(turn.id);
    if (turn.speeches?.length) {
      for (const speech of turn.speeches) {
        const target = turn.id + '/' + speech.id;
        unique(target);
        if (
          (speech.state === 'complete' && speech.text.trim()) ||
          (turn.state === 'failed' && speech.state === 'failed')
        )
          rounds.set(target, index + 1);
      }
    } else if (turn.state === 'failed' || (turn.state === 'complete' && turn.reply?.trim())) {
      rounds.set(turn.id, index + 1);
    }
  });
  return rounds;
}

/** 整场评价只覆盖读者实际看到的发言。迟到的回复不能自动改变已评范围。 */
export function freezeScope(rounds: Map<string, number>, range: string[]) {
  const targets = [...rounds.keys()];
  const round = rounds.get(targets[targets.length - 1]);
  if (!round || range.length !== targets.length || range.some((id, i) => id !== targets[i]))
    throw new Error('讨论范围已变化，请重新打开讨论，核对回复后再标注。');
  return { range: targets, round };
}
