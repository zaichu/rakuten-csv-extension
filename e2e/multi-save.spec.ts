import { test, expect, chromium } from '@playwright/test';
import { mkdtempSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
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
    <label><input type="radio" name="term" id="${name === 'dividendlist' ? 'termCdAll' : 'termCdALL'}">すべて</label>
    <button type="button" onclick="${name === 'dividendlist' ? 'clickSearch' : 'search'}()">表示する</button>
    <form name="csv" action="${ORIGIN}/csv/${name}" method="post"></form>
    <button type="button" onclick="${handler}()">CSVで保存</button>
    <script>
      function search() {}
      function clickSearch() {}
      function ${handler}() { document.forms.csv.submit(); }
    </script>`;
}

const pages: Record<string, string> = {
  '/': `<!doctype html><meta charset="utf-8">${menu}`,
  '/stock': csvPage('assetbalance_jp', 'csvOutput'),
  '/fund': csvPage('assetbalance_invst', 'csvDownLoad'),
  '/dividend': csvPage('dividendlist', 'csvOutput'),
  '/gain-stock': csvPage('realized_pl_jp', 'csvDownLoad', `<a href="${ORIGIN}/ass_fu_real_gain_loss.do">投資信託</a>`),
  '/ass_fu_real_gain_loss.do': csvPage('realized_pl_invst', 'csvDownLoad'),
};

const csv = (name: string) => readFileSync(join(process.cwd(), 'e2e/fixtures/csv', name));

test.setTimeout(60_000);

test('ポップアップで複数選ぶと、選んだ種類のCSVがすべて保存される', async () => {
  const context = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'rakuten-multi-save-')), {
    channel: 'chromium',
    args: [`--disable-extensions-except=${distPath}`, `--load-extension=${distPath}`],
  });
  try {
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    const site = await context.newPage();
    await site.route(`${ORIGIN}/**`, async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname.startsWith('/csv/')) {
        const name = pathname.slice('/csv/'.length);
        // 応答を待たずに次のページへ進むと、このCSVは保存されない
        await new Promise((done) => setTimeout(done, 700));
        return route.fulfill({
          contentType: 'application/octet-stream',
          headers: { 'Content-Disposition': `attachment; filename="${name}.csv"` },
          body: csv(`${name}.csv`),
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

    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${new URL(worker.url()).host}/src/popup/index.html`);
    const response = await popup.evaluate(async (url) => {
      const [tab] = await chrome.tabs.query({ url });
      return chrome.runtime.sendMessage({
        action: 'download-csv-request',
        payload: { selectedOptions: ['assetbalance', 'fundbalance', 'dividend', 'domesticstock', 'mutualfund'], tabId: tab.id },
      });
    }, `${ORIGIN}/*`);

    expect(response).toMatchObject({ success: true });
    await expect.poll(() => saved).toEqual(
      ['assetbalance_jp', 'assetbalance_invst', 'dividendlist', 'realized_pl_jp', 'realized_pl_invst'].map(
        (name) => `${name}.csv 中身が同じ`,
      ),
    );
  } finally {
    await context.close();
  }
});
