const short = document.currentScript.dataset.short === 'true';
const channel = new BroadcastChannel('real-popup');
const samples = [];
const find = selector => document.querySelector(selector);
const frame = () => new Promise(resolve => requestAnimationFrame(resolve));

let finish;
chrome.tabs.query = async () => [{ id: 1, url: 'https://mock.rakuten-sec.co.jp/app/' }];
chrome.runtime.sendMessage = async ({ action }) => {
  if (action === 'download-csv-request') {
    return new Promise(resolve => { finish = resolve; });
  }
};

function check(condition, reason) {
  if (!condition) throw new Error(reason);
}

async function settle(selector) {
  const deadline = performance.now() + 2000;
  while (!find(selector)) {
    check(performance.now() < deadline, `${selector} が表示されない`);
    await frame();
  }
  await document.fonts.ready;
  // ポップアップの窓は DOM の描画より後に広がる。
  let stableSince = performance.now();
  let height = innerHeight;
  while (performance.now() - stableSince < 150) {
    await frame();
    if (innerHeight !== height) {
      height = innerHeight;
      stableSince = performance.now();
    }
  }
}

function visible(element) {
  if (!element) return false;
  const { left, top, right, bottom, width, height } = element.getBoundingClientRect();
  return width > 0 && height > 0 && left >= 0 && top >= 0 &&
    right <= innerWidth + 1 && bottom <= innerHeight + 1 &&
    element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
    [top + 1, bottom - 1].every(y => element.contains(document.elementFromPoint(left + width / 2, y)));
}

function measure(state, atEnd = false) {
  const main = find('main');
  const doc = document.documentElement;
  const [download, cancel] = document.querySelectorAll('main + div > div:first-child button');
  const alert = find('[role=alert]');
  const rows = [...document.querySelectorAll('main [role=link], main .option-row')];
  const sample = {
    state: atEnd ? state + '・末尾' : state,
    width: innerWidth, height: innerHeight,
    list: main.scrollHeight - main.clientHeight,
    doc: doc.scrollHeight - doc.clientHeight,
    bar: innerWidth - doc.clientWidth,
    listBar: main.offsetWidth - main.clientWidth,
    scroll: scrollY + main.scrollTop,
    actionTop: download?.getBoundingClientRect().top,
    cancelBottom: cancel?.getBoundingClientRect().bottom,
    resultBottom: alert?.getBoundingClientRect().bottom,
    rows: rows.map(row => row.getBoundingClientRect().toJSON()),
  };
  samples.push(sample);

  check(visible(download), '取得ボタンの欠け・重なり');
  if (state === '取得中') {
    check(visible(cancel) && /中止/.test(cancel.textContent) && !cancel.disabled &&
      download.getBoundingClientRect().right <= cancel.getBoundingClientRect().left, '中止が操作できない');
  }
  if (state === '成功' || state === '失敗') {
    const message = alert?.querySelector('.msg-inner > div > :last-child');
    check(visible(alert) && visible(message) && visible(alert.querySelector('button')) &&
      alert.scrollHeight <= alert.clientHeight && alert.scrollWidth <= alert.clientWidth &&
      download.getBoundingClientRect().bottom <= alert.getBoundingClientRect().top, '結果の欠け・重なり');
    if (state === '失敗') {
      check(message.clientHeight > parseFloat(getComputedStyle(message).lineHeight), '長い失敗表示を再現できていない');
    }
  }
  check(doc.scrollWidth <= doc.clientWidth && main.scrollWidth <= main.clientWidth, '横のはみ出し');
  if (short) {
    const expectedScroll = atEnd ? sample.doc + sample.list : 0;
    check(Math.abs(sample.scroll - expectedScroll) <= 1, '低い窓のスクロール位置');
    return;
  }

  check(sample.list <= 1 && sample.doc <= 1 && !sample.bar && !sample.listBar, '一覧・文書のスクロール');
  const ids = ['assetbalance', 'fundbalance', 'dividend', 'domesticstock', 'mutualfund'];
  check(rows.length === ids.length + 2 && /楽天証券/.test(rows[0].textContent) &&
    /証券Web/.test(rows[1].textContent) &&
    ids.every((id, i) => rows[i + 2].querySelector('input')?.id === id), 'リンク・選択肢の操作順');
  check(sample.rows.every((rect, i) => i === 0 || sample.rows[i - 1].bottom <= rect.top),
    'リンク・選択肢の縦並び');
  check(rows.every(visible) && sample.rows.at(-1).bottom <= sample.actionTop, 'リンク・選択肢の欠け・重なり');
}

async function inspect(state, selector) {
  await settle(selector);
  measure(state);
  if (short) {
    const main = find('main');
    window.scrollTo(0, document.documentElement.scrollHeight);
    main.scrollTop = main.scrollHeight;
    await frame();
    measure(state, true);
    window.scrollTo(0, 0);
    main.scrollTop = 0;
    await frame();
  }
}

async function run() {
  await inspect('通常', '.selection-summary button');
  for (const success of [true, false]) {
    find('.selection-summary button').click();
    await frame();
    find('main + div button').click();
    await inspect('取得中', '[role=status]');
    finish(success ? { success } : { success, completed: 2, code: 'background-no-response' });
    await inspect(success ? '成功' : '失敗', success ? '.msg-success' : '.msg-error');
  }
  if (short) check(samples.some(sample => sample.scroll > 1), '低い窓でスクロールを再現できていない');
}

run().then(
  () => channel.postMessage({ samples }),
  error => channel.postMessage({ samples, error: error.message }),
);
