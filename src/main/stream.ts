import type { AssistantMessage, ModelEvent } from './types.ts';

/**
 * 在模型请求和调用方之间暂存事件。一个读取者可以用 for await...of 按顺序拿到进度，
 * 同时把 result() 当作等待最终消息的独立入口。
 */
export class ModelEventStream {
  #queue: ModelEvent[] = [];
  #finished = false;
  #wake?: () => void;
  #resolve!: (message: AssistantMessage) => void;
  #result = new Promise<AssistantMessage>(
    /** 保存 Promise 提供的完成函数。例如 push 收到 done 后调用它，await result() 就能拿到最终消息。 */
    (resolve) => { this.#resolve = resolve; },
  );

  /**
   * 将一个 event 放进队列，唤醒正在等待新事件的读取者。收到 done 或 error 时，同时交付其中的 message，
   * 标记流已结束。结束后收到的新事件会被忽略。
   * @example
   * const stream = new ModelEventStream();
   * stream.push({ type: 'text_delta', delta: '你好' }); // 把这段文字排入队列
   * stream.push({ type: 'done', message: { role: 'assistant', content: [{ type: 'text', text: '你好' }], stopReason: 'stop' } });
   */
  push(event: ModelEvent): void {
    if (this.#finished) return;

    this.#queue.push(event);
    if (event.type === 'done' || event.type === 'error') {
      this.#finished = true;
      this.#resolve(event.message);
    }
    this.#wake?.();
    this.#wake = undefined;
  }

  /**
 * 返回一个 Promise，表示未来能拿到的最终助手消息。push 收到 done 或 error 后，
 * 用 await 等待这个 Promise 就会得到该事件里的 message。
   * 调用方可以读消息的 stopReason 或 errorMessage 来判断请求结果。
   * @example const message = await stream.result(); // 正常结束时，message.stopReason 通常是 'stop'
   */
  result(): Promise<AssistantMessage> {
    return this.#result;
  }

  /**
   * 让调用方通过 for await...of 逐条读取队列中的事件。有事件就交出最早入队的一条，
   * 暂时没有事件时等待 push 唤醒，读完终止事件后结束循环。每条事件只会从队列取出一次。
   * @example
   * for await (const event of stream) {
   *   if (event.type === 'text_delta') console.log(event.delta);
   * }
   */
  async *[Symbol.asyncIterator](): AsyncGenerator<ModelEvent> {
    while (true) {
      const event = this.#queue.shift();
      if (event) {
        yield event;
      } else if (this.#finished) {
        return;
      } else {
        await new Promise<void>(
          /** 保存本次等待的唤醒函数。例如队列为空时先停在这里，下次 push 就会唤醒循环继续读取。 */
          (resolve) => { this.#wake = resolve; },
        );
      }
    }
  }
}

/**
 * 从网络字节流 body 读取 SSE（服务器发送事件）。网络可能把一个汉字或一条事件拆到多次读取中，
 * 所以函数用解码器保留尚未读完的 UTF-8 字节，并用缓冲区等到空行出现再处理一条完整事件。
 * 每条事件只取 data: 行，把多行数据用换行连接，用 yield 逐条交给 for await...of 的调用方。
 * 结束或调用方提前退出时，取消读取并释放 reader。流尾缺少分隔空行的内容不会被交出。
 * @example
 * const body = new Response('data: 你好\ndata: 阅读\n\n').body!;
 * for await (const data of readSSE(body)) console.log(data); // 一次得到 '你好\n阅读'
 */
export async function* readSSE(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });

      let boundary = /\r?\n\r?\n/.exec(buffer);
      while (boundary) {
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const data = frame.split(/\r?\n/)
          .filter(
            /** 只保留数据行。例如 'data: 你好' 返回 true，'event: message' 返回 false。 */
            (line) => line.startsWith('data:'),
          )
          .map(
            /** 去掉 data: 和紧随其后的一个空格。例如 'data:  你好' 变成 ' 你好'，保留第二个空格。 */
            (line) => line.slice(5).replace(/^ /, ''),
          )
          .join('\n');
        if (data) yield data;
        boundary = /\r?\n\r?\n/.exec(buffer);
      }

      if (done) return;
    }
  } finally {
    await reader.cancel().catch(
      /** 忽略清理时的取消错误。例如连接本来已经出错，之后仍可释放读取锁并保留原来的读取错误。 */
      () => {},
    );
    reader.releaseLock();
  }
}
