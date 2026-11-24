/**
 * 外部ページ(shoken-webapp)からのCSV取得依頼を処理する
 *
 * 画面へ返すのはCSVの本文だけで、氏名や口座番号などの個人情報は含めない
 */

import type {
  ChromeMessage,
  CsvDownloadType,
  DownloadResponse,
  ExternalErrorResponse,
  FetchLatestCsvFailure,
  FetchLatestCsvProgress,
  FetchLatestCsvRequest,
  FetchLatestCsvResult,
  FetchLatestCsvTiming,
  CsvInterceptResultMessage,
  FetchedCsv,
  LoginStateResponse,
} from '../types';
import { CSV_DOWNLOAD_CONFIGS } from '../config/csvDownloadConfigs';
import { RakutenUtils, sleep, waitForTabComplete, sendTabMessageWithTimeout, isHtmlResponse } from '../utils';
import type { DownloadStepExecutor, StepTimingReporter } from './downloadStepExecutor';

export interface ExternalRequestHandlerConfig {
  /** CSVダウンロード手順の実行（DownloadStepExecutorそのもの） */
  readonly downloadRunner: DownloadStepExecutor;
  /** 接続を許可するオリジンのマッチパターン（既定は manifest の externally_connectable） */
  readonly allowedOrigins?: readonly string[];
  /** ログイン完了を待つ最大時間(ms) */
  readonly loginWaitTimeoutMs?: number;
  /** ログイン状態の確認間隔(ms) */
  readonly loginPollIntervalMs?: number;
  /** ログイン状態の問い合わせ1件の応答期限(ms) */
  readonly loginStateQueryTimeoutMs?: number;
  /** タブの読み込み完了を待つ最大時間(ms) */
  readonly tabLoadTimeoutMs?: number;
  readonly interceptTimeoutMs?: number;
}

/**
 * 実行中の取得（合流先とログイン待ちの状態を持つ）
 */
interface ActiveFetch {
  readonly kinds: CsvDownloadType[];
  readonly subscribers: Array<{ port: chrome.runtime.Port; kinds: CsvDownloadType[] }>;
  loginWaitSent: boolean;
  loginDone: boolean;
}

const DEFAULT_LOGIN_WAIT_TIMEOUT_MS = 180_000;
/** パスキー押下後のログイン完了を早く検出するため、確認間隔を短くしている */
const DEFAULT_LOGIN_POLL_INTERVAL_MS = 500;
/** content script の入れ替わり中は応答もエラーも届かないことがあるため、要素の問い合わせと同じ上限で区切る */
const DEFAULT_LOGIN_STATE_QUERY_TIMEOUT_MS = 2_000;
const DEFAULT_TAB_LOAD_TIMEOUT_MS = 30_000;

/**
 * 許可するオリジンのパターンを manifest から読む
 */
export function readAllowedOrigins(): readonly string[] {
  const manifest = chrome.runtime.getManifest() as unknown as {
    readonly externally_connectable?: { readonly matches?: readonly string[] };
  };
  return manifest.externally_connectable?.matches ?? [];
}

/**
 * 接続元のオリジンが許可されているか
 *
 * Chrome のマッチパターンはポート番号を区別しないため、オリジンのホスト名だけで比較する
 */
export function isAllowedOrigin(origin: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => matchesOriginPattern(pattern, origin));
}

function matchesOriginPattern(pattern: string, origin: string): boolean {
  const matched = /^([a-z]+):\/\/([^/]+)\//.exec(pattern);
  if (!matched) {
    return false;
  }
  const [, scheme, host] = matched;

  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }

  if (originUrl.protocol !== `${scheme}:`) {
    return false;
  }
  return originUrl.hostname.toLowerCase() === host.toLowerCase();
}

/**
 * 取得依頼の検証
 */
export function parseFetchLatestCsvRequest(message: unknown): FetchLatestCsvRequest | null {
  if (typeof message !== 'object' || message === null) {
    return null;
  }

  const { type, kinds } = message as { readonly type?: unknown; readonly kinds?: unknown };
  if (type !== 'fetchLatestCsv') {
    return null;
  }
  if (!Array.isArray(kinds) || kinds.length === 0) {
    return null;
  }
  if (!kinds.every((kind) => isCsvDownloadType(kind))) {
    return null;
  }

  return { type: 'fetchLatestCsv', kinds: kinds as readonly CsvDownloadType[] };
}

function isCsvDownloadType(value: unknown): value is CsvDownloadType {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(CSV_DOWNLOAD_CONFIGS, value);
}

/**
 * 外部ページ(shoken-webapp)への応答
 */
export class ExternalRequestHandler {
  private readonly downloadRunner: DownloadStepExecutor;
  private readonly allowedOrigins?: readonly string[];
  private readonly loginWaitTimeoutMs: number;
  private readonly loginPollIntervalMs: number;
  private readonly loginStateQueryTimeoutMs: number;
  private readonly tabLoadTimeoutMs: number;
  private readonly interceptTimeoutMs: number;

  /** 実行中の取得と合流した依頼先（同時に複数の取得が走るとタブの操作が混ざるため1つにまとめる） */
  private active: ActiveFetch | null = null;

  constructor(config: ExternalRequestHandlerConfig) {
    this.downloadRunner = config.downloadRunner;
    this.allowedOrigins = config.allowedOrigins;
    this.loginWaitTimeoutMs = config.loginWaitTimeoutMs ?? DEFAULT_LOGIN_WAIT_TIMEOUT_MS;
    this.loginPollIntervalMs = config.loginPollIntervalMs ?? DEFAULT_LOGIN_POLL_INTERVAL_MS;
    this.loginStateQueryTimeoutMs = config.loginStateQueryTimeoutMs ?? DEFAULT_LOGIN_STATE_QUERY_TIMEOUT_MS;
    this.tabLoadTimeoutMs = config.tabLoadTimeoutMs ?? DEFAULT_TAB_LOAD_TIMEOUT_MS;
    this.interceptTimeoutMs = config.interceptTimeoutMs ?? 30_000;
  }

  /**
   * 外部ページからの接続を処理する
   */
  handleConnection(port: chrome.runtime.Port): void {
    const origin = this.getSenderOrigin(port.sender);
    if (!this.isAllowedOrigin(origin)) {
      port.postMessage(errorResponse('接続元のオリジンが許可されていません'));
      port.disconnect();
      return;
    }

    port.onMessage.addListener((message: unknown) => {
      void this.handleRequest(port, message);
    });
  }

  /**
   * 依頼の検証と取得の実行
   *
   * 実行中に新しい依頼が来たらエラーにせず、実行中の取得に合流させる。
   * 種類が違う依頼は、合流後に足りない種類だけ同じ取得の中で続けて取る。
   * 最初に頼んだ画面が閉じても取得は最後まで続け、残った合流先に結果を返す。
   */
  private async handleRequest(port: chrome.runtime.Port, message: unknown): Promise<void> {
    const request = parseFetchLatestCsvRequest(message);
    if (!request) {
      port.postMessage(errorResponse('取得依頼の形式が正しくありません'));
      return;
    }

    if (this.active) {
      this.joinActiveFetch(port, request.kinds);
      return;
    }

    const session: ActiveFetch = {
      kinds: [...request.kinds] as CsvDownloadType[],
      subscribers: [{ port, kinds: [...request.kinds] as CsvDownloadType[] }],
      loginWaitSent: false,
      loginDone: false,
    };
    this.active = session;
    this.trackDisconnect(session, port);

    let createdTabId: number | undefined;
    const finishedSubscribers = async (
      send: (subscriber: { port: chrome.runtime.Port; kinds: CsvDownloadType[] }) => void
    ): Promise<void> => {
      const targets = [...session.subscribers];
      this.active = null;
      for (const subscriber of targets) {
        try {
          send(subscriber);
        } catch {
          // 閉じた画面への送信は無視する
        }
      }
      if (createdTabId !== undefined) {
        await chrome.tabs.remove(createdTabId).catch(() => undefined);
      }
      const seenTabIds = new Set<number>();
      for (const subscriber of targets) {
        const tabId = subscriber.port.sender?.tab?.id;
        if (tabId === undefined || seenTabIds.has(tabId)) {
          continue;
        }
        seenTabIds.add(tabId);
        await this.focusTab(subscriber.port.sender?.tab as chrome.tabs.Tab).catch(() => undefined);
      }
    };

    try {
      const result = await this.fetchLatestCsvJoined(
        session,
        (progress) => {
          if (progress.state === 'login-wait') {
            session.loginWaitSent = true;
          }
          this.broadcastProgress(session, progress);
        },
        (tabId) => {
          createdTabId = tabId;
        }
      );
      await finishedSubscribers((subscriber) => {
        subscriber.port.postMessage(this.resultFor(subscriber.kinds, result));
      });
    } catch {
      const fallback = errorResponse('CSVの取得中に予期しないエラーが発生しました');
      await finishedSubscribers((subscriber) => {
        subscriber.port.postMessage(fallback);
      });
    }
  }

  /**
   * 実行中の取得に新しい依頼を合流させる
   *
   * 足りない種類は同じ取得の中で続けて取るため、種類の一覧へ足す。
   * 同じ接続からの依頼も依頼ごとに分けて受け、結果は依頼ごとに返す。
   * ログイン待ちの途中の合流には、待ち状態をその場で送る。
   */
  private joinActiveFetch(port: chrome.runtime.Port, kinds: readonly CsvDownloadType[]): void {
    const session = this.active;
    if (!session) {
      return;
    }
    if (!session.subscribers.some((subscriber) => subscriber.port === port)) {
      this.trackDisconnect(session, port);
    }
    session.subscribers.push({ port, kinds: [...kinds] });
    for (const kind of kinds) {
      if (!session.kinds.includes(kind)) {
        session.kinds.push(kind);
      }
    }
    if (session.loginWaitSent && !session.loginDone) {
      try {
        port.postMessage({ type: 'progress', state: 'login-wait' });
      } catch {
        this.removeSubscriber(session, port);
      }
    }
  }

  /**
   * 画面が閉じても取得を続けるため、閉じた合流先への送信だけやめる
   */
  private trackDisconnect(session: ActiveFetch, port: chrome.runtime.Port): void {
    port.onDisconnect.addListener(() => {
      this.removeSubscriber(session, port);
    });
  }

  /**
   * 合流先の登録をすべて外す（同じ接続の複数の依頼もまとめて外す）
   */
  private removeSubscriber(session: ActiveFetch, port: chrome.runtime.Port): void {
    for (let index = session.subscribers.length - 1; index >= 0; index -= 1) {
      if (session.subscribers[index].port === port) {
        session.subscribers.splice(index, 1);
      }
    }
  }

  /**
   * 進み具合を合流先へ配る（頼んだ種類だけ・ログイン待ちは全員へ、同じ接続には1回だけ送る）
   */
  private broadcastProgress(session: ActiveFetch, progress: FetchLatestCsvProgress): void {
    const targets = new Set<chrome.runtime.Port>();
    for (const subscriber of session.subscribers) {
      if (progress.state !== 'login-wait' && progress.kind !== undefined && !subscriber.kinds.includes(progress.kind)) {
        continue;
      }
      targets.add(subscriber.port);
    }
    for (const port of targets) {
      try {
        port.postMessage(progress);
      } catch {
        this.removeSubscriber(session, port);
      }
    }
  }

  /**
   * 合流先ごとに頼んだ種類だけ結果を絞る（所要時間は全体の内訳としてそのまま返す）
   */
  private resultFor(
    kinds: readonly CsvDownloadType[],
    result: FetchLatestCsvResult
  ): FetchLatestCsvResult {
    return {
      type: 'result',
      csvs: result.csvs.filter((csv) => kinds.includes(csv.kind)),
      failures: result.failures.filter((failure) => kinds.includes(failure.kind)),
      timings: result.timings,
    };
  }

  /**
   * 種類ごとの取得（合流した依頼の種類が増えたら同じ取得の中で続けて取る）
   */
  private async fetchLatestCsvJoined(
    session: { readonly kinds: CsvDownloadType[]; loginDone: boolean },
    notify: (progress: FetchLatestCsvProgress) => void,
    onTabCreated: (tabId: number) => void
  ): Promise<FetchLatestCsvResult> {
    const csvs: FetchedCsv[] = [];
    const failures: FetchLatestCsvFailure[] = [];
    const timings: FetchLatestCsvTiming[] = [];

    // どの段階に時間がかかっているかを画面から確認できるようにする
    const totalStart = Date.now();
    let stageStart = totalStart;
    const recordStage = (stage: string): void => {
      const now = Date.now();
      timings.push({ stage, durationMs: now - stageStart });
      stageStart = now;
    };
    const recordTotal = (): void => {
      timings.push({ stage: 'total', durationMs: Date.now() - totalStart });
    };

    const tabId = await this.ensureRakutenTab(onTabCreated);
    recordStage('tab-preparation');
    if (tabId === undefined) {
      recordTotal();
      console.table(timings.map(({ stage, durationMs }) => ({ stage, durationMs })));
      return {
        type: 'result',
        csvs,
        failures: [...session.kinds].map((kind) => ({ kind, reason: '楽天証券のタブを開けませんでした' })),
        timings,
      };
    }

    const loggedIn = await this.waitForLogin(tabId, notify);
    session.loginDone = true;
    recordStage('login-wait');
    if (!loggedIn) {
      recordTotal();
      console.table(timings.map(({ stage, durationMs }) => ({ stage, durationMs })));
      return {
        type: 'result',
        csvs,
        failures: [...session.kinds].map((kind) => ({ kind, reason: 'ログインが完了しませんでした' })),
        timings,
      };
    }

    for (let index = 0; index < session.kinds.length; index += 1) {
      const kind = session.kinds[index];
      notify({ type: 'progress', state: 'fetching', kind });
      const kindStart = Date.now();

      const outcome = await this.fetchKind(tabId, kind);
      timings.push({ stage: `fetch-${kind}`, durationMs: Date.now() - kindStart });
      timings.push(...outcome.stepTimings);

      if (outcome.success) {
        csvs.push(outcome.csv);
        notify({ type: 'progress', state: 'completed', kind });
      } else {
        failures.push({ kind, reason: outcome.reason, code: outcome.code });
        notify({ type: 'progress', state: 'failed', kind, reason: outcome.reason });
      }
    }

    recordTotal();
    console.table(timings.map(({ stage, durationMs }) => ({ stage, durationMs })));
    return { type: 'result', csvs, failures, timings };
  }

  /**
   * 1種類のCSVを取得する
   */
  private async fetchKind(
    tabId: number,
    kind: CsvDownloadType
  ): Promise<
    | { success: true; csv: FetchedCsv; stepTimings: FetchLatestCsvTiming[] }
    | { success: false; reason: string; code?: string; stepTimings: FetchLatestCsvTiming[] }
  > {
    const stepTimings: FetchLatestCsvTiming[] = [];
    // 種類ごとのステップの内訳を、どの段階に時間がかかるか分かる形で残す
    const reportStep: StepTimingReporter = ({ step, phase, durationMs }) => {
      const stage = phase === 'action' ? step : phase;
      stepTimings.push({ stage: `fetch-${kind}:${stage}`, durationMs });
    };

    return this.fetchKindIntercept(tabId, kind, stepTimings, reportStep);
  }

  private async fetchKindIntercept(
    tabId: number,
    kind: CsvDownloadType,
    stepTimings: FetchLatestCsvTiming[],
    reportStep: StepTimingReporter
  ): Promise<
    | { success: true; csv: FetchedCsv; stepTimings: FetchLatestCsvTiming[] }
    | { success: false; reason: string; code?: string; stepTimings: FetchLatestCsvTiming[] }
  > {
    const nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const resultPromise = this.waitForInterceptResult(nonce);

    let stepResult: DownloadResponse;
    try {
      stepResult = await this.downloadRunner.executeDownloadRequest(
        {
          action: 'download-csv-request',
          payload: {
            selectedOptions: [kind],
            tabId,
            interceptNonce: nonce,
          },
        },
        reportStep
      );
    } catch {
      this.cancelIntercept(tabId, nonce);
      return {
        success: false,
        reason: '横取りなし / method=不明 / status=なし / contentType=不明',
        stepTimings,
      };
    }

    if (!stepResult.success) {
      this.cancelIntercept(tabId, nonce);
      return {
        success: false,
        reason: this.getSafeInterceptReason(stepResult),
        stepTimings,
      };
    }

    this.startInterceptTimeout(nonce, this.interceptTimeoutMs);

    const intercepted = await resultPromise;
    if (!intercepted || !intercepted.success || !intercepted.content) {
      this.cancelIntercept(tabId, nonce);
      const reason =
        intercepted?.error ??
        '横取りなし / method=不明 / status=なし / contentType=不明';
      return { success: false, reason, stepTimings };
    }

    const content = intercepted.content;
    if (isHtmlResponse(content, intercepted.contentType)) {
      this.cancelIntercept(tabId, nonce);
      return {
        success: false,
        reason: `${intercepted.requestType ?? '横取りなし'} / method=${intercepted.method ?? '不明'} / status=${intercepted.status ?? 'なし'} / contentType=${intercepted.contentType ?? '不明'}`,
        stepTimings,
      };
    }

    this.cancelIntercept(tabId, nonce);
    return {
      success: true,
      csv: {
        kind,
        content,
        fetchedAt: new Date().toISOString(),
      },
      stepTimings,
    };
  }

  private getSafeInterceptReason(result: DownloadResponse): string {
    const reason = result.error ?? '';
    return reason.includes(' / method=') && reason.includes(' / status=')
      ? reason
      : '横取りなし / method=不明 / status=なし / contentType=不明';
  }

  private interceptResolvers = new Map<
    string,
    { readonly resolver: (result: DownloadResponse) => void; timer?: ReturnType<typeof setTimeout> }
  >();

  private waitForInterceptResult(nonce: string): Promise<DownloadResponse> {
    return new Promise<DownloadResponse>((resolve) => {
      this.interceptResolvers.set(nonce, {
        resolver: (result) => {
          const entry = this.interceptResolvers.get(nonce);
          if (entry?.timer) {
            clearTimeout(entry.timer);
          }
          this.interceptResolvers.delete(nonce);
          resolve(result);
        },
      });
    });
  }

  private startInterceptTimeout(nonce: string, timeoutMs: number): void {
    const entry = this.interceptResolvers.get(nonce);
    if (!entry || entry.timer) {
      return;
    }
    entry.timer = setTimeout(() => {
      this.interceptResolvers.delete(nonce);
      entry.resolver({ success: false, error: '横取りなし / method=不明 / status=なし / contentType=不明' });
    }, timeoutMs);
  }

  private cancelIntercept(tabId: number, nonce: string): void {
    const entry = this.interceptResolvers.get(nonce);
    if (entry) {
      if (entry.timer) {
        clearTimeout(entry.timer);
      }
      this.interceptResolvers.delete(nonce);
    }
    try {
      chrome.tabs.sendMessage(
        tabId,
        { action: 'disarm-csv-intercept', payload: { nonce } },
        () => {
          void chrome.runtime.lastError;
        }
      );
    } catch {
      // ignore
    }
  }

  public resolveIntercept(payload: CsvInterceptResultMessage['payload']): void {
    const entry = this.interceptResolvers.get(payload.nonce);
    if (!entry) {
      return;
    }
    if (entry.timer) {
      clearTimeout(entry.timer);
    }
    this.interceptResolvers.delete(payload.nonce);
    entry.resolver({
      success: payload.ok === true && typeof payload.content === 'string',
      content: payload.content,
      contentType: payload.contentType,
      status: payload.status,
      requestType: payload.requestType,
      method: payload.method,
      error: payload.error,
    });
  }

  /**
   * ログイン完了を待つ
   *
   * コンテンツスクリプトが応答しない場合は判断できないものとして扱い、
   * ログイン画面を開いて読み込み直してから判定し直す
   */
  private async waitForLogin(
    tabId: number,
    notify: (progress: FetchLatestCsvProgress) => void
  ): Promise<boolean> {
    const deadline = Date.now() + this.loginWaitTimeoutMs;
    let loginPageOpened = false;
    let notified = false;

    while (Date.now() < deadline) {
      const loggedIn = await this.getLoginState(tabId);
      if (loggedIn === true) {
        return true;
      }

      if (loggedIn === false && !notified) {
        notify({ type: 'progress', state: 'login-wait' });
        notified = true;
      }

      if (!loginPageOpened) {
        await openTab(RakutenUtils.BASE_URL, tabId);
        loginPageOpened = true;
      }

      await sleep(this.loginPollIntervalMs);
    }
    return false;
  }

  /**
   * ログイン状態の確認
   *
   * コンテンツスクリプトが応答しない場合は判定できないものとして undefined を返す
   */
  private async getLoginState(tabId: number): Promise<boolean | undefined> {
    const response = await this.sendToContentScript(tabId, { action: 'check-login-state' });
    if (!isLoginStateResponse(response)) {
      return undefined;
    }
    return response.loggedIn === true;
  }

  /**
   * 楽天証券のタブを用意する
   */
  private async ensureRakutenTab(onTabCreated: (tabId: number) => void): Promise<number | undefined> {
    const existing = await this.findRakutenTab();
    if (existing?.id !== undefined) {
      await this.focusTab(existing);
      return existing.id;
    }

    const tab = await openTab(RakutenUtils.BASE_URL);
    if (tab?.id === undefined) {
      return undefined;
    }

    onTabCreated(tab.id);
    await this.waitForTabLoad(tab.id);
    return tab.id;
  }

  private async findRakutenTab(): Promise<chrome.tabs.Tab | undefined> {
    const tabs = await chrome.tabs.query({ url: '*://*.rakuten-sec.co.jp/*' });
    const tab = tabs.find((candidate) => candidate.active) ?? tabs[0];
    return tab;
  }

  private async focusTab(tab: chrome.tabs.Tab): Promise<void> {
    try {
      if (tab.id !== undefined) {
        await chrome.tabs.update(tab.id, { active: true });
      }
    } finally {
      if (tab.windowId !== undefined) {
        await chrome.windows.update(tab.windowId, { focused: true });
      }
    }
  }

  /**
   * タブの読み込み完了を待つ
   */
  private waitForTabLoad(tabId: number): Promise<void> {
    return waitForTabComplete(tabId, this.tabLoadTimeoutMs);
  }

  /**
   * コンテンツスクリプトへメッセージを送る
   *
   * ログイン画面からの戻りなどで content script が入れ替わる最中は、
   * 応答もエラーも届かず待ち続けることがある。上限で区切って不明扱いにし、
   * 次の確認へ進む（上限自体はログイン待ちの全体期限とは別）。
   */
  private sendToContentScript(tabId: number, message: ChromeMessage): Promise<unknown> {
    return sendTabMessageWithTimeout(
      tabId,
      message,
      this.loginStateQueryTimeoutMs,
      'コンテンツスクリプトの応答がありません',
      (response, lastError) => (lastError ? undefined : response),
      undefined
    );
  }

  private isAllowedOrigin(origin: string): boolean {
    return isAllowedOrigin(origin, this.allowedOrigins ?? readAllowedOrigins());
  }

  private getSenderOrigin(sender: chrome.runtime.MessageSender | undefined): string {
    if (sender?.origin) {
      return sender.origin;
    }
    if (sender?.url) {
      try {
        return new URL(sender.url).origin;
      } catch {
        return '';
      }
    }
    return '';
  }
}

function isLoginStateResponse(response: unknown): response is LoginStateResponse {
  return (
    typeof response === 'object' &&
    response !== null &&
    typeof (response as LoginStateResponse).success === 'boolean'
  );
}

function openTab(url: string, tabId?: number): Promise<chrome.tabs.Tab | undefined> {
  return new Promise((resolve) => {
    const done = (tab?: chrome.tabs.Tab): void => {
      // lastError を読むことで未処理エラーの警告を避ける
      void chrome.runtime.lastError;
      resolve(tab);
    };
    if (tabId === undefined) {
      chrome.tabs.create({ url, active: true }, done);
    } else {
      chrome.tabs.update(tabId, { url }, done);
    }
  });
}

function errorResponse(error: string): ExternalErrorResponse {
  return { type: 'error', error };
}
