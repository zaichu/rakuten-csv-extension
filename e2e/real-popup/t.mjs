import { chromium } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const short = process.argv[2] === 'short';
const output = resolve('test-results/real-popup');
const extension = mkdtempSync(join(tmpdir(), 'real-popup-'));
let context;
let report;
try {
  cpSync('dist', extension, { recursive: true });
  const popup = join(extension, 'src/popup/index.html');
  cpSync(join(import.meta.dirname, 'probe.js'), join(extension, 'probe.js'));
  writeFileSync(popup, readFileSync(popup, 'utf8').replace(
    '<head>', `<head><script src="/probe.js" data-short="${short}"></script>`,
  ));

  context = await chromium.launchPersistentContext('', {
    headless: false,
    channel: 'chromium',
    viewport: null,
    offline: true,
    env: { ...process.env, FONTCONFIG_FILE: join(import.meta.dirname, 'fonts.conf') },
    args: [
      `--disable-extensions-except=${extension}`, `--load-extension=${extension}`,
      `--window-size=1000,${short ? 540 : 980}`, '--window-position=0,0',
    ],
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  report = await worker.evaluate(async () => {
    const channel = new BroadcastChannel('real-popup');
    const result = new Promise(resolve => {
      channel.onmessage = event => resolve(event.data);
      setTimeout(() => resolve({ error: '計測の応答なし' }), 12000);
    });
    await chrome.action.openPopup();
    return result;
  });
  console.table(report.samples?.map(({ rows, ...sample }) => sample));
  if (report.error) throw new Error(report.error);
} catch (error) {
  mkdirSync('test-results', { recursive: true });
  writeFileSync(`${output}.json`, JSON.stringify(report ?? { error: String(error) }, null, 2));
  if (context) {
    execFileSync('/usr/bin/python3', ['-c',
      'import sys\nfrom PIL import ImageGrab\nImageGrab.grab(xdisplay="").save(sys.argv[1])',
      `${output}.png`]);
  }
  throw error;
} finally {
  await context?.close();
  rmSync(extension, { recursive: true, force: true });
}
