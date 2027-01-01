export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, timeoutMessage: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(timeoutMessage));
    }, timeoutMs);

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

export function sendTabMessageWithTimeout<T>(
  tabId: number,
  message: unknown,
  timeoutMs: number,
  timeoutMessage: string,
  settle: (response: unknown, lastError: typeof chrome.runtime.lastError) => T,
  fallback: T
): Promise<T> {
  return withTimeout(
    new Promise<T>((resolve) => {
      chrome.tabs.sendMessage(tabId, message, (response: unknown) => {
        resolve(settle(response, chrome.runtime.lastError));
      });
    }),
    timeoutMs,
    timeoutMessage
  ).catch(() => fallback);
}

export function waitForTabComplete(tabId: number, timeoutMs: number, timeoutError?: Error): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      if (error) reject(error);
      else resolve();
    };
    const listener = (updatedTabId: number, changeInfo: chrome.tabs.OnUpdatedInfo): void => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') finish();
    };
    const timer = setTimeout(() => finish(timeoutError), timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
  });
}
