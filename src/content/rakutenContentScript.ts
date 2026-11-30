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
  CsvDownloadStepDefinition,
  CsvSelectors
} from '../types';
import { CSV_DOWNLOAD_STEP_DEFINITIONS } from '../types';
import {
  CSV_INTERCEPT_ARM_TYPE,
  CSV_INTERCEPT_ARMED_TYPE,
  CSV_INTERCEPT_DISARM_TYPE,
  CSV_INTERCEPT_RESULT_TYPE,
} from '../types/extension';
import { RakutenUtils, DomUtils, sleep, decodeCsvBytes, toActionableErrorCode } from '../utils';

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

      case 'cancel-csv-download':
        this.downloadControllers.get(message.payload.executionId)?.abort();
        {
          const timer = this.scheduledClicks.get(message.payload.executionId);
          if (timer !== undefined) {
            window.clearTimeout(timer);
            this.scheduledClicks.delete(message.payload.executionId);
          }
        }
        return { success: true, message: 'cancelled' };

      case 'check-csv-download-step':
        return this.checkCsvDownloadStep(message);

      case 'check-login-state':
        return this.handleCheckLoginState();

      case 'arm-csv-intercept':
        return this.armCsvIntercept(message.payload?.nonce);

      case 'disarm-csv-intercept':
        {
          const disarmNonce = message.payload?.nonce;
          if (disarmNonce) {
            const listener = this.interceptListeners.get(disarmNonce);
            if (listener) {
              window.removeEventListener('message', listener);
              this.interceptListeners.delete(disarmNonce);
            }
          } else {
            for (const listener of this.interceptListeners.values()) {
              window.removeEventListener('message', listener);
            }
            this.interceptListeners.clear();
          }
        }
        window.postMessage({ type: CSV_INTERCEPT_DISARM_TYPE, nonce: message.payload?.nonce }, '*');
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

  private checkCsvDownloadStep(message: CheckCsvDownloadStepInstruction): DownloadResponse {
    const { step, selectors } = message.payload;
    const definition: CsvDownloadStepDefinition | undefined = CSV_DOWNLOAD_STEP_DEFINITIONS[step];
    const selector = definition ? selectors[definition.selectorKey] : undefined;
    const requireInteractable = definition?.requireInteractable ?? false;
    const found = Boolean(selector && selector.split(',').some(candidate => {
      const element = document.querySelector(candidate.trim());
      return element && (!requireInteractable || DomUtils.isElementInteractable(element));
    }));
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

  private async armCsvIntercept(nonce?: string, signal?: AbortSignal): Promise<DownloadResponse> {
    const n = nonce ?? '';
    if (!this.interceptListeners.has(n)) {
      const resultListener = (event: MessageEvent): void => {
        if (event.origin !== '' && event.origin !== window.location.origin) {
          return;
        }
        if (event.source !== null && event.source !== window) {
          return;
        }
        const data = event.data as {
          type?: string;
          nonce?: string;
          ok?: boolean;
          buffer?: ArrayBuffer;
          contentType?: string;
          status?: number;
          requestType?: string;
          method?: string;
          error?: string;
        } | null;
        if (!data || data.type !== CSV_INTERCEPT_RESULT_TYPE || data.nonce !== n) {
          return;
        }
        window.removeEventListener('message', resultListener);
        this.interceptListeners.delete(n);
        let content: string | undefined;
        if (data.ok && data.buffer) {
          try {
            content = decodeCsvBytes(new Uint8Array(data.buffer));
          } catch {
            content = undefined;
          }
        }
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
        const resultListener = this.interceptListeners.get(n);
        if (resultListener) {
          window.removeEventListener('message', resultListener);
          this.interceptListeners.delete(n);
        }
        window.postMessage({ type: CSV_INTERCEPT_DISARM_TYPE, nonce: n }, '*');
        resolve({ success: false, error: '取得を中止しました', code: 'cancelled' });
      };
      const timeout = window.setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        window.removeEventListener('message', ackListener);
        const resultListener = this.interceptListeners.get(n);
        if (resultListener) {
          window.removeEventListener('message', resultListener);
          this.interceptListeners.delete(n);
        }
        window.postMessage({ type: CSV_INTERCEPT_DISARM_TYPE, nonce: n }, '*');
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
    const { downloadSteps, selectors, interceptNonce, executionId } = message.payload;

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
        const result = await this.executeDownloadStep(step, selectors, interceptNonce, signal, executionId);
        console.log(`ステップ ${step} 完了:`, result);

        if (result.contentTimings) {
          contentTimings.push(...result.contentTimings);
        }

        if (!result.success) {
          return { ...result, step };
        }
      } catch (error) {
        console.error(`ステップ ${step} 実行エラー:`, error);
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
    selectors: CsvSelectors,
    interceptNonce?: string,
    signal?: AbortSignal,
    executionId?: string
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

    if (step === 'download-csv') {
      return this.runClickStep(selectors[definition.selectorKey], definition.actionName, {
        requireInteractable: definition.requireInteractable,
        clickAfterResponse: true,
        signal,
        executionId,
      });
    }

    return this.runClickStep(
      selectors[definition.selectorKey],
      definition.actionName,
      definition.requireInteractable ? { requireInteractable: true, signal, executionId } : { signal, executionId }
    );
  }

  /**
   * クリック系ステップの汎用実行
   * navigate-to-page/select-tab/select-period/display-data/download-csv は
   * 「セレクター未指定チェック→要素検索→安全なクリック」の同一処理のため1つに統合。
   * display-data/download-csv のみ操作可能要素を必須とする。
   */
  private async runClickStep(
    selector: string | undefined,
    actionName: string,
    options?: {
      requireInteractable?: boolean;
      beforeClick?: () => Promise<void>;
      clickAfterResponse?: boolean;
      signal?: AbortSignal;
      executionId?: string;
    }
  ): Promise<DownloadResponse> {
    // content script がメッセージを受け取った時刻（service worker 側で送信からの時間を計算する）
    const receivedAt = Date.now();

    if (!selector) {
      return { success: false, error: `${actionName}のセレクターが指定されていません`, code: 'unsupported' };
    }

    const element = options?.requireInteractable
      ? await this.findElement(selector, this.elementTimeout, true, options?.signal)
      : await this.findElement(selector, this.elementTimeout, false, options?.signal);
    this.throwIfAborted(options?.signal);

    const buttonFoundAt = Date.now();

    if (options?.beforeClick) {
      await options.beforeClick();
    }

    if (options?.clickAfterResponse) {
      const buttonFoundDurationMs = Math.max(0, buttonFoundAt - receivedAt);
      // クリックでページが破棄されると sendResponse が届かなくなるため、応答の後にクリックする。
      const timer = window.setTimeout(() => {
        if (options.executionId) {
          this.scheduledClicks.delete(options.executionId);
        }
        if (options.signal?.aborted) {
          return;
        }
        const result = this.clickElementSafely(element, actionName, selector);
        if (!result.success) {
          console.warn(result.error);
        }
      }, 0);
      if (options.executionId) {
        this.scheduledClicks.set(options.executionId, timer);
      }

      return {
        success: true,
        message: `${actionName}のクリックを開始しました`,
        receivedAt,
        contentTimings: [{ phase: 'button-found', durationMs: buttonFoundDurationMs }],
      };
    }

    return this.clickElementSafely(element, actionName, selector);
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
    const selectors = selectorGroup.split(',').map(s => s.trim());

    // 不正セレクターは querySelector の例外をそのまま呼び出し元へ伝える。
    // 初回チェックを通過した時点でセレクターは有効と分かるため、
    // 監視側では例外処理を持たない。
    const findMatching = (): { element: Element; selector: string } | null => {
      for (const selector of selectors) {
        const element = document.querySelector(selector);
        if (element && (!requireInteractable || DomUtils.isElementInteractable(element))) {
          return { element, selector };
        }
      }
      return null;
    };

    // 既存要素をチェック
    const existing = findMatching();
    if (existing) {
      console.log(`既存要素が見つかりました: ${existing.selector}`);
      return existing.element;
    }

    // DOMの変化を待つ方式だと、変化を伴わずに押せるようになった要素（画像の読み込み後に
    // 大きさが付いた等）を見逃して上限時間まで待つ。短い間隔で探し直し、押せるように
    // なった時点で押す
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      this.throwIfAborted(signal);
      await this.sleepUnlessAborted(this.elementPollInterval, signal);
      const found = findMatching();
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
