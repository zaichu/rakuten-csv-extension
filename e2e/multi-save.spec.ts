import { test, expect, chromium, type Page } from '@playwright/test';
import { readFileSync } from 'fs';
import { join, resolve } from 'path';

const distPath = resolve(process.cwd(), 'dist-test');
const ORIGIN = 'https://www.rakuten-sec.co.jp';

const menu = `
  <a data-ratid="mem_pc_mymenu_jp-possess-lst" onclick="ass_jp_stk_possess_lst.do" href="${ORIGIN}/stock">国内株式</a>
  <a data-ratid="mem_pc_mymenu_fu-possess-lst" onclick="ass_fu_possess_lst.do" href="${ORIGIN}/fund">投資信託</a>
  <a data-ratid="mem_pc_mymenu_dividend-history" href="${ORIGIN}/dividend">配当金・分配金</a>
  <a data-ratid="mem_pc_mymenu_real-gain-loss" href="${ORIGIN}/gain-stock">実現損益</a>`;

function csvPage(name: string, handler: string, tab = ''): string {
  return `<!doctype html><meta charset="utf-8"><title>${name}</title>${menu}${tab}
    <label><input type="radio" name="term" id="termCdALL">すべて</label>
    <button type="button" onclick="search()">表示する</button>
    <form name="csv" action="${ORIGIN}/csv/${name}" method="post"></form>
    <button type="button" onclick="${handler}()">CSVで保存</button>
    <script>
      function search() {}
      function ${handler}() { document.forms.csv.submit(); }
    </script>`;
}

const pages: Record<string, string> = {
  '/': `<!doctype html><meta charset="utf-8">${menu}`,
  '/stock': csvPage('assetbalance_jp', 'csvOutput'),
  '/fund': csvPage('assetbalance_invst', 'csvDownLoad'),
  '/dividend': `<!doctype html><meta charset="utf-8">${menu}
    ${readFileSync(join(process.cwd(), 'e2e/fixtures/rakuten-mock/dividend.html'), 'utf8')}`,
  '/gain-stock': csvPage('realized_pl_jp', 'csvDownLoad', `<a href="${ORIGIN}/ass_fu_real_gain_loss.do">投資信託</a>`),
  '/ass_fu_real_gain_loss.do': csvPage('realized_pl_invst', 'csvDownLoad'),
};

const csv = (name: string) => readFileSync(join(process.cwd(), 'e2e/fixtures/csv', name));

test.setTimeout(60_000);

async function withPopup(
  delay: number,
  run: (fixture: { site: Page; openPopup: () => Promise<Page>; saved: string[]; requests: string[] }) => Promise<void>,
) {
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    args: [`--disable-extensions-except=${distPath}`, `--load-extension=${distPath}`],
  });
  try {
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    const site = await context.newPage();
    const requests: string[] = [];
    await context.route(/^https?:/, route => route.abort());
    site.on('request', request => {
      const { pathname } = new URL(request.url());
      if (pathname === '/search-dividends') requests.push('search-dividends');
      if (pathname.startsWith('/csv/')) requests.push(pathname.slice('/csv/'.length));
    });
    let allDividendsReadyAt = Infinity;
    await site.route(`${ORIGIN}/**`, async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/search-dividends') {
        allDividendsReadyAt = route.request().postData() === 'all' ? Date.now() + 4000 : Infinity;
        return route.fulfill({ status: 204 });
      }
      if (pathname.startsWith('/csv/')) {
        const name = pathname.slice('/csv/'.length);
        const full = csv(`${name}.csv`);
        // 保存要求時点で未更新なら、見出しを残して最後の明細だけを除く。
        const body = name === 'dividendlist' && Date.now() < allDividendsReadyAt
          ? full.subarray(0, full.lastIndexOf('\n', -2) + 1)
          : full;
        // 応答を待たずに次のページへ進むと、このCSVは保存されない
        await new Promise((done) => setTimeout(done, delay));
        return route.fulfill({
          contentType: 'application/octet-stream',
          headers: { 'Content-Disposition': `attachment; filename="${name}.csv"` },
          body,
        });
      }
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: pages[pathname] ?? '' });
    });
    const saved: string[] = [];
    site.on('download', async (download) => {
      const name = download.suggestedFilename();
      const same = readFileSync(await download.path()).equals(csv(name));
      saved.push(`${name} ${same ? '中身が同じ' : '中身が違う'}`);
    });
    await site.goto(`${ORIGIN}/`);

    const openPopup = async () => {
      const popup = await context.newPage();
      await popup.addInitScript((url) => {
        const query = chrome.tabs.query.bind(chrome.tabs);
        Object.assign(chrome.tabs, {
          query: (filter: chrome.tabs.QueryInfo) => query(filter.active ? { url } : filter),
        });
      }, `${ORIGIN}/*`);
      await popup.goto(`chrome-extension://${new URL(worker.url()).host}/src/popup/index.html`);
      return popup;
    };
    await run({ site, openPopup, saved, requests });
  } finally {
    await context.close();
  }
}

async function startPortfolio(popup: Page) {
  await popup.locator('[data-category="portfolio"]').getByRole('button').click();
  await popup.getByRole('button', { name: /CSV ダウンロード/ }).click();
}

test('全選択で取得を開始した位置のまま中止と成功通知が見える', async () => {
  await withPopup(300, async ({ openPopup }) => {
    const popup = await openPopup();
    await popup.setViewportSize({ width: 380, height: 510 });
    await popup.getByRole('button', { name: '全選択' }).first().click();
    const download = popup.getByRole('button', { name: /CSV ダウンロード/ });
    await download.evaluate(button => button.scrollIntoView({ block: 'nearest' }));
    await download.click();
    await expect(popup.getByRole('button', { name: '中止' })).toBeInViewport({ ratio: 1 });
    const result = popup.getByRole('alert');
    await expect(result).toContainText('保存を開始', { timeout: 30_000 });
    await expect(result).toBeInViewport({ ratio: 1 });
  });
});

test('狭い画面で文字を拡大してもダウンロードと失敗通知が収まる', async () => {
  await withPopup(0, async ({ site, openPopup }) => {
    await site.route('**/csv/assetbalance_jp', route => route.fulfill({ status: 503 }));
    const popup = await openPopup();
    await popup.setViewportSize({ width: 320, height: 640 });
    await popup.evaluate(() => { document.documentElement.style.fontSize = '150%'; });
    await popup.getByRole('button', { name: '全選択' }).first().click();
    const download = popup.getByRole('button', { name: /CSV ダウンロード/ });
    await expect(download).toBeInViewport({ ratio: 1 });
    await download.click();
    await expect(popup.getByRole('alert')).toBeInViewport({ ratio: 1 });
    expect(await popup.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
});

async function download(popup: Page, selectedOptions: string[]) {
  return popup.evaluate(async ({ url, selectedOptions }) => {
    const [tab] = await chrome.tabs.query({ url });
    return chrome.runtime.sendMessage({
      action: 'download-csv-request',
      payload: { selectedOptions, tabId: tab.id },
    });
  }, { url: `${ORIGIN}/*`, selectedOptions });
}

test('配当金の全期間が選択後に外れたら検索も保存もしない', async () => {
  await withPopup(0, async ({ site, openPopup, saved, requests }) => {
    await site.addInitScript(() => {
      document.addEventListener('change', ({ target }) => {
        if (target instanceof HTMLInputElement && target.id === 'termCdAll' && target.checked) {
          queueMicrotask(() => {
            target.checked = false;
            sessionStorage.setItem('periodCleared', 'yes');
          });
        }
      });
    });
    const response = await download(await openPopup(), ['dividend']);

    expect(await site.evaluate(() => sessionStorage.getItem('periodCleared'))).toBe('yes');
    expect(requests).toEqual([]);
    expect(saved).toEqual([]);
    expect(response).toMatchObject({ success: false });
  });
});

test('ポップアップで複数選ぶと、配当金の全期間検索後の明細を含めてすべて保存される', async () => {
  await withPopup(700, async ({ openPopup, saved }) => {
    const response = await download(await openPopup(), ['assetbalance', 'fundbalance', 'dividend', 'domesticstock', 'mutualfund']);

    expect(response).toMatchObject({ success: true });
    await expect.poll(() => saved).toEqual(
      ['assetbalance_jp', 'assetbalance_invst', 'dividendlist', 'realized_pl_jp', 'realized_pl_invst'].map(
        (name) => `${name}.csv 中身が同じ`,
      ),
    );
  });
});

test('2件目が失敗したら、選択を変えずに再試行しても保存済みの1件目は重複しない', async () => {
  await withPopup(0, async ({ site, openPopup, saved, requests }) => {
    await site.route('**/csv/assetbalance_invst', route => route.fulfill({ status: 503 }), { times: 1 });
    const popup = await openPopup();
    await startPortfolio(popup);
    await expect(popup.getByRole('alert')).toBeVisible();
    const selected = await popup.locator('input:checked').evaluateAll(inputs => inputs.map(input => input.id));
    await popup.getByRole('button', { name: /CSV ダウンロード/ }).click();
    await expect(popup.getByRole('alert')).toContainText('保存を開始');
    expect(selected).toEqual(['fundbalance']);
    expect(requests).toEqual(['assetbalance_jp', 'assetbalance_invst', 'assetbalance_invst']);
    await expect.poll(() => saved).toEqual(['assetbalance_jp.csv 中身が同じ', 'assetbalance_invst.csv 中身が同じ']);
  });
});

test('1件目の取得中にポップアップを開き直して中止すると、遅れた応答を保存しない', async () => {
  await withPopup(3100, async ({ site, openPopup, saved, requests }) => {
    const popup = await openPopup();
    const first = site.waitForRequest('**/csv/assetbalance_jp');
    await startPortfolio(popup);
    const request = await first;
    await popup.close();
    const reopened = await openPopup();
    await expect(reopened.locator('input:checked')).toHaveCount(2);
    await expect(reopened.getByRole('button', { name: /1\/2/ })).toBeDisabled();
    await reopened.getByRole('button', { name: '中止' }).click();
    await expect(reopened.getByRole('alert')).toContainText('中止');
    await (await request.response())?.finished();
    await expect(site.waitForEvent('download', { timeout: 500 })).rejects.toThrow(/Timeout/);
    expect(requests).toEqual(['assetbalance_jp']);
    expect(saved).toEqual([]);
  });
});

test('1件目の応答待ちでサービスワーカーが停止すると、再起動後も保存しない', async () => {
  await withPopup(2900, async ({ site, openPopup, saved, requests }) => {
    const popup = await openPopup();
    const session = await site.context().newCDPSession(popup);
    const states: string[] = [];
    session.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
      for (const version of versions) {
        if (version.scriptURL.endsWith('/background.js')) states.push(version.runningStatus);
      }
    });
    await session.send('ServiceWorker.enable');
    const first = site.waitForRequest('**/csv/assetbalance_jp');
    await startPortfolio(popup);
    const request = await first;
    await session.send('ServiceWorker.stopAllWorkers');
    await expect.poll(() => states).toContain('stopped');
    await popup.evaluate(() => chrome.runtime.sendMessage({
      action: 'download-progress-request', payload: { executionId: 'probe' },
    }));
    await expect.poll(() => states.at(-1)).toBe('running');
    await expect(popup.getByRole('alert')).toContainText(/中断.*保存/);
    await (await request.response())?.finished();
    await expect(site.waitForEvent('download', { timeout: 500 })).rejects.toThrow(/Timeout/);
    expect(requests).toEqual(['assetbalance_jp']);
    expect(saved).toEqual([]);
  });
});
