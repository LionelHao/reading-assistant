import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { verifyExperiment, verifyChildren } from '../evals/companion-smith/verify.js';

const api = 'https://api.smith.langchain.com/api/v1';
const key = 'fixture-key';
function fixture() {
  const dataset = { id: randomUUID(), name: 'companion-test', tenant_id: randomUUID(), example_count: 2 };
  const session = {
    id: randomUUID(),
    name: 'trial-1',
    tenant_id: dataset.tenant_id,
    reference_dataset_id: dataset.id,
    run_count: 2,
  };
  const receipt = {
    datasetId: dataset.id,
    experimentId: session.id,
    datasetName: dataset.name,
    experimentName: session.name,
  };
  const results = ['I01', 'T03'].map((id, i) => ({
    row_id: randomUUID(),
    inputs: { id },
    evaluation_scores: [{ key: 'badcase', score: i }, ...(i === 0 ? [{ key: 'intent', score: 1 }] : [])],
  }));
  const roots = results.map((row) => {
    const id = randomUUID();
    return {
      id,
      session_id: session.id,
      trace_id: id,
      dotted_order: '20261212T142333000000Z' + id,
      reference_example_id: row.row_id,
      parent_run_id: null,
      inputs: { ...row.inputs, private: 'omit-me' },
      feedback_stats: Object.fromEntries(
        row.evaluation_scores.map((f) => [f.key, { avg: f.score, n: 1, comments: ['omit-me'] }]),
      ),
    };
  });
  const calls = [];
  const childIds = [];
  const send = async (url, init) => {
    const query = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, query });
    assert.equal(init.headers['x-api-key'], key);
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.method, url === api + '/runs/query' ? 'POST' : 'GET');
    assert.doesNotMatch(JSON.stringify({ url, query }), /fixture-key|omit-me/u);
    if (url === api + '/datasets/' + dataset.id) return Response.json(dataset);
    if (url === api + '/sessions/' + session.id + '?include_stats=true') return Response.json(session);
    if (url.startsWith(api + '/examples?')) {
      const params = new URL(url).searchParams;
      assert.equal(params.get('dataset'), dataset.id);
      return Response.json(
        roots.map((r) => ({ id: r.reference_example_id, dataset_id: dataset.id, inputs: r.inputs })),
      );
    }
    assert.equal(url, api + '/runs/query');
    assert.deepEqual(query.session, [session.id]);
    assert.ok(!query.select.includes('outputs'));
    if (query.is_root) {
      assert.ok(query.select.includes('inputs') && query.select.includes('feedback_stats'));
      return Response.json(
        query.cursor ? { runs: roots.slice(0, 1) } : { runs: roots.slice(1), cursors: { next: 'p2' } },
      );
    }
    assert.ok(!query.select.includes('inputs'));
    assert.ok(query.id.length <= 100);
    return Response.json({
      runs: query.id
        .filter((id) => childIds.includes(id))
        .reverse()
        .map((id) => ({
          id,
          session_id: session.id,
          parent_run_id: roots[0].id,
          trace_id: roots[0].id,
        })),
    });
  };
  return {
    receipt,
    dataset,
    session,
    roots,
    results,
    send,
    calls,
    childIds,
    verify: () => verifyExperiment(receipt, { results }, key, send),
  };
}

test('034 AC-4 只读分页，按题号逐行核对适用分数，返回值仅含链接、标识和指标名', async () => {
  const f = fixture();
  const report = await f.verify();
  assert.equal(f.calls.length, 4);
  assert.equal(f.calls.at(-1).query.cursor, 'p2');
  assert.deepEqual(report.feedbackKeys, ['badcase', 'intent']);
  assert.deepEqual(
    report.roots.map((r) => r.caseId),
    ['I01', 'T03'],
  );
  assert.equal(report.roots[0].id, f.roots[0].id);
  assert.equal(
    report.datasetUrl,
    'https://smith.langchain.com/o/' + f.dataset.tenant_id + '/a/-/datasets/' + f.dataset.id,
  );
  assert.ok(report.experimentUrl.includes('selectedSessions=' + f.session.id));
  assert.doesNotMatch(JSON.stringify(report), /omit-me|fixture-key|feedback_stats/u);
  f.roots[0].reference_example_id = randomUUID();
  const remapped = await f.verify();
  assert.equal(remapped.roots[0].reference_example_id, f.roots[0].reference_example_id);
  assert.ok(f.calls.at(-1).url.startsWith(api + '/examples?'));
});

test('034 AC-4 错工作区、缺行、串题、非根、错分或重复反馈一律拒绝', async () => {
  for (const mutate of [
    (f) => (f.session.tenant_id = randomUUID()),
    (f) => (f.session.reference_dataset_id = randomUUID()),
    (f) => f.dataset.example_count++,
    (f) => f.roots.shift(),
    (f) => (f.roots[1].inputs.id = 'I01'),
    (f) => (f.roots[0].reference_example_id = f.results[1].row_id),
    (f) => (f.roots[1].parent_run_id = randomUUID()),
    (f) => (f.roots[1].trace_id = randomUUID()),
    (f) => (f.roots[1].session_id = randomUUID()),
    (f) => (f.roots[0].dotted_order = 'omit-me'),
    (f) => (f.roots[1].feedback_stats.badcase.avg = 0),
    (f) => (f.roots[0].feedback_stats.intent.n = 2),
    (f) => delete f.roots[0].feedback_stats.intent,
  ]) {
    const f = fixture();
    mutate(f);
    await assert.rejects(f.verify(), /回读与实验记录不一致/u);
  }
});

test('034 AC-3 回执和本地行先校验，外部失败不泄露异常、不跟随跳转、不重发', async () => {
  for (const mutate of [
    (f) => (f.receipt.datasetId = 'https://example.invalid'),
    (f) => (f.results[1].row_id = f.results[0].row_id),
    (f) => (f.results[1].inputs.id = 'I01'),
    (f) => f.results[1].evaluation_scores.push({ key: 'badcase', score: 0 }),
  ]) {
    const f = fixture();
    mutate(f);
    await assert.rejects(f.verify());
    assert.equal(f.calls.length, 0);
  }
  for (const fail of [
    () => Response.redirect('https://example.invalid'),
    () => new Response('omit-me', { status: 503 }),
    () => {
      throw Error(key + ' omit-me');
    },
    () => new Response('omit-me'),
  ]) {
    const f = fixture();
    let calls = 0;
    const send = async () => {
      calls++;
      return fail();
    };
    await assert.rejects(verifyExperiment(f.receipt, { results: f.results }, key, send), (error) => {
      assert.match(error.message, /只读核验未完成/u);
      assert.doesNotMatch(error.message, /omit-me|fixture-key/u);
      return true;
    });
    assert.equal(calls, 1);
  }
});

test('034 AC-4 子节点逐批限定实验和 ID，仅返回实际读到的项', async () => {
  const f = fixture(),
    ids = Array.from({ length: 103 }, () => randomUUID());
  f.childIds.push(ids[1], ids[3], ids[100]);
  const found = await verifyChildren(f.receipt, ids, key, f.send);
  assert.deepEqual(found, f.childIds);
  assert.deepEqual(
    f.calls.slice(2).map((c) => c.query.id.length),
    [100, 3],
  );
  const foreign = async (url, init) =>
    url.endsWith('/runs/query')
      ? Response.json({
          runs: [
            {
              id: ids[0],
              trace_id: f.roots[0].id,
              parent_run_id: f.roots[0].id,
              session_id: randomUUID(),
            },
          ],
        })
      : f.send(url, init);
  await assert.rejects(verifyChildren(f.receipt, ids, key, foreign), /回读与实验记录不一致/u);
  await assert.rejects(verifyChildren(f.receipt, [ids[0], ids[0]], key, f.send));
});
