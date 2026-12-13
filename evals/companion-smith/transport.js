import { z } from 'zod';
import { stableId, datasetName } from './project.js';
const api = 'https://api.smith.langchain.com';
const uuid = z.uuid();
// LangSmith requires a positive interval. The 1 ms window is import
// metadata only. Retain all measured latencies verbatim in the action outputs.
const snapshotEnd = (start) => new Date(Date.parse(start) + 1).toISOString();
export function importWindow(body) {
  return {
    ...body,
    experiment_end_time:
      body.experiment_start_time === body.experiment_end_time
        ? snapshotEnd(body.experiment_start_time)
        : body.experiment_end_time,
    results: body.results.map((row) =>
      row.start_time === row.end_time ? { ...row, end_time: snapshotEnd(row.start_time) } : row,
    ),
  };
}
export async function submit(endpoint, body, key, send) {
  const route =
    endpoint === 'experiment'
      ? '/api/v1/datasets/upload-experiment'
      : endpoint === 'children'
        ? '/runs/batch'
        : null;
  if (!route) throw Error('无效目标');
  let response;
  try {
    response = await send(api + route, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'x-api-key': key },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(45000),
    });
  } catch {
    throw Error('写入未确认');
  }
  if (!response.ok) {
    // Report only known validation labels; error bodies may echo the input.
    if (response.status === 422) {
      const detail = await response
        .json()
        .then((data) => JSON.stringify(data?.detail ?? ''))
        .catch(() => '');
      const labels = [
        'experiment_name',
        'dataset_name',
        'summary_experiment_scores',
        'evaluation_scores',
        'row_id',
        'inputs',
        'outputs',
        'metadata',
        'start_time',
        'end_time',
        'before',
        'after',
        'time',
        'field required',
        'missing',
        'score',
        'invalid',
        'duplicate',
        'experiment',
        'dataset',
        'is required',
        'empty',
        'greater',
        'less',
        'maximum',
        'size',
        'limit',
        'too large',
        'length',
        'key',
        'duration',
        'result',
        'name',
        'timestamp',
        'cannot',
        'feedback',
      ];
      const found = labels.filter((x) => detail.toLowerCase().includes(x));
      console.warn('HTTP 422 校验类别', found.join(',') || '未分类');
    }
    throw Error('服务返回 HTTP ' + response.status);
  }
  if (endpoint === 'children') {
    await response.body?.cancel();
    return;
  }
  let data;
  try {
    data = await response.json();
  } catch {
    throw Error('回执无效');
  }
  const { dataset, experiment } = data ?? {};
  if (
    !uuid.safeParse(dataset?.id).success ||
    !uuid.safeParse(experiment?.id).success ||
    experiment.reference_dataset_id !== dataset.id ||
    dataset.name !== datasetName ||
    experiment.name !== body.experiment_name
  )
    throw Error('回执不匹配');
  return { datasetId: dataset.id, experimentId: experiment.id, datasetName, experimentName: experiment.name };
}

// Bind only identifiers and ordering to the verified roots. A one-millisecond
// imported snapshot never claims to measure time spent in tools or models.
export function bindChildren(experiment, roots, receipt) {
  const byId = new Map(roots.map((root) => [root.caseId, root]));
  const time = experiment.body.experiment_start_time;
  const stamp = time.replace(/[-:.]/gu, '').replace('Z', '000Z');
  return experiment.children.flatMap(({ caseId, nodes }) => {
    const root = byId.get(caseId);
    if (
      !root ||
      !uuid.safeParse(root.id).success ||
      root.session_id !== receipt.experimentId ||
      !/^\d{8}T\d{6}(?:\d{3}|\d{6})?Z[\da-f-]{36}$/iu.test(root.dotted_order) ||
      !root.dotted_order.endsWith(root.id) ||
      root.id !== root.trace_id ||
      receipt.experimentName !== experiment.body.experiment_name
    )
      throw Error('根节点绑定失败');
    return nodes.map(({ name, inputs, outputs, run_type }, i) => {
      const id = stableId(receipt.experimentId + ':' + caseId + ':' + i);
      const order = stamp.slice(0, -4) + String(i).padStart(3, '0') + 'Z' + id;
      return {
        name,
        run_type,
        inputs,
        outputs,
        id,
        parent_run_id: root.id,
        trace_id: root.trace_id,
        session_name: receipt.experimentName,
        dotted_order: root.dotted_order + '.' + order,
        start_time: time,
        end_time: snapshotEnd(time),
      };
    });
  });
}
