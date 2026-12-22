import type { Highlights } from './highlight-input.ts';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { requireCurrent, requireEditable } from '../domain/writing.ts';
import { replyRounds } from '../domain/discussion-quality.ts';
import {
  validated,
  id,
  name,
  idea,
  sources,
  createInput,
  editInput,
  changeInput,
  askInput,
  type Work,
} from './writing-input.ts';
import type { WritingPorts } from './writing-ports.ts';
import { newWork, editWork, applyTurn, restoreWork, setPhase } from './writing-edits.ts';
import { generateTurn, confirmMaterials, type Update } from './writing-generation.ts';

export function createWritingService(ports: WritingPorts) {
  const { store, publication } = ports;
  const active = new Map<string, AbortController>();
  let publishing: string | undefined;
  let ticket: { token: string; workId: string } | undefined;
  let closed = false;
  let permissions = 0;
  function available(workId: string) {
    if (closed || active.has(workId) || publishing === workId) throw Error('作品正在处理，请稍后再试。');
  }
  function open(workId: string, version: number) {
    available(workId);
    const work = store.read(workId);
    requireCurrent(work, version);
    return work;
  }
  function save(work: Work, expected: number | null) {
    work.updatedAt = new Date().toISOString();
    store.save(work, expected);
    return work;
  }
  function create(value: unknown) {
    const { title, projectId, idea } = validated(createInput, value);
    if (projectId && !store.list().projects.some((p) => p.id === projectId))
      throw Error('请重新选择系列项目。');
    return save(newWork(title ?? '', projectId ?? null, idea ?? ''), null);
  }
  function edit(value: unknown) {
    const { id, version, title, body, checkpoint } = validated(editInput, value);
    const work = open(id, version);
    editWork(work, title, body, checkpoint);
    return save(work, version);
  }
  async function change(value: unknown) {
    const { id, version, op, key = '' } = validated(changeInput, value);
    const work = open(id, version);
    const epoch = permissions;
    const controller = new AbortController();
    active.set(id, controller);
    try {
      switch (op) {
        case 'revise':
        case 'finalize':
          setPhase(work, op);
          break;
        case 'branch':
        case 'restore':
        case 'undo': {
          const next = restoreWork(work, key, op);
          if (next !== work) return save(next, null);
          break;
        }
        case 'apply':
        case 'reject': {
          const turn = work.turns.find((t) => t.id === key);
          if (
            !turn ||
            turn.action !== 'suggest' ||
            turn.applied ||
            turn.rejected ||
            turn.state !== 'complete'
          )
            throw Error('找不到可用的修改建议。');
          if (op === 'reject') {
            turn.rejected = true;
            break;
          }
          const materials = work.materials.filter((m) => m.approved && turn.dependencies.includes(m.id));
          if (materials.length !== turn.dependencies.length) throw Error('建议所用材料已撤权，请重新讨论。');
          await confirmMaterials(ports, materials);
          applyTurn(work, turn);
          break;
        }
        case 'protect':
        case 'unprotect': {
          requireEditable(work);
          if (!key.trim() || !work.body.includes(key)) throw Error('请重新划选要保护的文字。');
          work.protectedText = work.protectedText.filter((t) => t !== key);
          if (op === 'protect') work.protectedText.push(key);
          break;
        }
        case 'approve':
        case 'revoke': {
          const item = work.materials.find((m) => m.id === key);
          if (!item) throw Error('找不到所选的材料。');
          if (op === 'approve') await confirmMaterials(ports, [item]);
          else item.id = randomUUID(); // Revoking also invalidates replies derived from this grant.
          item.approved = op === 'approve';
          break;
        }
      }
      if (closed || permissions !== epoch) throw Error('权限已更新，请重新打开作品。');
      return save(work, version);
    } finally {
      active.delete(id);
    }
  }
  async function ask(value: unknown, update: Update, signal?: AbortSignal, personal?: Highlights) {
    const request = validated(askInput, value);
    available(request.id);
    const controller = new AbortController();
    const signals = [controller.signal, AbortSignal.timeout(240000)];
    if (signal) signals.push(signal);
    active.set(request.id, controller);
    try {
      return await generateTurn(ports, request, AbortSignal.any(signals), update, () => closed, personal);
    } finally {
      active.delete(request.id);
    }
  }
  function preview(value: unknown, version: unknown) {
    const workId = validated(id, value);
    available(workId);
    const result = publication.preview(workId, validated(z.int().positive(), version));
    ticket = { token: result.token, workId };
    return result;
  }
  async function publish(value: unknown) {
    const token = validated(id, value);
    if (ticket?.token !== token) throw Error('请重新核对发布内容。');
    const { workId } = ticket;
    available(workId);
    publishing = workId;
    ticket = undefined;
    try {
      await publication.publish(token);
      return store.read(workId);
    } finally {
      publishing = undefined;
    }
  }
  return {
    list: store.list,
    create,
    edit,
    change,
    ask,
    preview,
    publish,
    get(value: unknown) {
      return store.read(validated(id, value));
    },
    qualityRounds(value: unknown) {
      return replyRounds(store.readTurns(validated(id, value)));
    },
    project(value: unknown) {
      store.add('project', validated(name, value));
      return store.list();
    },
    idea(value: unknown) {
      store.add('idea', validated(idea, value));
      return store.list();
    },
    sources(value: unknown) {
      const next = validated(sources, value);
      permissions++;
      for (const controller of active.values()) controller.abort();
      store.setSources(next);
      return store.list();
    },
    startFromViewpoint(value: unknown) {
      const result = ports.viewpoint(validated(z.string().regex(/^[a-f0-9]{64}$/u), value));
      if (!result) throw Error('该观点已不可用。');
      return {
        title: result.title.slice(0, 160).replace(/\p{Surrogate}$/u, ''),
        text: result.text.slice(0, 8000).replace(/\p{Surrogate}$/u, ''),
      };
    },
    cancel(value: unknown) {
      active.get(validated(id, value))?.abort();
    },
    cancelPreview(value: unknown) {
      const token = validated(id, value);
      if (ticket?.token === token) ticket = undefined;
      publication.cancel(token);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const controller of active.values()) controller.abort();
      publication.close();
      store.close();
    },
  };
}
