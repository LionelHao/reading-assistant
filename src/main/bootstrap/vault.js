import { randomUUID } from 'node:crypto';
import { createVaultWorkspace } from '../application/vault-workspace.ts';
import { vaultDrafts } from '../infrastructure/vault-drafts.ts';
import { createVaultSource } from '../infrastructure/vault-source.ts';
import { createVaultPublisher } from '../infrastructure/vault-publisher.ts';
import { githubApi } from '../github-publisher.js';
import { assertNoCredentials } from '../archive-format.js';

function checkText(text) {
  try {
    assertNoCredentials(text);
    if (
      /(?:\bBearer[ \t]+[a-zA-Z0-9_+./=-]{16,}|https?:\/\/[^\s/:]+:[^\s/]+@|(?:password|api[_-]?key|access[_-]?token|client[_-]?secret|secret[_-]?key|authorization|密码|私钥|密钥)["']?\s*[:=：]\s*["']?[\w.+/=-]{12,})/iu.test(
        text,
      )
    )
      throw new Error();
  } catch {
    throw new Error('这段文字可能含有密钥或凭据，请先移除。');
  }
}

export function createVault({ home, projects, sync, discussionStore }) {
  return createVaultWorkspace({
    read: createVaultSource({
      api: githubApi,
      withdrawnPaths: sync.withdrawnPaths,
      checkText,
      removed: async (id) => sync.isDiscussionDeleted(id) || (await discussionStore.wasRemoved(id)),
    }),
    drafts: vaultDrafts(home),
    checkText,
    publish: createVaultPublisher(githubApi).publish,
    refresh() {
      void projects.refresh(true);
    },
    token: randomUUID,
    now: () => new Date(),
  });
}
