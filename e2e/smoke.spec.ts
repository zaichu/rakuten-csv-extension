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
  const download = page.getByRole('button', { name: /CSV/ });
  await expect(download).toBeInViewport({ ratio: 1 });
  await download.click();
  await expect(page.getByRole('button', { name: '中止' })).toBeInViewport({ ratio: 1 });
}

async function failDownload(page: Page) {
  await page.evaluate(() => window.dispatchEvent(new Event('fail-download')));
  await expect(page.getByRole('alert')).toContainText(/2件.*バックグラウンド/);
}

for (const [width, height] of [[25, 25], [42, 42], [319, 200], [600, 42]]) {
  test(`初期サイズ ${width}×${height} から結果表示まで一覧がスクロールせずに収まる`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto('/src/popup/index.html');
    const idleHeight = await fitPopup(page);

    await startDownload(page);
    expect(await fitPopup(page)).toBe(idleHeight);

    await failDownload(page);
    expect(await fitPopup(page)).toBeGreaterThan(idleHeight);
    await expect(page.getByRole('alert')).toBeInViewport({ ratio: 1 });
  });
}

for (const height of [420, 480]) {
  test(`PC の窓が高さ ${height}px で頭打ちでもスクロール前後に中止と結果が見える`, async ({ page }) => {
    await page.setViewportSize({ width: 350, height });
    await page.goto('/src/popup/index.html');
    await startDownload(page);
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await expect(page.getByRole('button', { name: '中止' })).toBeInViewport({ ratio: 1 });

    await page.evaluate(() => window.scrollTo(0, 0));
    await failDownload(page);
    await expect(page.getByRole('alert')).toBeInViewport({ ratio: 1 });
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await expect(page.getByRole('alert')).toBeInViewport({ ratio: 1 });
  });
}

test('低いPCの窓でTab移動した取引履歴の選択肢が操作欄に隠れない', async ({ page }) => {
  await page.setViewportSize({ width: 350, height: 420 });
  await page.goto('/src/popup/index.html');
  const transaction = page.locator('[data-category="transaction"]');
  const options = transaction.getByRole('checkbox');
  await expect(options).toHaveCount(2);
  await transaction.getByRole('button').focus();
  for (const option of await options.all()) {
    await page.keyboard.press('Tab');
    await expect(option).toBeFocused();
    await expect(option).toBeInViewport({ ratio: 1 });
    expect(await option.evaluate(el => {
      const { left, width, bottom } = el.getBoundingClientRect();
      return document.elementFromPoint(left + width / 2, bottom - 1) === el;
    })).toBe(true);
  }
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
