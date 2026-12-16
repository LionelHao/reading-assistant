// 每个队列只保护一种资源。某次写入失败由调用方处理，不阻塞后续读写。
export function createQualityQueue() {
  const pending = new Map<string, Promise<void>>();
  return function serialize<T>(key: string, run: () => Promise<T>) {
    const result = (pending.get(key) ?? Promise.resolve()).then(run);
    const finish = () => {
      if (pending.get(key) === tail) pending.delete(key);
    };
    const tail = result.then(finish, finish);
    pending.set(key, tail);
    return result;
  };
}
