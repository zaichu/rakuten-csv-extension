import type {
  CheckCsvDownloadStepInstruction,
  CsvDownloadMessage,
  CsvDownloadStepsInstruction,
  DownloadResponse,
  DownloadStepTiming,
  CsvDownloadConfig,
  CsvDownloadType,
  CsvDownloadStep
} from '../types';
import { isPageTransitionStep, CSV_DOWNLOAD_STEP_DEFINITIONS } from '../types';
import { RakutenUtils, withTimeout, sleep, waitForTabComplete, sendTabMessageWithTimeout, toActionableErrorMessage, toActionableErrorCode } from '../utils';
import { raceWithAbort } from './raceWithAbort';

/** コンテンツスクリプト不在エラーの判定用 */
const CONTENT_SCRIPT_MISSING_ERRORS = [
  'Receiving end does not exist',
  'Could not establish connection. Receiving end does not exist'
] as const;

/** コンテンツスクリプト不在エラーかどうか判定 */
function isContentScriptMissingError(message: string): boolean {
  return CONTENT_SCRIPT_MISSING_ERRORS.some(e => message.includes(e));
}

/**
 * ステップ実行グループ
 *
 * navigate-to-page/select-tab/display-data はページ遷移・ページ更新
 * （content scriptの再読み込み）を伴い得るため単独実行にし、
 * それ以外の同一ページ内のステップは1メッセージにまとめてcontent scriptに渡す。
 *
 * display-dataは「表示する」ボタン押下がフォーム送信/ページ更新を伴う
 * ページがあり、download-csvと同一メッセージに含めるとcontent scriptが
 * sendResponseする前にページが遷移し、message channelが閉じて
 * 「message channel closed before a response was received」で失敗する
 * ことが実機で確認されたため、単独実行対象に含める。
 */
export type StepGroup =
  | { readonly kind: 'page-transition'; readonly step: CsvDownloadStep }
  | { readonly kind: 'batch'; readonly steps: readonly CsvDownloadStep[] };

/** コンテンツスクリプトとの通信が切れて応答を受け取れなかった失敗 */
type StepExecutionResponse = DownloadResponse & { readonly communicationFailed?: boolean };

type ExecutionOptions = Pick<CsvDownloadStepsInstruction['payload'], 'executionId' | 'interceptNonce' | 'saveInterceptedCsv'>;

/** 要素問い合わせの結果。古いページの棄却はこの値に反映済み */
type StepElementWaitResult = { readonly found: boolean; readonly documentId?: string; readonly loginRequired?: boolean };

/**
 * ステップごとの所要時間
 *
 * content側の計測値に実行ステップを添えたもの。
 */
export type StepTiming = DownloadStepTiming & { readonly step: CsvDownloadStep };

export type StepTimingReporter = (timing: StepTiming) => void;

/** 成功した実行の計測時刻 */
interface StepExecutionTiming {
  readonly startedAt: number;
  readonly sendStartedAt: number;
  readonly actionCompletedAt: number;
  readonly receivedAt?: number;
  readonly contentTimings?: readonly DownloadStepTiming[];
}

/** ステップ群の実行結果と計測値 */
interface StepExecutionOutcome {
  readonly response: DownloadResponse;
  readonly timing?: StepExecutionTiming;
  /**
   * 実行指示を送る直前の要素問い合わせで見つけたページのID
   *
   * 遷移系ステップの実行応答がページ破棄で届かない場合に、
   * 直後の問い合わせで古いページを見分けるために使う
   */
  readonly queriedDocumentId?: string;
}

export class DownloadStepExecutor {
  private readonly stepTimeout = 30000;
  private readonly elementPollInterval = 100;
  // 問い合わせの送出間隔と1件の応答期限を分ける。配送遅延で150msかかる正常応答を捨てないため
  private readonly elementQueryTimeout = 2000;
  // 遷移を起こすステップの直後は、同じdocument IDの応答を古いページとして無視する。
  // 同一documentの更新では新しいIDが来ないため、上限後は読み込み中でなければ進む
  private readonly transitionDocumentTimeout = 3000;
  // 同時滞留する要素問い合わせ数の上限。送出間隔100ms・1件の上限2sのため定常で20件滞留する。
  // これより小さくすると未応答時に送出が詰まり、要素出現後の反応が100ms以内に収まらなくなる
  private readonly maxInFlightStepQueries = Math.ceil(this.elementQueryTimeout / this.elementPollInterval);
  // 入れ替わり中の無応答で止まらないよう、疎通確認にも要素の問い合わせと同じ上限を付ける
  private readonly connectionQueryTimeout = 2000;
  // ログイン画面を一瞬通るだけの遷移を、ログイン切れと取り違えないための時間
  private readonly loginScreenConfirmTime = 1000;
  // 表示更新中も旧CSVボタンが残るため、更新前の結果を保存しないよう表示直後に待つ
  private readonly displayUpdateSettleTime = 300;

  constructor(
    private readonly tabState: {
      hasRakutenTab(tabId: number): boolean;
      getActiveTabId(): number | undefined;
    }
  ) {}

  /**
   * CSVダウンロードリクエスト処理
   *
   * reportStep を渡すと、ステップごとの所要時間を実行のたびに受け取れる
   */
  async executeDownloadRequest(
    message: CsvDownloadMessage,
    reportStep?: StepTimingReporter,
    signal?: AbortSignal,
    onProgress?: (completed: number, total: number) => void
  ): Promise<DownloadResponse> {
    const { selectedOptions, tabId, interceptNonce } = message.payload;
    const executionId = message.payload.executionId ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    let targetTabId: number | undefined;
    const cancelExecution = (): void => {
      if (targetTabId === undefined) {
        return;
      }
      this.cancelExecution(targetTabId, executionId);
    };
    signal?.addEventListener('abort', cancelExecution, { once: true });

    try {
      // タブIDの決定
      targetTabId = await raceWithAbort(this.determineTargetTab(tabId), signal);
      this.throwIfAborted(signal);

      // 楽天証券タブの確認
      if (!this.tabState.hasRakutenTab(targetTabId) && !(await raceWithAbort(this.isOnRakuten(targetTabId), signal))) {
        return {
          success: false,
          error: toActionableErrorMessage('楽天証券のタブではありません'),
          code: 'not-rakuten-tab'
        };
      }

      // コンテンツスクリプトへの疎通確認
      const connected = await raceWithAbort(this.checkContentScriptConnection(targetTabId), signal);
      this.throwIfAborted(signal);
      if (!connected) {
        const onRakuten = await raceWithAbort(this.isOnRakuten(targetTabId), signal);
        this.throwIfAborted(signal);
        if (!onRakuten) {
          return {
            success: false,
            error: toActionableErrorMessage('楽天証券のタブではありません'),
            code: 'not-rakuten-tab'
          };
        }
        await raceWithAbort(this.reloadTabAndWait(targetTabId), signal);
        this.throwIfAborted(signal);
        // 再読み込み後、再度疎通確認
        const reconnected = await raceWithAbort(this.checkContentScriptConnection(targetTabId), signal);
        this.throwIfAborted(signal);
        if (!reconnected) {
          return {
            success: false,
            error: '楽天証券のタブを再読み込みしてから、もう一度お試しください。',
            code: 'content-script-missing'
          };
        }
      }

      // ダウンロード処理を順次実行
      onProgress?.(0, selectedOptions.length);
      const options = { executionId, interceptNonce, saveInterceptedCsv: !interceptNonce && selectedOptions.length > 1 };
      let completed = 0;
      for (const downloadType of selectedOptions) {
        const result = await this.processCsvDownload(
          targetTabId,
          downloadType,
          options,
          reportStep,
          signal
        );

        if (!result.success) {
          return result;
        }
        completed += 1;
        onProgress?.(completed, selectedOptions.length);
      }

      return {
        success: true,
        message: '保存を開始しました'
      };

    } catch (error) {
      if (signal?.aborted) {
        return { success: false, error: '取得を中止しました', code: 'cancelled' };
      }
      this.logError('CSVダウンロードリクエスト処理エラー:', error);
      const raw = error instanceof Error ? error.message : '予期しないエラーが発生しました';
      return {
        success: false,
        error: toActionableErrorMessage(raw),
        code: toActionableErrorCode(raw)
      };
    } finally {
      signal?.removeEventListener('abort', cancelExecution);
    }
  }

  private async isOnRakuten(tabId: number): Promise<boolean> {
    try {
      const { url, pendingUrl } = await chrome.tabs.get(tabId);
      return RakutenUtils.isRakutenSecurities(url ?? '') &&
        (!pendingUrl || RakutenUtils.isRakutenSecurities(pendingUrl));
    } catch {
      return false;
    }
  }

  /**
   * CSVダウンロード処理
   */
  private async processCsvDownload(
    tabId: number,
    downloadType: CsvDownloadType,
    options: ExecutionOptions,
    reportStep?: StepTimingReporter,
    signal?: AbortSignal
  ): Promise<DownloadResponse> {
    const config = RakutenUtils.getCsvDownloadConfig(downloadType);

    if (!config) {
      return {
        success: false,
        error: toActionableErrorMessage(`未対応のダウンロードタイプです: ${downloadType}`),
        code: 'unsupported'
      };
    }

    return this.executeDownloadSequence(tabId, config, options, reportStep, signal);
  }

  /**
   * ステップ列を実行単位でグルーピング
   *
   * navigate-to-page/select-tab/display-data はページ遷移やページ更新で
   * content scriptが入れ替わり得るため単独実行にし、それ以外の連続ステップは
   * 同一ページ内のDOM操作としてまとめて1メッセージで実行する。
   */
  groupSteps(steps: readonly CsvDownloadStep[]): readonly StepGroup[] {
    const groups: Array<
      | { kind: 'page-transition'; step: CsvDownloadStep }
      | { kind: 'batch'; steps: CsvDownloadStep[] }
    > = [];

    for (const step of steps) {
      if (isPageTransitionStep(step)) {
        groups.push({ kind: 'page-transition', step });
        continue;
      }

      const lastGroup = groups[groups.length - 1];
      if (lastGroup && lastGroup.kind === 'batch') {
        lastGroup.steps.push(step);
      } else {
        groups.push({ kind: 'batch', steps: [step] });
      }
    }

    return groups;
  }

  /**
   * ダウンロードシーケンスの実行
   */
  private async executeDownloadSequence(
    tabId: number,
    config: CsvDownloadConfig,
    options: ExecutionOptions,
    reportStep?: StepTimingReporter,
    signal?: AbortSignal
  ): Promise<DownloadResponse> {
    const { steps, selectors, description } = config;
    const groups = this.groupSteps(steps);
    let previousDocumentId: string | undefined;

    for (const group of groups) {
      this.throwIfAborted(signal);
      const steps: readonly CsvDownloadStep[] =
        group.kind === 'page-transition' ? [group.step] : group.steps;

      const outcome = await this.executeStepsOnce(
        tabId,
        steps,
        selectors,
        options,
        previousDocumentId,
        signal
      );
      const result = outcome.response;
      this.throwIfAborted(signal);

      if (!result.success) {
        const failedStep = result.step ?? steps[steps.length - 1];
        const actionName = CSV_DOWNLOAD_STEP_DEFINITIONS[failedStep]?.actionName ?? failedStep;
        const hint = toActionableErrorMessage(result.error, result.code);
        return {
          success: false,
          error: `${description}の${actionName}ステップで失敗しました。${hint}`,
          code: result.code ?? toActionableErrorCode(result.error)
        };
      }

      previousDocumentId = group.kind === 'page-transition'
        ? outcome.queriedDocumentId
        : undefined;

      this.reportStepTiming(reportStep, steps, outcome);
      if (group.kind === 'page-transition' && group.step === 'display-data') {
        await raceWithAbort(sleep(this.displayUpdateSettleTime), signal);
      }
    }

    return { success: true };
  }

  private async executeStepsOnce(
    tabId: number,
    steps: readonly CsvDownloadStep[],
    selectors: CsvDownloadConfig['selectors'],
    options: ExecutionOptions,
    previousDocumentId?: string,
    signal?: AbortSignal
  ): Promise<StepExecutionOutcome> {
    const startedAt = Date.now();
    const deadline = startedAt + this.stepTimeout;
    let undeliveredResult: StepExecutionResponse | undefined;
    while (true) {
      const waited = await raceWithAbort(
        this.waitForStepElement(tabId, steps[0], selectors, deadline, previousDocumentId, signal), signal
      );
      this.throwIfAborted(signal);
      if (waited.loginRequired) {
        return {
          response: {
            success: false,
            error: 'ログインが完了しませんでした',
            step: steps[0],
            code: 'login-required'
          }
        };
      }
      if (!waited.found) {
        return {
          response: undeliveredResult ?? {
            success: false,
            error: `ステップ ${steps[0]} の要素待ちがタイムアウトしました（${this.stepTimeout}ms）`,
            step: steps[0],
            code: 'element-timeout'
          }
        };
      }
      try {
        const sendStartedAt = Date.now();
        const result = await raceWithAbort(this.executeSteps(
          tabId, steps, selectors, deadline - sendStartedAt, options
        ), signal);
        const actionCompletedAt = Date.now();
        if (result.success) {
          return {
            response: result,
            timing: {
              startedAt,
              sendStartedAt,
              actionCompletedAt,
              receivedAt: result.receivedAt,
              contentTimings: result.contentTimings,
            },
            queriedDocumentId: result.documentId ?? waited.documentId
          };
        }

        if (this.shouldRetryAfterUndeliveredExecution(result)) {
          undeliveredResult = result;
          continue;
        }

        return { response: result };
      } catch (error) {
        this.throwIfAborted(signal);
        if (options.executionId) {
          this.cancelExecution(tabId, options.executionId);
        }
        const raw = error instanceof Error ? error.message : 'ステップ実行中にエラーが発生しました';
        return {
          response: {
            success: false,
            error: raw,
            code: toActionableErrorCode(raw)
          }
        };
      }
    }
  }

  private shouldRetryAfterUndeliveredExecution(result: StepExecutionResponse): boolean {
    return result.code === 'content-script-missing';
  }

  private cancelExecution(tabId: number, executionId: string): void {
    chrome.tabs.sendMessage(tabId, {
      action: 'cancel-csv-download',
      payload: { executionId },
    }, () => {
      void chrome.runtime.lastError;
    });
  }

  private toStepExecutionCommunicationFailure(lastErrorMessage: string): StepExecutionResponse {
    return {
      success: false,
      error: `コンテンツスクリプトとの通信に失敗: ${lastErrorMessage}`,
      communicationFailed: true,
      code: isContentScriptMissingError(lastErrorMessage) ? 'content-script-missing' : 'connection-failed'
    };
  }

  /**
   * 次のステップの要素が出るまで問い合わせを重ねる
   *
   * 100msごとに送り、1件は2sで区切るため最大20件が同時に滞留する。
   * 上限に達したらいずれか1件の確定を待ってから次を送り、上限を超えない。
   * 要素検出は次の区切り(100ms以内)で返し、期限を過ぎたら失敗にする。
   */
  private async waitForStepElement(
    tabId: number,
    step: CsvDownloadStep,
    selectors: CsvDownloadConfig['selectors'],
    deadline: number,
    previousDocumentId?: string,
    signal?: AbortSignal
  ): Promise<StepElementWaitResult> {
    const instruction: CheckCsvDownloadStepInstruction = {
      action: 'check-csv-download-step',
      payload: { step, selectors }
    };
    const waitStartedAt = Date.now();
    const inFlight = new Set<Promise<StepElementWaitResult>>();
    let found = false;
    let foundDocumentId: string | undefined;
    let loginScreenSince: number | undefined;
    let loginRequired = false;
    const sendQuery = (): Promise<StepElementWaitResult> => {
      const query = this.queryStepElement(tabId, instruction, deadline, previousDocumentId, waitStartedAt);
      inFlight.add(query);
      void query.then((result) => {
        if (result.found && Date.now() < deadline) {
          found = true;
          foundDocumentId = result.documentId;
        }
        loginScreenSince = result.loginRequired ? loginScreenSince ?? Date.now() : undefined;
        loginRequired = loginScreenSince !== undefined && Date.now() - loginScreenSince >= this.loginScreenConfirmTime;
      }).finally(() => {
        inFlight.delete(query);
      });
      return query;
    };
    while (Date.now() < deadline && !found) {
      this.throwIfAborted(signal);
      if (loginRequired) {
        return { found: false, loginRequired: true };
      }
      if (inFlight.size >= this.maxInFlightStepQueries) {
        await raceWithAbort(Promise.race(inFlight), signal);
        if (found) {
          return { found: Date.now() < deadline, documentId: foundDocumentId };
        }
        continue;
      }
      const iterStartedAt = Date.now();
      await raceWithAbort(Promise.race([sendQuery(), sleep(this.elementPollInterval)]), signal);
      if (found) {
        return { found: Date.now() < deadline, documentId: foundDocumentId };
      }
      const elapsed = Date.now() - iterStartedAt;
      const remain = Math.min(
        this.elementPollInterval - elapsed,
        deadline - Date.now()
      );
      if (remain > 0) {
        await sleep(remain);
      }
      if (found && Date.now() < deadline) {
        return { found: true, documentId: foundDocumentId };
      }
    }
    return { found: false };
  }

  private async queryStepElement(
    tabId: number,
    instruction: CheckCsvDownloadStepInstruction,
    deadline: number,
    previousDocumentId: string | undefined,
    waitStartedAt: number
  ): Promise<StepElementWaitResult> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { found: false };
    }
    const result = await sendTabMessageWithTimeout<StepElementWaitResult>(
      tabId,
      instruction,
      Math.min(this.elementQueryTimeout, remaining),
      '要素の問い合わせに応答がありません',
      (response, lastError) => {
        const typed = response as DownloadResponse | undefined;
        if (lastError || typed?.success !== true) {
          return { found: false, loginRequired: typed?.code === 'login-required' };
        }
        return { found: true, documentId: typed?.documentId };
      },
      { found: false }
    );
    if (!result.found || previousDocumentId === undefined || result.documentId !== previousDocumentId) {
      return result;
    }
    if (Date.now() - waitStartedAt < this.transitionDocumentTimeout) {
      return { found: false };
    }
    try {
      const tab = await withTimeout(
        chrome.tabs.get(tabId),
        Math.min(this.elementQueryTimeout, deadline - Date.now()),
        'タブの状態確認がタイムアウトしました'
      );
      return tab.status === 'loading' ? { found: false } : result;
    } catch {
      return { found: false };
    }
  }

  /**
   * ステップごとの所要時間を報告する
   *
   * ステップごとの所要時間を報告する。
   */
  private reportStepTiming(
    reportStep: StepTimingReporter | undefined,
    steps: readonly CsvDownloadStep[],
    outcome: StepExecutionOutcome
  ): void {
    const timing = outcome.timing;
    if (!reportStep || !timing) {
      return;
    }

    const step = steps[steps.length - 1];

    if (step === 'download-csv') {
      // 送信から content script が受け取るまで
      const receiveDuration =
        timing.receivedAt !== undefined
          ? Math.max(0, timing.receivedAt - timing.sendStartedAt)
          : Math.max(0, timing.actionCompletedAt - timing.sendStartedAt);
      reportStep({ step, phase: 'receive', durationMs: receiveDuration });

      for (const contentTiming of timing.contentTimings ?? []) {
        reportStep({
          step,
          phase: contentTiming.phase,
          durationMs: contentTiming.durationMs + (contentTiming.phase === 'button-found'
            ? Math.max(0, timing.sendStartedAt - timing.startedAt)
            : 0)
        });
      }

      return;
    }

    reportStep({ step, phase: 'action', durationMs: Math.max(0, timing.actionCompletedAt - timing.startedAt) });

  }

  private executeSteps(
    tabId: number,
    steps: readonly CsvDownloadStep[],
    selectors: CsvDownloadConfig['selectors'],
    timeoutMs: number,
    options: ExecutionOptions
  ): Promise<StepExecutionResponse> {
    const instruction: CsvDownloadStepsInstruction = {
      action: 'execute-csv-download-steps',
      payload: { downloadSteps: steps, selectors, ...options }
    };
    const sendMessagePromise = new Promise<StepExecutionResponse>((resolve) => {
      chrome.tabs.sendMessage(tabId, instruction, (response) => {
        if (chrome.runtime.lastError) {
          resolve(this.toStepExecutionCommunicationFailure(chrome.runtime.lastError.message ?? ''));
          return;
        }
        resolve(response || {
          success: false,
          error: 'レスポンスがありません',
          communicationFailed: true,
          code: 'connection-failed'
        });
      });
    });
    return withTimeout(
      sendMessagePromise,
      timeoutMs,
      `ステップ群 ${steps.join(', ')} がタイムアウトしました（${this.stepTimeout}ms）`
    );
  }

  /**
   * タブを再読み込みし、完了を待つ
   *
   * コンテンツスクリプトが古いタブに入っていない場合に使用する。
   * status: 'complete' になるまで待機する。
   */
  private async reloadTabAndWait(tabId: number): Promise<void> {
    const pending = waitForTabComplete(tabId, 30000, new Error('タブの再読み込みがタイムアウトしました'));
    chrome.tabs.reload(tabId);
    return pending;
  }

  /**
   * コンテンツスクリプトへの疎通を確認する
   *
   * 単純なメッセージを送り、応答があるかどうかで判定する。
   * 入れ替わり中の無応答は不在扱いにして、呼び出し側の再読み込みへ進む。
   * エラーが「Receiving end does not exist」なら false を返す。
   */
  private async checkContentScriptConnection(tabId: number): Promise<boolean> {
    return sendTabMessageWithTimeout(
      tabId,
      { action: 'check-connection' },
      this.connectionQueryTimeout,
      'コンテンツスクリプトの応答がありません',
      (_response, lastError) => {
        if (lastError) {
          const errorMessage = lastError.message ?? '';
          if (isContentScriptMissingError(errorMessage)) {
            return false;
          }
          return true;
        }
        return true;
      },
      false
    );
  }

  /**
   * ターゲットタブIDを決定
   */
  private async determineTargetTab(tabId?: number): Promise<number> {
    if (tabId) {
      return tabId;
    }

    const activeTabId = this.tabState.getActiveTabId();
    if (activeTabId) {
      return activeTabId;
    }

    // アクティブタブを取得
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });

    if (!activeTab?.id) {
      throw new Error('ターゲットタブが見つかりません');
    }

    return activeTab.id;
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new Error('取得を中止しました');
    }
  }

  /**
   * エラーログ出力
   */
  private logError(message: string, error: unknown): void {
    console.error(`[RakutenCSV Error] ${message}`, error);
  }
}
