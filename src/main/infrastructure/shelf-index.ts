/** The shelf stores normalized 1024-dimensional Float32 vectors in a SQLite BLOB. */
export function validVector(blob: unknown): Float32Array | null {
  if (!(blob instanceof Uint8Array) || blob.byteLength !== 4096) return null;
  const bytes = blob.byteOffset % 4 ? Uint8Array.from(blob) : blob;
  const vector = new Float32Array(bytes.buffer, bytes.byteOffset, 1024);
  let norm = 0;
  for (const number of vector) norm += number * number;
  return Math.abs(norm - 1) < 0.001 ? vector : null;
}

type Progress = {
  total: number;
  indexed: number;
  keywords: number;
  activity?: 'pending' | 'indexing' | null;
  reason?: 'source' | 'structure' | 'embedding';
  needsBook?: boolean;
};

// Never return a work record, controller, item metadata or an underlying exception to IPC.
export function documentProgress(record: Progress, dependency: string) {
  const { total, indexed, keywords, reason, activity, needsBook } = record;
  function state() {
    if (activity) return activity;
    if (reason) return total ? 'partial' : 'failed';
    if (!total) return 'empty';
    if (needsBook || dependency === 'pending') return 'pending';
    if (dependency !== 'ready') return 'offline';
    if (indexed < total || keywords < total) return 'pending';
    return 'ready';
  }
  return { state: state(), total, indexed, keywords, ...(reason && { reason }) };
}
