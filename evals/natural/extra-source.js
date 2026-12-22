import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { roster } from '../../src/main/ai/prompts/index.ts';

export class InvalidFixture extends Error {}
export function check(value, message) {
  if (!value) throw new InvalidFixture(message);
  return value;
}
export function speaker(card) {
  return check(
    roster.find((p) => p.name === card.actors[0]),
    '未找到指定的内置伙伴。',
  );
}

export function blobHash(bytes) {
  return createHash('sha1')
    .update('blob ' + Buffer.byteLength(bytes) + '\0')
    .update(bytes)
    .digest('hex');
}

// The frozen local index commit can lag the source revision. Only a byte-identical
// object at the same path can stand in for that snapshot. Never fetch a missing object.
export function readBlob({ manifest, vault }, path, oid) {
  const commit = manifest.indexRevision;
  check(
    [commit, oid].every((v) => /^[a-f0-9]{40}$/u.test(v)),
    '缺少冻结对象标识。',
  );
  let bytes;
  try {
    bytes = execFileSync(
      'git',
      [
        '-C',
        vault,
        '-c',
        'protocol.allow=never',
        '-c',
        'protocol.https.allow=never',
        '--no-replace-objects',
        'cat-file',
        'blob',
        commit + ':' + path,
      ],
      {
        timeout: 5000,
        maxBuffer: 4 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: {
          PATH: process.env.PATH,
          GIT_NO_LAZY_FETCH: '1',
          GIT_TERMINAL_PROMPT: '0',
          GIT_OPTIONAL_LOCKS: '0',
        },
      },
    );
  } catch (cause) {
    throw new InvalidFixture('本机缺少冻结资料，未尝试联网拉取。', { cause });
  }
  check(blobHash(bytes) === oid, '本机资料与题册冻结对象不符。');
  return bytes.toString('utf8');
}
