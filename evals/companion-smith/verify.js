import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

const api = 'https://api.smith.langchain.com/api/v1';
const uuid = z.uuid();
const label = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u);
const identity = z.object({ datasetId: uuid, experimentId: uuid, datasetName: label, experimentName: label });
const resultRows = z
  .array(
    z.object({
      row_id: uuid,
      inputs: z.object({ id: z.string().regex(/^[ITWMPJGF]\d{2}$/u) }),
      evaluation_scores: z.array(z.object({ key: label, score: z.number().finite() })).min(1),
    }),
  )
  .min(1)
  .max(96);
const isId = (value) => uuid.safeParse(value).success;
const unique = (values) => new Set(values).size === values.length;
const mismatch = () => Error('LangSmith 回读与实验记录不一致，请保留回执核对。');

function reader(receipt, apiKey, send) {
  const meta = identity.safeParse(receipt);
  if (
    !meta.success ||
    typeof apiKey !== 'string' ||
    !/^[!-~]{1,512}$/u.test(apiKey) ||
    typeof send !== 'function'
  )
    throw Error('核验需要有效的 LangSmith 回执和配置。');
  // Only the SDK's read-only run query uses POST. No SDK retries, alternate
  // hosts, callbacks from response URLs, or inherited telemetry.
  async function read(path, query) {
    const url = api + path;
    let status;
    try {
      const response = await send(url, {
        method: query ? 'POST' : 'GET',
        redirect: 'error',
        credentials: 'omit',
        signal: AbortSignal.timeout(15000),
        headers: {
          'x-api-key': apiKey,
          Accept: 'application/json',
          ...(query && { 'Content-Type': 'application/json' }),
        },
        ...(query && { body: JSON.stringify(query) }),
      });
      status = response.status;
      if (!response.ok || response.redirected || (response.url && response.url !== url)) throw mismatch();
      return await response.json();
    } catch {
      const code = Number.isInteger(status) && status >= 300 && status < 600 ? '（HTTP ' + status + '）' : '';
      throw Error('LangSmith 只读核验未完成' + code + '，请凭回执核对。');
    }
  }
  return { meta: meta.data, read };
}

async function workspace({ meta, read }) {
  const { datasetId, experimentId, datasetName, experimentName } = meta;
  const dataset = await read('/datasets/' + datasetId);
  if (dataset?.id !== datasetId || dataset.name !== datasetName || !isId(dataset.tenant_id)) throw mismatch();
  const session = await read('/sessions/' + experimentId + '?include_stats=true');
  if (
    session?.id !== experimentId ||
    session.name !== experimentName ||
    session.reference_dataset_id !== datasetId ||
    session.tenant_id !== dataset.tenant_id
  )
    throw mismatch();
  return { dataset, session };
}

async function* runs({ meta, read }, ids, includeOutputs = false) {
  const seen = new Set();
  const limit = ids?.length ?? 96;
  const query = {
    session: [meta.experimentId],
    is_root: !ids,
    limit: 100,
    select: ['id', 'session_id', 'trace_id', 'parent_run_id', 'dotted_order'],
  };
  if (ids) query.id = ids;
  else query.select.push('reference_example_id', 'inputs', 'feedback_stats');
  if (includeOutputs) query.select.push('outputs');
  let cursor;
  do {
    const page = await read('/runs/query', { ...query, ...(cursor && { cursor }) });
    if (!Array.isArray(page?.runs)) throw mismatch();
    yield* page.runs;
    cursor = page.cursors?.next;
    if (cursor == null || cursor === '') return;
    if (
      typeof cursor !== 'string' ||
      cursor.length > 4096 ||
      seen.has(cursor) ||
      seen.size >= limit ||
      !page.runs.length
    )
      throw mismatch();
    seen.add(cursor);
  } while (cursor);
}

function verifyScores(stats, scores) {
  if (!stats || Object.keys(stats).length !== scores.length) throw mismatch();
  for (const { key, score } of scores) {
    const entry = stats[key];
    if (
      !Object.hasOwn(stats, key) ||
      !Number.isFinite(entry?.avg) ||
      Math.abs(entry.avg - score) > 1e-6 ||
      (entry.n !== undefined && entry.n !== 1) ||
      (entry.errors !== undefined && entry.errors !== 0)
    )
      throw mismatch();
  }
}

// Some imports allocate their own example UUIDs. Never infer their pairing
// from ordering, or accept a swapped reference as an alternate ID.
async function verifyExamples({ meta, read }, roots) {
  const remaining = new Map(roots.map((r) => [r.reference_example_id, r.caseId]));
  let offset = 0;
  while (remaining.size) {
    const params = new URLSearchParams({
      dataset: meta.datasetId,
      offset: String(offset),
      limit: '100',
      inline_s3_urls: 'false',
    });
    params.append('select', 'inputs');
    const page = await read('/examples?' + params);
    if (!Array.isArray(page) || !page.length) throw mismatch();
    for (const row of page) {
      if (
        row?.dataset_id !== meta.datasetId ||
        !remaining.has(row.id) ||
        remaining.get(row.id) !== row.inputs?.id
      )
        throw mismatch();
      remaining.delete(row.id);
    }
    offset += page.length;
  }
}

export async function verifyExperiment(receipt, experiment, apiKey, send = globalThis.fetch) {
  const client = reader(receipt, apiKey, send);
  const { datasetId, experimentId, datasetName, experimentName } = client.meta;
  const parsed = resultRows.safeParse(experiment?.results);
  if (
    !parsed.success ||
    (experiment.dataset_name !== undefined && experiment.dataset_name !== datasetName) ||
    (experiment.experiment_name !== undefined && experiment.experiment_name !== experimentName)
  )
    throw mismatch();
  const rows = parsed.data;
  const byCase = new Map(rows.map((r) => [r.inputs.id, r]));
  const rowIds = new Set(rows.map((r) => r.row_id));
  if (
    byCase.size !== rows.length ||
    rowIds.size !== rows.length ||
    rows.some((r) => !unique(r.evaluation_scores.map((f) => f.key)))
  )
    throw mismatch();
  const { dataset, session } = await workspace(client);
  // The session aggregate can lag (0 while all 96 roots are readable) or
  // include children. Reconcile actual root membership and content below.
  if (
    (dataset.example_count != null && dataset.example_count !== rows.length) ||
    (session.run_count != null && (!Number.isSafeInteger(session.run_count) || session.run_count < 0))
  )
    throw mismatch();
  const found = new Map(),
    references = new Set(),
    ids = new Set();
  let allocated = false;
  const originals = new Map(experiment.results.map((r) => [r.inputs.id, r]));
  const includeOutputs = experiment.results.every((r) => Object.hasOwn(r, 'actual_outputs'));
  for await (const run of runs(client, undefined, includeOutputs)) {
    const caseId = run?.inputs?.id;
    const row = byCase.get(caseId);
    if (!row || found.has(caseId)) throw mismatch();
    const original = originals.get(caseId);
    if (
      includeOutputs &&
      (!isDeepStrictEqual(run.inputs, original.inputs) ||
        !isDeepStrictEqual(run.outputs, original.actual_outputs))
    )
      throw mismatch();
    const { id, trace_id, dotted_order, session_id, reference_example_id } = run;
    if (
      !isId(id) ||
      ids.has(id) ||
      trace_id !== id ||
      session_id !== experimentId ||
      run.parent_run_id != null ||
      run.is_root === false ||
      !isId(reference_example_id) ||
      references.has(reference_example_id) ||
      typeof dotted_order !== 'string' ||
      !dotted_order.endsWith(id) ||
      !/^\d{8}T\d{6}(?:\d{3}|\d{6})?Z$/u.test(dotted_order.slice(0, -id.length))
    )
      throw mismatch();
    if (reference_example_id !== row.row_id) {
      if (rowIds.has(reference_example_id)) throw mismatch();
      allocated = true;
    }
    verifyScores(run.feedback_stats, row.evaluation_scores);
    found.set(caseId, { id, trace_id, dotted_order, session_id, reference_example_id, caseId });
    references.add(reference_example_id);
    ids.add(id);
  }
  if (found.size !== rows.length) throw mismatch();
  const roots = rows.map((row) => found.get(row.inputs.id));
  if (allocated || dataset.example_count == null) await verifyExamples(client, roots);
  const datasetUrl = 'https://smith.langchain.com/o/' + dataset.tenant_id + '/a/-/datasets/' + datasetId;
  return {
    datasetUrl,
    experimentUrl: datasetUrl + '/compare?selectedSessions=' + experimentId + '&source=' + experimentId,
    roots,
    feedbackKeys: [...new Set(rows.flatMap((r) => r.evaluation_scores.map((f) => f.key)))].sort(),
  };
}

// Absence is distinct from a failed read. Return only observed child IDs,
// in request order. The caller decides whether its batch is fully verified.
export async function verifyChildren(receipt, childIds, apiKey, send = globalThis.fetch, expected) {
  const client = reader(receipt, apiKey, send);
  const parsed = z.array(uuid).safeParse(childIds);
  if (!parsed.success || !unique(parsed.data)) throw mismatch();
  if (!parsed.data.length) return [];
  await workspace(client);
  const found = new Set();
  for (let offset = 0; offset < parsed.data.length; offset += 100) {
    const batch = parsed.data.slice(offset, offset + 100);
    for await (const run of runs(client, batch)) {
      if (
        !batch.includes(run?.id) ||
        found.has(run.id) ||
        run.session_id !== client.meta.experimentId ||
        run.is_root === true ||
        !isId(run.parent_run_id) ||
        !isId(run.trace_id) ||
        run.parent_run_id === run.id ||
        run.trace_id === run.id
      )
        throw mismatch();
      if (expected) {
        const binding = expected.get(run.id);
        if (
          !binding ||
          run.trace_id !== binding.trace_id ||
          run.parent_run_id !== binding.parent_run_id ||
          run.dotted_order !== binding.dotted_order
        )
          throw mismatch();
      }
      found.add(run.id);
    }
  }
  return parsed.data.filter((id) => found.has(id));
}
