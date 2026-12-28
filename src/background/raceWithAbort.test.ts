// @vitest-environment node

import { describe, expect, it } from 'vitest';
import { raceWithAbort } from './raceWithAbort';

describe('raceWithAbort', () => {
  it('待機中の中止で呼び出し元のエラーを返す', async () => {
    const controller = new AbortController();
    const error = new Error('中止');
    const task = new Promise<never>(() => {});
    const result = raceWithAbort(task, controller.signal, () => error);

    controller.abort();

    await expect(result).rejects.toBe(error);
  });

  it('タスクが先に失敗したときは元のエラーを返す', async () => {
    const controller = new AbortController();
    const error = new Error('待機に失敗');

    await expect(raceWithAbort(Promise.reject(error), controller.signal)).rejects.toBe(error);
  });
});
