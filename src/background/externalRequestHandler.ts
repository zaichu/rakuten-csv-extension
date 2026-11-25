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

/** 中止を画面へ伝える文言 */
const FETCH_CANCELLED_MESSAGE = '取得を中止しました';

class FetchCancelledError extends Error {
  constructor() {
    super(FETCH_CANCELLED_MESSAGE);
    this.name = 'FetchCancelledError';
  }
}

/**
 * 実行中の取得（単一セッション。中止できる）
 */
interface ActiveFetch {
  readonly port: chrome.runtime.Port;
  readonly kinds: readonly CsvDownloadType[];
  cancelled: boolean;
  readonly notifyCancel: () => void;
  readonly cancelledPromise: Promise<void>;
  createdTabId?: number;
  rakutenTabId?: number;
  disconnectListener?: () => void;
  tabRemovedListener?: (tabId: number) => void;
  /** 実行中のダウンロード手順。新しい依頼はこの終了を待ってから始める（同じタブの操作が混ざらないように） */
  inflightDownload: Promise<unknown> | null;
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

  /** 実行中の取得（同時に1件だけ。新しい依頼は前の取得を中止してやり直す） */
  private active: ActiveFetch | null = null;
  /** 中止された取得の未完了のダウンロード手順。次の取得はこの終了を待ってから始める */
  private draining: Promise<unknown> | null = null;
  /** 依頼の通し番号。待ちのあいだに新しい依頼が来たら、古い待ちは中止する */
  private requestSerial = 0;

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
   * 実行中に新しい依頼が来たら、前の取得を中止して新しい取得として最初から行う
   * （キャンセル → やり直し）。合流はしない。
   */
  private async handleRequest(port: chrome.runtime.Port, message: unknown): Promise<void> {
    const request = parseFetchLatestCsvRequest(message);
    if (!request) {
      port.postMessage(errorResponse('取得依頼の形式が正しくありません'));
      return;
    }

    if (this.active) {
      this.abortActiveForNewRequest();
      // 中止したあと、新しい依頼として最初から行うため、そのまま下へ進む
    }

    const ticket = ++this.requestSerial;

    // 前の手順の終了を待つ（同じタブの操作が混ざらないように）
    const inflight = this.draining;
    if (inflight) {
      // 待ちのあいだの切断を見逃さないよう、先に監視を付ける
      let disconnected = false;
      const onDisconnect = (): void => {
        disconnected = true;
      };
      port.onDisconnect.addListener(onDisconnect);
      await inflight.then(
        () => undefined,
        () => undefined
      );
      try {
        port.onDisconnect.removeListener?.(onDisconnect);
      } catch {
        // ignore
      }
      if (disconnected) {
        // 待っているあいだに依頼元が閉じたので、取得を始めない
        return;
      }
      if (ticket !== this.requestSerial) {
        // 待ちのあいだにより新しい依頼が来たので、こちらは中止する
        try {
          port.postMessage(errorResponse(FETCH_CANCELLED_MESSAGE));
        } catch {
          // 閉じた画面への送信は無視する
        }
        return;
      }
      this.draining = null;
    }

    const session = this.createSession(port, request.kinds);
    this.active = session;
    this.attachDisconnect(session, port);

    try {
      const result = await this.fetchLatestCsv(
        session,
        (progress) => {
          try {
            port.postMessage(progress);
          } catch {
            // 閉じた画面への送信は無視する（切断検知が中止する）
          }
        },
        (tabId) => {
          session.createdTabId = tabId;
          if (session.cancelled || this.active !== session) {
            // 中止後に届いた作成応答は監視を登録しない。他の取得が選び終わって
            // 別のタブを使っている場合だけ閉じる（選び途中の取得がこのタブを
            // 使うかもしれないあいだは閉じない）。
            const current = this.active;
            if (current == null || (current.rakutenTabId !== undefined && current.rakutenTabId !== tabId)) {
              void chrome.tabs.remove(tabId).catch(() => undefined);
            }
            return;
          }
          // タブIDが判明した時点で監視を始める（読み込み中の閉鎖も見逃さない）
          this.watchRakutenTab(session, tabId);
        }
      );
      if (this.active !== session) {
        return;
      }
      this.active = null;
      this.detachSessionListeners(session);
      try {
        port.postMessage(result);
      } catch {
        // 閉じた画面への送信は無視する
      }
      if (session.createdTabId !== undefined) {
        await chrome.tabs.remove(session.createdTabId).catch(() => undefined);
      }
      await this.focusTab(port.sender?.tab as chrome.tabs.Tab).catch(() => undefined);
    } catch (error) {
      if (error instanceof FetchCancelledError) {
        await this.finishCancelled(session, port);
        return;
      }
      if (this.active !== session) {
        return;
      }
      this.active = null;
      this.detachSessionListeners(session);
      const fallback = errorResponse('CSVの取得中に予期しないエラーが発生しました');
      try {
        port.postMessage(fallback);
      } catch {
        // 閉じた画面への送信は無視する
      }
      if (session.createdTabId !== undefined) {
        await chrome.tabs.remove(session.createdTabId).catch(() => undefined);
      }
      await this.focusTab(port.sender?.tab as chrome.tabs.Tab).catch(() => undefined);
    }
  }

  /**
   * 実行中の取得を中止する（新しい依頼が来たとき用）
   *
   * 残っている接続先へ中止をすぐ返し、開いたタブを閉じ、状態を空ける。
   * 前の実行のタブ操作の終了は draining に残し、新しい依頼の開始は
   * handleRequest の待ちでそろえる（同じタブの操作が混ざらないように）。
   * 中止された側の非同期の流れは競合で抜け、後始末だけして何も送らない。
   */
  private abortActiveForNewRequest(): void {
    const previous = this.active;
    if (!previous) {
      return;
    }
    this.active = null;
    this.abortSession(previous);
    this.detachSessionListeners(previous);
    try {
      previous.port.postMessage(errorResponse(FETCH_CANCELLED_MESSAGE));
    } catch {
      // 閉じた画面への送信は無視する
    }
    const tabId = previous.createdTabId;
    if (tabId !== undefined) {
      void chrome.tabs.remove(tabId).catch(() => undefined);
    }
  }

  /**
   * 実行中の取得を止める（3つのきっかけの共通処理）
   *
   * 未完了のダウンロード手順は draining に残し、次の取得はその終了を
   * 待ってから始める。切断・タブ終了の場合もここで残すため、切断後の
   * 再依頼も前の手順と混ざらない。
   */
  private abortSession(session: ActiveFetch): void {
    session.cancelled = true;
    session.notifyCancel();
    const inflight = session.inflightDownload;
    if (inflight) {
      this.draining = inflight;
    }
  }

  /**
   * 中止された取得の後始末（中止を検知した側の流れ用）
   *
   * 新しい依頼に置き換えられた場合は何もしない
   * （中止通知と開いたタブの始末は abortActiveForNewRequest が引き受ける）。
   * それ以外は状態を空け、開いたタブを閉じ、残っている接続先へ中止を返す。
   */
  private async finishCancelled(session: ActiveFetch, port: chrome.runtime.Port): Promise<void> {
    if (this.active !== session) {
      return;
    }
    this.active = null;
    this.detachSessionListeners(session);
    try {
      port.postMessage(errorResponse(FETCH_CANCELLED_MESSAGE));
    } catch {
      // 閉じた画面への送信は無視する
    }
    if (session.createdTabId !== undefined) {
      await chrome.tabs.remove(session.createdTabId).catch(() => undefined);
    }
    await this.focusTab(port.sender?.tab as chrome.tabs.Tab).catch(() => undefined);
  }

  private createSession(port: chrome.runtime.Port, kinds: readonly CsvDownloadType[]): ActiveFetch {
    let notifyCancel!: () => void;
    const cancelledPromise = new Promise<void>((resolve) => {
      notifyCancel = resolve;
    });
    return {
      port,
      kinds: [...kinds],
      cancelled: false,
      notifyCancel,
      cancelledPromise,
      inflightDownload: null,
    };
  }

  private throwIfCancelled(session: ActiveFetch): void {
    if (session.cancelled) {
      throw new FetchCancelledError();
    }
  }

  /**
   * 待ちを中止できる形で競わせる（ログイン待ち・タブの読み込み・横取りの待ちをすぐ抜ける）
   */
  private raceWithCancel<T>(session: ActiveFetch, task: Promise<T>): Promise<T> {
    if (session.cancelled) {
      return Promise.reject(new FetchCancelledError());
    }
    return Promise.race([
      task,
      session.cancelledPromise.then((): T => {
        throw new FetchCancelledError();
      }),
    ]);
  }

  /**
   * 依頼した画面が閉じたり読み直したりしたら取得を中止する
   */
  private attachDisconnect(session: ActiveFetch, port: chrome.runtime.Port): void {
    const listener = (): void => {
      this.abortSession(session);
    };
    session.disconnectListener = listener;
    port.onDisconnect.addListener(listener);
  }

  /**
   * 楽天証券のタブが閉じられたら取得を中止する
   *
   * 新しく開いたタブはIDが判明した時点で登録済みのため、
   * ここでは既存タブを使い回す場合だけ登録する。
   */
  private watchExistingTab(session: ActiveFetch, tabId: number): void {
    if (session.tabRemovedListener !== undefined) {
      return;
    }
    this.watchRakutenTab(session, tabId);
  }

  private watchRakutenTab(session: ActiveFetch, tabId: number): void {
    session.rakutenTabId = tabId;
    const listener = (removedTabId: number): void => {
      if (removedTabId === tabId) {
        this.abortSession(session);
      }
    };
    session.tabRemovedListener = listener;
    chrome.tabs.onRemoved.addListener(listener);
  }

  private detachSessionListeners(session: ActiveFetch): void {
    if (session.disconnectListener) {
      try {
        session.port.onDisconnect.removeListener?.(session.disconnectListener);
      } catch {
        // ignore
      }
      session.disconnectListener = undefined;
    }
    if (session.tabRemovedListener) {
      try {
        chrome.tabs.onRemoved.removeListener(session.tabRemovedListener);
      } catch {
        // ignore
      }
      session.tabRemovedListener = undefined;
    }
  }

  /**
   * 種類ごとの取得（中止されたら待ちをすぐ抜けて FetchCancelledError を投げる）
   */
  private async fetchLatestCsv(
    session: ActiveFetch,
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

    const tabId = await this.raceWithCancel(session, this.ensureRakutenTab(onTabCreated));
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

    this.watchExistingTab(session, tabId);
    this.throwIfCancelled(session);

    const loggedIn = await this.waitForLogin(tabId, notify, session);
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
      this.throwIfCancelled(session);
      const kind = session.kinds[index];
      notify({ type: 'progress', state: 'fetching', kind });
      const kindStart = Date.now();

      const outcome = await this.fetchKind(tabId, kind, session);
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
    kind: CsvDownloadType,
    session: ActiveFetch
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

    return this.fetchKindIntercept(tabId, kind, stepTimings, reportStep, session);
  }

  private async fetchKindIntercept(
    tabId: number,
    kind: CsvDownloadType,
    stepTimings: FetchLatestCsvTiming[],
    reportStep: StepTimingReporter,
    session: ActiveFetch
  ): Promise<
    | { success: true; csv: FetchedCsv; stepTimings: FetchLatestCsvTiming[] }
    | { success: false; reason: string; code?: string; stepTimings: FetchLatestCsvTiming[] }
  > {
    const nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const resultPromise = this.waitForInterceptResult(nonce);

    let stepResult: DownloadResponse;
    // 新しい依頼はこの手順の終了を待ってから始めるため、実行中の手順を覚えておく
    const pending = this.downloadRunner.executeDownloadRequest(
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
    session.inflightDownload = pending;
    try {
      stepResult = await this.raceWithCancel(session, pending);
    } catch (error) {
      this.cancelIntercept(tabId, nonce);
      if (error instanceof FetchCancelledError) {
        throw error;
      }
      return {
        success: false,
        reason: '横取りなし / method=不明 / status=なし / contentType=不明',
        stepTimings,
      };
    } finally {
      if (session.inflightDownload === pending) {
        session.inflightDownload = null;
      }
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

    let intercepted: DownloadResponse;
    try {
      intercepted = await this.raceWithCancel(session, resultPromise);
    } catch (error) {
      this.cancelIntercept(tabId, nonce);
      throw error;
    }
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
    notify: (progress: FetchLatestCsvProgress) => void,
    session: ActiveFetch
  ): Promise<boolean> {
    const deadline = Date.now() + this.loginWaitTimeoutMs;
    let loginPageOpened = false;
    let notified = false;

    while (Date.now() < deadline) {
      this.throwIfCancelled(session);
      const loggedIn = await this.raceWithCancel(session, this.getLoginState(tabId));
      if (loggedIn === true) {
        return true;
      }

      if (loggedIn === false && !notified) {
        notify({ type: 'progress', state: 'login-wait' });
        notified = true;
      }

      if (!loginPageOpened) {
        await this.raceWithCancel(session, openTab(RakutenUtils.BASE_URL, tabId));
        loginPageOpened = true;
      }

      await this.raceWithCancel(session, sleep(this.loginPollIntervalMs));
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
