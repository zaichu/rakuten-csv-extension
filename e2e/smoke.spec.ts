import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as Record<string, unknown>)['chrome'] = {
      runtime: { sendMessage: () => Promise.resolve() },
      tabs: { query: () => Promise.resolve([]) },
    };
  });
});

test('smoke: popup が表示される', async ({ page }) => {
  await page.goto('/src/popup/index.html');
  await expect(page.getByText('楽天証券 CSV取得ツール')).toBeVisible();
});

for (const [width, height] of [[25, 25], [42, 42], [319, 200], [600, 42]]) {
  test(`初期サイズ ${width}×${height} から中身に合わせてポップアップが広がる`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto('/src/popup/index.html');
    const popup = page.locator('.popup-container');
    for (let i = 0; i < 3; i++) {
      const size = await popup.evaluate(el => ({ width: el.offsetWidth, height: el.offsetHeight }));
      await page.setViewportSize(size);
    }
    expect(page.viewportSize()).toEqual({ width: 350, height: 480 });
  });
}
