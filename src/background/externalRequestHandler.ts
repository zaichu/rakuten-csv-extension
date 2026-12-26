/**
 * 外部ページ(shoken-webapp)からのCSV取得依頼を処理する
 *
 * 画面へ返すのはCSVの本文だけで、氏名や口座番号などの個人情報は含めない
 */

import type {
  CheckCsvDownloadStepInstruction,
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
import { RakutenUtils, sleep, waitForTabComplete, sendTabMessageWithTimeout, isHtmlResponse, toActionableErrorMessage } from '../utils';
import type { DownloadStepExecutor, StepTimingReporter } from './downloadStepExecutor';
import { raceWithAbort } from './raceWithAbort';

export interface ExternalRequestHandlerConfig {
  /** CSVダウンロード手順の実行（DownloadStepExecutorそのもの） */
  readonly downloadRunner: DownloadStepExecutor;
  /** ポップアップからの取得が使っているタブか */
  readonly isTabBusy?: (tabId: number) => boolean;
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

function matchesCsvKind(content: string, kind: CsvDownloadType): boolean {
  const body = content.trimStart();
  if (body.startsWith('{') || body.startsWith('[')) return false;

  // 証券Webと同じく、集計や表題が先にある形式では先頭10行から見出しを探す。
  for (const line of body.split(/\r?\n/, 10)) {
    const fields = line.match(/"(?:[^"]|"")*"|[^",]+/g) ?? [];
    const columns = fields.map(field => field.replace(/^"(.*)"$/, '$1').trim());
    const matches = Object.values(CSV_DOWNLOAD_CONFIGS).filter(config =>
      config.headers.some(header => header.every(column => columns.includes(column)))
    );
    if (matches.length > 0) {
      return matches.length === 1 && matches[0] === CSV_DOWNLOAD_CONFIGS[kind];
    }
  }
  return false;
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
  readonly executionId: string;
  readonly abortController: AbortController;
  createdTabId?: number;
  rakutenTabId?: number;
  disconnectListener?: () => void;
  tabRemovedListener?: (tabId: number) => void;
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
  private readonly isTabBusy: (tabId: number) => boolean;
  private readonly allowedOrigins?: readonly string[];
  private readonly loginWaitTimeoutMs: number;
  private readonly loginPollIntervalMs: number;
  private readonly loginStateQueryTimeoutMs: number;
  private readonly tabLoadTimeoutMs: number;
  private readonly interceptTimeoutMs: number;

  /** 実行中の取得（同時に1件だけ。新しい依頼は前の取得を中止してやり直す） */
  private active: ActiveFetch | null = null;
  /** 前の取得が開いたタブの後片付け。閉じる途中のタブを次の取得が選ばないよう、終わるまで待つ */
  private closing: Promise<void> = Promise.resolve();

  constructor(config: ExternalRequestHandlerConfig) {
    this.downloadRunner = config.downloadRunner;
    this.isTabBusy = config.isTabBusy ?? (() => false);
    this.allowedOrigins = config.allowedOrigins;
    this.loginWaitTimeoutMs = config.loginWaitTimeoutMs ?? DEFAULT_LOGIN_WAIT_TIMEOUT_MS;
    this.loginPollIntervalMs = config.loginPollIntervalMs ?? DEFAULT_LOGIN_POLL_INTERVAL_MS;
    this.loginStateQueryTimeoutMs = config.loginStateQueryTimeoutMs ?? DEFAULT_LOGIN_STATE_QUERY_TIMEOUT_MS;
    this.tabLoadTimeoutMs = config.tabLoadTimeoutMs ?? DEFAULT_TAB_LOAD_TIMEOUT_MS;
    this.interceptTimeoutMs = config.interceptTimeoutMs ?? 30_000;
  }

  isUsingTab(tabId: number): boolean {
    return this.active?.rakutenTabId === tabId;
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
          if (session.abortController.signal.aborted || this.active !== session) {
            // 中止後に届いた作成応答は監視を登録しない。他の取得が選び終わって
            // 別のタブを使っている場合だけ閉じる（選び途中の取得がこのタブを
            // 使うかもしれないあいだは閉じない）。
            const current = this.active;
            if (current == null || (current.rakutenTabId !== undefined && current.rakutenTabId !== tabId)) {
              void this.closeCreatedTab(tabId);
            }
            return;
          }
          // タブIDが判明した時点で監視を始める（読み込み中の閉鎖も見逃さない）
          this.watchRakutenTab(session, tabId);
        }
      );
      await this.finishActiveSession(session, port, result);
    } catch (error) {
      if (error instanceof FetchCancelledError) {
        await this.finishCancelled(session, port);
        return;
      }
      await this.finishActiveSession(session, port, errorResponse('CSVの取得中に予期しないエラーが発生しました'));
    }
  }

  /**
   * 実行中の取得を中止する（新しい依頼が来たとき用）
   *
   * 残っている接続先へ中止をすぐ返し、開いたタブを閉じ、状態を空ける。
   * 中止信号を実行側とコンテンツスクリプトへ伝え、新しい依頼を開始する。
   * 中止された側は後始末だけを行い、結果を返さない。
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
      void this.closeCreatedTab(tabId);
    }
  }

  /** 取得用に開いたタブを閉じる。楽天証券以外へ移ったタブは、別の用途に使われているので残す */
  private closeCreatedTab(tabId: number): Promise<unknown> {
    const close = async (): Promise<void> => {
      try {
        if (isRakutenTab(await chrome.tabs.get(tabId))) {
          await chrome.tabs.remove(tabId);
        }
      } catch {
        // 既に閉じられたタブは無視する
      }
    };
    this.closing = Promise.all([this.closing, close()]).then(() => undefined);
    return this.closing;
  }

  /**
   * 実行中の取得を止める（3つのきっかけの共通処理）
   *
   * 実行中のタブ操作へ中止を伝え、新しい依頼の開始を妨げない。
   */
  private abortSession(session: ActiveFetch): void {
    session.abortController.abort();
    if (session.rakutenTabId !== undefined) {
      chrome.tabs.sendMessage(session.rakutenTabId, {
        action: 'cancel-csv-download',
        payload: { executionId: session.executionId },
      }, () => {
        void chrome.runtime.lastError;
      });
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
    await this.finishActiveSession(session, port, errorResponse(FETCH_CANCELLED_MESSAGE));
  }

  private async finishActiveSession(
    session: ActiveFetch,
    port: chrome.runtime.Port,
    message: FetchLatestCsvResult | ExternalErrorResponse
  ): Promise<void> {
    if (this.active !== session) {
      return;
    }
    this.active = null;
    this.detachSessionListeners(session);
    try {
      port.postMessage(message);
    } catch {
      // 閉じた画面への送信は無視する
    }
    if (session.createdTabId !== undefined) {
      await this.closeCreatedTab(session.createdTabId);
    }
    await this.focusTab(port.sender?.tab as chrome.tabs.Tab).catch(() => undefined);
  }

  private createSession(port: chrome.runtime.Port, kinds: readonly CsvDownloadType[]): ActiveFetch {
    return {
      port,
      kinds: [...kinds],
      executionId: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      abortController: new AbortController(),
    };
  }

  private throwIfCancelled(session: ActiveFetch): void {
    if (session.abortController.signal.aborted) {
      throw new FetchCancelledError();
    }
  }

  /**
   * 待ちを中止できる形で競わせる（ログイン待ち・タブの読み込み・横取りの待ちをすぐ抜ける）
   */
  private raceWithCancel<T>(session: ActiveFetch, task: Promise<T>): Promise<T> {
    return raceWithAbort(task, session.abortController.signal, () => new FetchCancelledError());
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

    const tabId = await this.raceWithCancel(session, this.ensureRakutenTab(session, onTabCreated));
    recordStage('tab-preparation');
    if (tabId === undefined) {
      recordTotal();
      console.table(timings.map(({ stage, durationMs }) => ({ stage, durationMs })));
      return {
        type: 'result',
        csvs,
        failures: [...session.kinds].map((kind) => ({ kind, reason: toActionableErrorMessage('楽天証券のタブを開けませんでした'), code: 'tab-open-failed' })),
        timings,
      };
    }

    this.throwIfCancelled(session);
    if (this.isTabBusy(tabId)) {
      return {
        type: 'result',
        csvs,
        failures: session.kinds.map((kind) => ({ kind, reason: toActionableErrorMessage(undefined, 'already-running'), code: 'already-running' })),
        timings,
      };
    }
    this.watchExistingTab(session, tabId);

    const loggedIn = await this.waitForLogin(tabId, notify, session);
    recordStage('login-wait');
    if (!loggedIn) {
      recordTotal();
      console.table(timings.map(({ stage, durationMs }) => ({ stage, durationMs })));
      return {
        type: 'result',
        csvs,
        failures: [...session.kinds].map((kind) => ({ kind, reason: toActionableErrorMessage('ログインが完了しませんでした'), code: 'login-required' })),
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
        if (outcome.code === 'login-required') {
          for (const rest of session.kinds.slice(index + 1)) {
            failures.push({ kind: rest, reason: outcome.reason, code: outcome.code });
            notify({ type: 'progress', state: 'failed', kind: rest, reason: outcome.reason });
          }
          break;
        }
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

    try {
      let stepResult: DownloadResponse;
      try {
        const pending = this.downloadRunner.executeDownloadRequest(
          {
            action: 'download-csv-request',
            payload: {
              selectedOptions: [kind],
              tabId,
              interceptNonce: nonce,
              executionId: session.executionId,
            },
          },
          reportStep,
          session.abortController.signal
        );
        stepResult = await this.raceWithCancel(session, pending);
      } catch (error) {
        if (error instanceof FetchCancelledError) {
          throw error;
        }
        return {
          success: false,
          reason: toActionableErrorMessage('横取りなし / method=不明 / status=なし / contentType=不明'),
          code: 'intercept-missing',
          stepTimings,
        };
      }

      if (!stepResult.success) {
        return {
          success: false,
          reason: toActionableErrorMessage(stepResult.error, stepResult.code),
          code: stepResult.code,
          stepTimings,
        };
      }

      this.startInterceptTimeout(nonce, this.interceptTimeoutMs);

      const intercepted = await this.raceWithCancel(session, resultPromise);
      if (intercepted?.status === 401) {
        return {
          success: false,
          reason: toActionableErrorMessage(undefined, 'login-required'),
          code: 'login-required',
          stepTimings,
        };
      }
      if (!intercepted || !intercepted.success || !intercepted.content) {
        const raw =
          intercepted?.error ??
          '横取りなし / method=不明 / status=なし / contentType=不明';
        return { success: false, reason: toActionableErrorMessage(raw), code: 'intercept-missing', stepTimings };
      }

      const content = intercepted.content;
      if (isHtmlResponse(content, intercepted.contentType) || !matchesCsvKind(content, kind)) {
        return {
          success: false,
          reason: toActionableErrorMessage('横取りなし / method=不明 / status=なし / contentType=不明'),
          code: 'intercept-missing',
          stepTimings,
        };
      }

      return {
        success: true,
        csv: {
          kind,
          content,
          fetchedAt: new Date().toISOString(),
        },
        stepTimings,
      };
    } finally {
      this.cancelIntercept(tabId, nonce);
    }
  }

  private interceptResolvers = new Map<
    string,
    { readonly resolver: (result: DownloadResponse) => void; timer?: ReturnType<typeof setTimeout> }
  >();

  private waitForInterceptResult(nonce: string): Promise<DownloadResponse> {
    return new Promise<DownloadResponse>((resolve) => {
      this.interceptResolvers.set(nonce, { resolver: resolve });
    });
  }

  private releaseIntercept(nonce: string): { readonly resolver: (result: DownloadResponse) => void; timer?: ReturnType<typeof setTimeout> } | undefined {
    const entry = this.interceptResolvers.get(nonce);
    if (!entry) {
      return undefined;
    }
    if (entry.timer) {
      clearTimeout(entry.timer);
    }
    this.interceptResolvers.delete(nonce);
    return entry;
  }

  private startInterceptTimeout(nonce: string, timeoutMs: number): void {
    const entry = this.interceptResolvers.get(nonce);
    if (!entry || entry.timer) {
      return;
    }
    entry.timer = setTimeout(() => {
      this.releaseIntercept(nonce)?.resolver({ success: false, error: '横取りなし / method=不明 / status=なし / contentType=不明' });
    }, timeoutMs);
  }

  private cancelIntercept(tabId: number, nonce: string): void {
    this.releaseIntercept(nonce);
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
    const entry = this.releaseIntercept(payload.nonce);
    if (!entry) {
      return;
    }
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
        const tab = await this.raceWithCancel(session, chrome.tabs.get(tabId));
        if (!isRakutenTab(tab)) {
          session.createdTabId = undefined;
          throw new FetchCancelledError();
        }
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
  private async ensureRakutenTab(
    session: ActiveFetch,
    onTabCreated: (tabId: number) => void
  ): Promise<number | undefined> {
    await this.closing;
    const existing = await this.findRakutenTab(session.kinds);
    this.throwIfCancelled(session);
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

  private async findRakutenTab(kinds: readonly CsvDownloadType[]): Promise<chrome.tabs.Tab | undefined> {
    const tabs = await chrome.tabs.query({ url: RakutenUtils.TAB_URL_PATTERN });
    let candidates = tabs;
    if (tabs.length > 1) {
      const hasMenu = await Promise.all(tabs.map((tab) => this.hasDownloadMenu(tab, kinds[0])));
      const loggedIn = tabs.filter((_, index) => hasMenu[index]);
      candidates = loggedIn.length > 0 ? loggedIn : tabs;
    }
    return candidates.find((candidate) => candidate.active) ?? candidates[0];
  }

  /** 公開ページにもログイン画面の特徴はないため、取得対象のメニューの有無でログイン済みのタブを見分ける */
  private async hasDownloadMenu(tab: chrome.tabs.Tab, kind: CsvDownloadType): Promise<boolean> {
    if (tab.id === undefined) {
      return false;
    }
    const message: CheckCsvDownloadStepInstruction = {
      action: 'check-csv-download-step',
      payload: { step: 'navigate-to-page', selectors: CSV_DOWNLOAD_CONFIGS[kind].selectors },
    };
    const response = await this.sendToContentScript(tab.id, message);
    return (response as DownloadResponse | undefined)?.success === true;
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

function isRakutenTab({ url, pendingUrl }: chrome.tabs.Tab): boolean {
  return [url, pendingUrl].every((current) => !current || RakutenUtils.isRakutenSecurities(current));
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
