import { test, expect, type Page } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const result = new Promise(resolve => {
      window.addEventListener('fail-download', () => {
        resolve({ success: false, completed: 2, code: 'background-no-response' });
      }, { once: true });
    });
    (window as unknown as Record<string, unknown>)['chrome'] = {
      runtime: {
        sendMessage: async ({ action }: { action: string }) =>
          action === 'download-csv-request' ? result : undefined,
      },
      tabs: { query: async () => [{ id: 1, url: 'https://member.rakuten-sec.co.jp/app/' }] },
    };
  });
});

test('smoke: popup が表示される', async ({ page }) => {
  await page.goto('/src/popup/index.html');
  await expect(page.getByText('楽天証券 CSV取得ツール')).toBeVisible();
});

async function fitPopup(page: Page) {
  const popup = page.locator('.popup-container');
  for (let i = 0; i < 3; i++) {
    const size = await popup.evaluate((el: HTMLElement) => ({ width: el.offsetWidth, height: el.offsetHeight }));
    await page.setViewportSize(size);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  }
  const size = page.viewportSize()!;
  expect(size.width).toBe(350);
  expect(size.height).toBeLessThanOrEqual(600);
  for (const area of [page.locator('html'), popup, page.getByRole('main')]) {
    const overflow = await area.evaluate(el => ({
      x: el.scrollWidth - el.clientWidth,
      y: el.scrollHeight - el.clientHeight,
    }));
    expect(overflow, area.toString()).toEqual({ x: 0, y: 0 });
  }
  return size.height;
}

async function startDownload(page: Page) {
  await page.locator('.selection-summary button').click();
  await page.getByRole('button', { name: /CSV/ }).click();
  await expect(page.getByRole('button', { name: '中止' })).toBeInViewport({ ratio: 1 });
}

async function failDownload(page: Page) {
  // ブラウザが窓の拡大に使う、通知が追加された直後の高さを記録する。
  const height = await page.locator('.popup-container').evaluate(popup => new Promise<number>(resolve => {
    const observer = new MutationObserver(() => {
      if (!popup.querySelector('[role="alert"]')) return;
      observer.disconnect();
      resolve(popup.clientHeight);
    });
    observer.observe(popup, { childList: true, subtree: true });
    window.dispatchEvent(new Event('fail-download'));
  }));
  await expect(page.getByRole('alert')).toContainText(/2件.*バックグラウンド/);
  return height;
}

for (const [width, height] of [[25, 25], [42, 42], [319, 200], [600, 42]]) {
  test(`初期サイズ ${width}×${height} から結果表示まで一覧がスクロールせずに収まる`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto('/src/popup/index.html');
    const idleHeight = await fitPopup(page);

    await startDownload(page);
    expect(await fitPopup(page)).toBe(idleHeight);

    const resultHeight = await failDownload(page);
    await page.setViewportSize({ width: 350, height: resultHeight });
    await expect.poll(() => page.locator('.popup-container').evaluate(el => el.clientHeight)).toBe(resultHeight);
    expect(await fitPopup(page)).toBeGreaterThan(idleHeight);
    await expect(page.getByRole('alert')).toBeInViewport({ ratio: 1 });
  });
}

test('PC の窓が広がらなくても一覧だけがスクロールし、中止と結果が見える', async ({ page }) => {
  await page.setViewportSize({ width: 350, height: 420 });
  await page.goto('/src/popup/index.html');
  const main = page.getByRole('main');
  await expect.poll(() => main.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  await startDownload(page);
  await main.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(page.getByRole('button', { name: '中止' })).toBeInViewport({ ratio: 1 });
  await failDownload(page);
  await expect(page.getByRole('alert')).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeLessThanOrEqual(420);
});

test.describe('スマホ', () => {
  test.use({ isMobile: true, hasTouch: true });
  for (const [width, height] of [[320, 400], [390, 844]]) {
    test(`${width}×${height} で中止と結果が画面内に残る`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.goto('/src/popup/index.html');
      await startDownload(page);
      await failDownload(page);
      await expect(page.getByRole('alert')).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    });
  }
});
