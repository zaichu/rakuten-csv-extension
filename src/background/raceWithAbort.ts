export function raceWithAbort<T>(
  task: Promise<T>,
  signal?: AbortSignal,
  createError: () => Error = () => new Error('取得を中止しました')
): Promise<T> {
  if (!signal) {
    return task;
  }
  if (signal.aborted) {
    return Promise.reject(createError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(createError());
    signal.addEventListener('abort', onAbort, { once: true });
    task.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}
