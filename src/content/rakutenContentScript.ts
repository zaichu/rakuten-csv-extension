import type {
  CheckCsvDownloadStepInstruction,
  CsvDownloadStepsInstruction,
  ContentScriptMessage,
  ContentScriptResponse,
  DownloadResponse,
  DownloadStepTiming,
  LoginStateResponse,
  PageReadyMessage,
  ChromeMessage,
  CsvDownloadStep,
  CsvDownloadType,
  CsvDownloadStepDefinition
} from '../types';
import { CSV_DOWNLOAD_STEP_DEFINITIONS } from '../types';
import {
  CSV_INTERCEPT_ARM_TYPE,
  CSV_INTERCEPT_ARMED_TYPE,
  CSV_INTERCEPT_DISARM_TYPE,
  CSV_INTERCEPT_RESULT_TYPE,
} from '../types/extension';
import { RakutenUtils, DomUtils, sleep, decodeCsvBytes, toActionableErrorCode, withTimeout } from '../utils';
import { validateCsvResponse } from '../utils/validateCsvResponse';
import type { InterceptResult } from './rakutenInterceptCsv';

function decodeInterceptedCsv(result: InterceptResult): string | undefined {
  if (!result.ok || !result.buffer) return undefined;
  try {
    return decodeCsvBytes(new Uint8Array(result.buffer));
  } catch {
    return undefined;
  }
}

async function saveCsv(result: InterceptResult, kind: CsvDownloadType, executionId?: string, signal?: AbortSignal): Promise<DownloadResponse> {
  const { buffer, filename, contentType, status } = result;
  const checked = validateCsvResponse({
    success: result.ok === true,
    content: decodeInterceptedCsv(result),
    contentType,
    status,
  }, kind);
  if (!checked.success) return { success: false, code: checked.code };
  if (
    !(buffer instanceof ArrayBuffer) || contentType?.toLowerCase().includes('json') ||
    (filename && !/\.csv$/i.test(filename))
  ) {
    return { success: false, code: 'intercept-missing' };
  }
  const active = executionId && await chrome.runtime.sendMessage({
    action: 'download-progress-request', payload: { executionId }
  }).catch(() => undefined);
  if (signal?.aborted) return { success: false, code: 'cancelled' };
  if (active?.success !== true) return { success: false, code: 'interrupted' };
  const anchor = document.createElement('a');
  anchor.download = filename || 'download.csv';
  anchor.href = URL.createObjectURL(new Blob([buffer], { type: 'text/csv' }));
  try {
    anchor.click();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(anchor.href), 0);
  }
  return { success: true };
}

/**
 * 楽天証券 CSV拡張機能のコンテンツスクリプト
 * シングルトンパターンで実装し、メッセージリスナーを管理
 */
class RakutenCsvExtension {
  private static instance: RakutenCsvExtension | null = null;
  // 送り直しをしない分、1回の試行で従来の合計（約15秒）まで待つ
  private readonly elementTimeout = 15000;
  private readonly elementPollInterval = 50;
  // documentの読み込みごとに作り直す識別子。backgroundが遷移前後の応答を見分けるために使う
  private readonly documentId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

  /** このページでログイン画面を検出済みか */
  private loginScreenDetected = false;
  /** パスキーボタンを押下済みか */
  private passkeyLoginClicked = false;
  private static readonly passkeyLoginButtonSelector = 'button#login-passkey';
  private readonly interceptListeners = new Map<string, (event: MessageEvent) => void>();
  private readonly downloadControllers = new Map<string, AbortController>();
  private readonly scheduledClicks = new Map<string, number>();

  private constructor() {
    this.initialize();
  }

  /**
   * シングルトンインスタンスを取得
   */
  static getInstance(): RakutenCsvExtension {
    if (!RakutenCsvExtension.instance) {
      RakutenCsvExtension.instance = new RakutenCsvExtension();
    }
    return RakutenCsvExtension.instance;
  }

  /**
   * 拡張機能の初期化
   */
  private initialize(): void {
    console.log('楽天証券CSV拡張機能を初期化中...');

    try {
      this.setupMessageListener();
      this.notifyPageReady();
      console.log('楽天証券CSV拡張機能の初期化が完了しました');
    } catch (error) {
      console.error('楽天証券CSV拡張機能の初期化に失敗:', error);
    }
  }

  /**
   * メッセージリスナーを設定
   */
  private setupMessageListener(): void {
    chrome.runtime.onMessage.addListener(
      (message: ContentScriptMessage, _sender, sendResponse) => {
        // 取得URLなどが記録されないよう action のみログに残す
        console.log('コンテンツスクリプトでメッセージを受信:', message.action);

        // メッセージを受け取った時点を計測の起点にする（サイト検証より前）
        const receivedAt = Date.now();

        // 非同期処理を適切に処理
        this.handleMessage(message, receivedAt)
          .then(response => {
            sendResponse(response);
          })
          .catch(error => {
            console.error('メッセージ処理でエラーが発生:', error);
            sendResponse({
              success: false,
              error: error instanceof Error ? error.message : 'メッセージ処理に失敗しました'
            });
          });

        // 非同期レスポンスを有効にする
        return true;
      }
    );
  }

  /**
   * メッセージを処理
   */
  private async handleMessage(
    message: ContentScriptMessage,
    receivedAt: number = Date.now()
  ): Promise<ContentScriptResponse> {
    switch (message.action) {
      case 'execute-csv-download-steps':
        {
          const executionId = message.payload.executionId;
          if (!executionId) {
            return this.handleCsvDownloadStepsExecution(message, receivedAt);
          }
          const controller = new AbortController();
          this.downloadControllers.set(executionId, controller);
          try {
            return await this.handleCsvDownloadStepsExecution(message, receivedAt, controller.signal);
          } finally {
            if (this.downloadControllers.get(executionId) === controller) {
              this.downloadControllers.delete(executionId);
            }
          }
        }

      case 'cancel-csv-download': {
        const { executionId } = message.payload;
        this.downloadControllers.get(executionId)?.abort();
        const timer = this.scheduledClicks.get(executionId);
        if (timer !== undefined) {
          window.clearTimeout(timer);
          this.scheduledClicks.delete(executionId);
        }
        return { success: true, message: 'cancelled' };
      }

      case 'check-csv-download-step':
        return this.checkCsvDownloadStep(message);

      case 'check-login-state':
        return this.handleCheckLoginState();

      case 'disarm-csv-intercept':
        this.disarmCsvIntercept(message.payload?.nonce);
        return { success: true, message: 'disarmed' };

      case 'extension-updated':
        this.handleExtensionUpdate();
        return { success: true, message: '拡張機能が更新されました' };

      case 'check-connection':
        return { success: true };

      default:
        return {
          success: false,
          error: `未対応のアクション: ${(message as ChromeMessage).action}`
        };
    }
  }

  private findMatchingElement(
    selectorGroup: string,
    requireInteractable: boolean
  ): { element: Element; selector: string } | null {
    const selectors = selectorGroup.split(',').map((s) => s.trim());
    for (const selector of selectors) {
      const element = requireInteractable
        ? Array.from(document.querySelectorAll(selector)).find(DomUtils.isElementInteractable)
        : document.querySelector(selector);
      if (element) {
        return { element, selector };
      }
    }
    return null;
  }

  private checkCsvDownloadStep(message: CheckCsvDownloadStepInstruction): DownloadResponse {
    const { step, selectors } = message.payload;
    const definition: CsvDownloadStepDefinition | undefined = CSV_DOWNLOAD_STEP_DEFINITIONS[step];
    const selector = definition ? selectors[definition.selectorKey] : undefined;
    const requireInteractable = definition?.requireInteractable ?? false;
    const found = Boolean(selector && this.findMatchingElement(selector, requireInteractable));
    if (!found && this.isLoginScreen()) {
      return { success: false, documentId: this.documentId, code: 'login-required' };
    }
    return { success: found, documentId: this.documentId };
  }

  /**
   * ログイン状態の確認
   *
   * 氏名や口座番号などの個人情報は読まず、ログイン画面かどうかだけを見る
   */
  private handleCheckLoginState(): LoginStateResponse {
    const loggedIn = !this.isLoginScreen();

    if (!loggedIn) {
      this.clickPasskeyOnSecondDetection();
    }

    return { success: true, loggedIn };
  }

  /**
   * 2回目の検出でパスキーボタンを押す
   *
   * 取得フローのログイン待ちは最初の検出直後にページを開き直すため、
   * 読み込み直し前のページで押すとクリックが無駄になる。
   * 同じページで2回検出してから押すことで、開き直した側だけに絞る
   */
  private clickPasskeyOnSecondDetection(): void {
    if (this.loginScreenDetected) {
      this.clickPasskeyLoginButtonOnce();
    }
    this.loginScreenDetected = true;
  }

  /**
   * ログイン画面のパスキーボタンを1回だけクリックする
   *
   * 認証ダイアログをユーザーがキャンセルしてもボタンは残るため、
   * 同一ページ内で繰り返し押さないよう押下済みフラグを持つ
   */
  private clickPasskeyLoginButtonOnce(): void {
    if (this.passkeyLoginClicked) {
      return;
    }

    const selector = RakutenCsvExtension.passkeyLoginButtonSelector;
    const button = document.querySelector(selector);
    if (!button) {
      console.log(`パスキーログインボタンが見つかりません: ${selector}`);
      return;
    }

    this.passkeyLoginClicked = true;
    this.clickElementSafely(button, 'パスキーログイン', selector);
  }

  private removeInterceptListener(nonce: string): void {
    const listener = this.interceptListeners.get(nonce);
    if (listener) {
      window.removeEventListener('message', listener);
      this.interceptListeners.delete(nonce);
    }
  }

  private disarmCsvIntercept(nonce?: string): void {
    if (nonce !== undefined) {
      this.removeInterceptListener(nonce);
    } else {
      for (const listener of this.interceptListeners.values()) {
        window.removeEventListener('message', listener);
      }
      this.interceptListeners.clear();
    }
    window.postMessage({ type: CSV_INTERCEPT_DISARM_TYPE, nonce }, '*');
  }

  private async armCsvIntercept(
    n: string,
    signal?: AbortSignal,
    onResult?: (result: InterceptResult) => void
  ): Promise<DownloadResponse> {
    if (!this.interceptListeners.has(n)) {
      const resultListener = (event: MessageEvent): void => {
        if (event.origin !== '' && event.origin !== window.location.origin) {
          return;
        }
        if (event.source !== null && event.source !== window) {
          return;
        }
        const data = event.data as (InterceptResult & { type?: string; nonce?: string }) | null;
        if (!data || data.type !== CSV_INTERCEPT_RESULT_TYPE || data.nonce !== n) {
          return;
        }
        window.removeEventListener('message', resultListener);
        this.interceptListeners.delete(n);
        if (onResult) {
          onResult(data);
          return;
        }
        const content = decodeInterceptedCsv(data);
        try {
          chrome.runtime.sendMessage(
            {
              action: 'csv-intercept-result',
              payload: {
                nonce: n,
                ok: data.ok === true && typeof content === 'string',
                content,
                contentType: data.contentType,
                status: data.status,
                requestType: data.requestType,
                method: data.method,
                error: data.error,
              },
            },
            () => {
              void chrome.runtime.lastError;
            }
          );
        } catch {
          // ignore
        }
      };
      this.interceptListeners.set(n, resultListener);
      window.addEventListener('message', resultListener);
    }

    window.postMessage({ type: CSV_INTERCEPT_ARM_TYPE, nonce: n }, '*');

    return new Promise<DownloadResponse>((resolve) => {
      const onAbort = (): void => {
        window.clearTimeout(timeout);
        window.removeEventListener('message', ackListener);
        this.disarmCsvIntercept(n);
        resolve({ success: false, error: '取得を中止しました', code: 'cancelled' });
      };
      const timeout = window.setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        window.removeEventListener('message', ackListener);
        this.disarmCsvIntercept(n);
        resolve({ success: false, error: '横取りなし / method=不明 / status=なし / contentType=不明', code: 'intercept-missing' });
      }, 5000);

      const ackListener = (event: MessageEvent): void => {
        if (event.origin !== '' && event.origin !== window.location.origin) {
          return;
        }
        if (event.source !== null && event.source !== window) {
          return;
        }
        const data = event.data as { type?: string; nonce?: string } | null;
        if (!data || data.type !== CSV_INTERCEPT_ARMED_TYPE || data.nonce !== n) {
          return;
        }
        window.clearTimeout(timeout);
        signal?.removeEventListener('abort', onAbort);
        window.removeEventListener('message', ackListener);
        resolve({ success: true, message: 'armed' });
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      window.addEventListener('message', ackListener);
    });
  }

  private async interceptAndSave(element: Element, kind: CsvDownloadType, executionId?: string, signal?: AbortSignal): Promise<DownloadResponse> {
    const nonce = crypto.randomUUID();
    let receive!: (result: InterceptResult) => void;
    const pending = new Promise<InterceptResult>(resolve => { receive = resolve; });
    const armed = await this.armCsvIntercept(nonce, signal, receive);
    if (!armed.success) return armed;

    const onAbort = () => receive({ ok: false });
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      this.throwIfAborted(signal);
      if (!element.isConnected || !DomUtils.isElementInteractable(element) || !DomUtils.safeClick(element)) {
        return { success: false, code: 'intercept-missing' };
      }
      const result = await withTimeout(pending, 30000, 'CSV受信がタイムアウトしました');
      this.throwIfAborted(signal);
      return await saveCsv(result, kind, executionId, signal);
    } finally {
      signal?.removeEventListener('abort', onAbort);
      this.disarmCsvIntercept(nonce);
    }
  }

  private isLoginScreen(): boolean {
    if (document.querySelector('input[type="password"]')) {
      return true;
    }
    return /\/login/i.test(window.location.pathname);
  }

  /**
   * 拡張機能更新の処理
   *
   * 更新でバックグラウンドが再起動するとタブ登録が消えるため、
   * page-ready を送り直して再登録する。リスナーはcontent script側で
   * 生きているので再登録しない（重複登録になる）。
   */
  private handleExtensionUpdate(): void {
    console.log('拡張機能が更新されました。再登録します。');
    this.notifyPageReady();
  }

  /**
   * ステップ列をまとめて実行
   *
   * navigate-to-page/select-tab/display-data のようにページ遷移・ページ更新を
   * 伴い得るステップはバックグラウンド側で1要素の配列にして送られる。
   */
  private async handleCsvDownloadStepsExecution(
    message: CsvDownloadStepsInstruction,
    receivedAt: number = Date.now(),
    signal?: AbortSignal
  ): Promise<DownloadResponse> {
    const { downloadSteps } = message.payload;

    console.log(`CSVダウンロードステップ群実行: ${downloadSteps.join(', ')}`);

    // 楽天証券サイトの確認
    if (!RakutenUtils.isRakutenSecurities(window.location.href)) {
      return {
        success: false,
        error: '楽天証券のサイトではありません',
        step: downloadSteps[0],
        code: 'not-rakuten-tab'
      };
    }

    const contentTimings: DownloadStepTiming[] = [];

    for (const step of downloadSteps) {
      try {
        this.throwIfAborted(signal);
        const result = await this.executeDownloadStep(step, message.payload, signal);
        console.log(`ステップ ${step} 完了:`, result);

        if (result.contentTimings) {
          contentTimings.push(...result.contentTimings);
        }

        if (!result.success) {
          return { ...result, step };
        }
      } catch (error) {
        console.error(`ステップ ${step} の実行に失敗しました`);
        const raw = error instanceof Error ? error.message : `ステップ ${step} の実行に失敗しました`;
        return {
          success: false,
          error: raw,
          step,
          code: toActionableErrorCode(raw)
        };
      }
    }

    return {
      success: true,
      message: 'ステップ群の実行が完了しました',
      receivedAt,
      contentTimings: contentTimings.length > 0 ? contentTimings : undefined,
      documentId: this.documentId,
    };
  }

  /**
   * ダウンロードステップを実行
   */
  private async executeDownloadStep(
    step: CsvDownloadStep,
    { selectors, interceptNonce, executionId, saveCsvKind }: CsvDownloadStepsInstruction['payload'],
    signal?: AbortSignal
  ): Promise<DownloadResponse> {
    const definition: CsvDownloadStepDefinition | undefined = CSV_DOWNLOAD_STEP_DEFINITIONS[step];
    if (!definition) {
      return {
        success: false,
        error: `未対応のダウンロードステップです: ${step}`,
        step,
        code: 'unsupported'
      };
    }

    if (step === 'download-csv' && interceptNonce) {
      const armResult = await this.armCsvIntercept(interceptNonce, signal);
      if (!armResult.success) {
        return armResult;
      }
    }

    const { selectorKey, actionName, requireInteractable } = definition;
    const selector = selectors[selectorKey];
    if (!selector) {
      return { success: false, error: `${actionName}のセレクターが指定されていません`, code: 'unsupported' };
    }

    const startedAt = Date.now();
    const element = await this.findElement(selector, this.elementTimeout, requireInteractable, signal);
    this.throwIfAborted(signal);

    if (step !== 'download-csv') {
      if (step === 'display-data' && selectors.periodRadio) {
        const period = this.findMatchingElement(selectors.periodRadio, false);
        if (!this.isAllPeriodSelected(period?.element)) {
          return { success: false, error: '全期間を選択できませんでした' };
        }
      }
      const result = this.clickElementSafely(element, actionName, selector);
      if (step === 'select-period' && result.success && !this.isAllPeriodSelected(element)) {
        return { success: false, error: '全期間を選択できませんでした' };
      }
      return result;
    }
    if (saveCsvKind) {
      return this.interceptAndSave(element, saveCsvKind, executionId, signal);
    }
    if (!element.isConnected || !DomUtils.isElementInteractable(element)) {
      return { success: false, error: `${actionName}の要素が見つかりません`, code: 'element-timeout' };
    }
    const durationMs = Math.max(0, Date.now() - startedAt);
    // 保存ボタンを押すとページが破棄されて応答が届かないため、応答後にクリックする。
    const timer = window.setTimeout(() => {
      if (executionId) this.scheduledClicks.delete(executionId);
      if (signal?.aborted) return;
      const result = this.clickElementSafely(element, actionName, selector);
      if (!result.success) console.warn(result.error);
    }, 0);
    if (executionId) this.scheduledClicks.set(executionId, timer);

    return {
      success: true,
      contentTimings: [{ phase: 'button-found', durationMs }],
    };
  }

  private isAllPeriodSelected(element: Element | undefined): boolean {
    const radio = element instanceof HTMLLabelElement ? element.control : element;
    return radio instanceof HTMLInputElement && radio.type === 'radio' && radio.isConnected && radio.checked;
  }

  /**
   * 要素を検索（無ければ短い間隔で探し直してタイムアウトまで待つ）
   */
  private async findElement(
    selectorGroup: string,
    timeout: number = this.elementTimeout,
    requireInteractable: boolean = false,
    signal?: AbortSignal
  ): Promise<Element> {
    const existing = this.findMatchingElement(selectorGroup, requireInteractable);
    if (existing) {
      console.log(`既存要素が見つかりました: ${existing.selector}`);
      return existing.element;
    }

    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      this.throwIfAborted(signal);
      await this.sleepUnlessAborted(this.elementPollInterval, signal);
      const found = this.findMatchingElement(selectorGroup, requireInteractable);
      if (found) {
        console.log(`動的に要素が見つかりました: ${found.selector}`);
        return found.element;
      }
    }

    throw new Error(`要素が見つかりませんでした: ${selectorGroup} (${timeout}ms)`);
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new Error('取得を中止しました');
    }
  }

  private sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
    if (!signal) {
      return sleep(ms);
    }
    if (signal.aborted) {
      return Promise.reject(new Error('取得を中止しました'));
    }
    return new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = (): void => {
        window.clearTimeout(timer);
        reject(new Error('取得を中止しました'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * 要素を安全にクリック
   */
  private clickElementSafely(element: Element | null, actionName: string, selector?: string): DownloadResponse {
    if (!element) {
      return { 
        success: false, 
        error: `${actionName}の要素が見つかりません`,
        code: 'element-timeout'
      };
    }

    console.log(`${actionName}を実行中: ${selector ?? actionName}`);

    if (DomUtils.safeClick(element)) {
      return { 
        success: true, 
        message: `${actionName}が完了しました` 
      };
    } else {
      return { 
        success: false, 
        error: `${actionName}のクリックに失敗しました`,
        code: 'step-timeout'
      };
    }
  }

  /**
   * ページ準備完了をバックグラウンドに通知
   */
  private notifyPageReady(): void {
    try {
      const pageReadyMessage: PageReadyMessage = {
        action: 'page-ready',
        url: window.location.href
      };

      chrome.runtime.sendMessage(pageReadyMessage, (response) => {
        if (!chrome.runtime.lastError) {
          console.log('ページ準備完了を通知しました:', response);
        }
      });
    } catch (error) {
      console.warn('ページ準備完了通知でエラー:', error);
    }
  }
}

/**
 * ページ読み込み完了時の処理
 */
function initializeExtension(): void {
  console.log('楽天証券CSV拡張機能の初期化を開始します');
  
  if (RakutenUtils.isRakutenSecurities(window.location.href)) {
    RakutenCsvExtension.getInstance();
  } else {
    console.log('楽天証券のサイトではないため、拡張機能を初期化しません');
  }
}

// DOM読み込み完了時に初期化
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initializeExtension);
} else {
  initializeExtension();
}

// CRXjsビルド用のエクスポート関数
export function onExecute(): void {
  if (RakutenUtils.isRakutenSecurities(window.location.href)) {
    console.log('楽天証券CSV拡張機能をonExecuteで開始');
    RakutenCsvExtension.getInstance();
  }
}

// スクリプト読み込み完了のログ
console.log('楽天証券CSV拡張機能のコンテンツスクリプトが読み込まれました');
