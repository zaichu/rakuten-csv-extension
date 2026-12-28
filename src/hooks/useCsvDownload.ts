import { useState, useCallback, useRef } from 'react';
import type { DownloadResponse, CsvDownloadType, CsvDownloadMessage } from '../types';
import { RakutenUtils, toActionableErrorMessage } from '../utils';

function isDownloadResponse(value: unknown): value is DownloadResponse {
  if (typeof value !== 'object' || value === null) return false;
  return typeof (value as Record<string, unknown>).success === 'boolean';
}

function toLogUrl(url: string | undefined): string {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '';
  }
}

/**
 * CSVダウンロード状態
 */
interface CsvDownloadState {
  readonly isDownloading: boolean;
  readonly currentOperation?: string;
}

/**
 * CSVダウンロード機能のカスタムフック
 * バックグラウンドサービスとの通信を管理
 */
export const useCsvDownload = () => {
  const [state, setState] = useState<CsvDownloadState>({
    isDownloading: false
  });
  const executionIdRef = useRef<string | undefined>(undefined);

  /**
   * ダウンロード状態の更新
   */
  const updateState = useCallback((newState: Partial<CsvDownloadState>) => {
    setState(prevState => ({ ...prevState, ...newState }));
  }, []);

  /**
   * アクティブなタブを取得
   */
  const getActiveTab = async (): Promise<{ id: number; url: string }> => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    
    if (!tab?.id || !tab.url) {
      throw new Error('アクティブなタブが見つかりません');
    }

    console.log('アクティブなタブ:', { id: tab.id, url: toLogUrl(tab.url) });
    return { id: tab.id, url: tab.url };
  };

  /**
   * 楽天証券サイトの検証
   */
  const validateRakutenSite = (url?: string): void => {
    if (!url || !RakutenUtils.isRakutenSecurities(url)) {
      console.log('現在のURL:', toLogUrl(url));
      throw new Error('楽天証券のサイトで使用してください');
    }
  };

  /**
   * ダウンロードリクエストの送信
   */
  const sendDownloadRequest = async (
    selectedOptions: Set<CsvDownloadType>,
    tabId: number,
    executionId: string
  ): Promise<DownloadResponse> => {
    const message: CsvDownloadMessage = {
      action: 'download-csv-request',
      payload: {
        selectedOptions: Array.from(selectedOptions),
        tabId,
        executionId
      }
    };
    const rawResponse: unknown = await chrome.runtime.sendMessage(message);

    if (!rawResponse) {
      throw new Error('バックグラウンドサービスから応答がありません');
    }

    if (isDownloadResponse(rawResponse)) {
      return rawResponse;
    }

    return { success: false, error: toActionableErrorMessage('不正なレスポンス形式です'), code: 'background-no-response' };
  };

  /**
   * ダウンロードエラーの処理
   */
  const handleDownloadError = (error: unknown): DownloadResponse => {
    let errorMessage = toActionableErrorMessage();

    if (error instanceof Error) {
      if (error.message.includes('Could not establish connection')) {
        errorMessage = toActionableErrorMessage(error.message);
      } else if (error.message.includes('Extension context invalidated')) {
        errorMessage = toActionableErrorMessage(error.message);
      } else if (error.message.includes('楽天証券')) {
        errorMessage = toActionableErrorMessage(error.message);
      } else {
        errorMessage = error.message.includes('予期しないエラー')
          ? toActionableErrorMessage(error.message)
          : toActionableErrorMessage('予期しないエラー: ' + error.message);
      }
    } else if (typeof error === 'string') {
      errorMessage = toActionableErrorMessage(error);
    }

    return {
      success: false,
      error: errorMessage
    };
  };

  /**
   * 進捗の問い合わせを開始する
   */
  const startProgressPolling = useCallback((executionId: string, total: number) => {
    let current = 1;
    const timer = window.setInterval(() => {
      if (executionIdRef.current !== executionId) {
        window.clearInterval(timer);
        return;
      }
      void chrome.runtime
        .sendMessage({ action: 'download-progress-request', payload: { executionId } })
        .then((raw: unknown) => {
          if (executionIdRef.current !== executionId || typeof raw !== 'object' || raw === null) {
            return;
          }
          const { completed, total: reportedTotal } = raw as {
            completed?: unknown;
            total?: unknown;
          };
          if (typeof completed !== 'number' || !Number.isInteger(completed) || reportedTotal !== total) {
            return;
          }
          const next = Math.min(completed + 1, total);
          if (next <= current) return;
          current = next;
          if (current === total) window.clearInterval(timer);
          updateState({ currentOperation: `${current}/${total}件目 取得中...` });
        })
        .catch(() => undefined);
    }, 200);
    return () => window.clearInterval(timer);
  }, [updateState]);

  /**
   * 取得の中止をバックグラウンドへ伝える
   */
  const cancelDownload = useCallback(() => {
    const executionId = executionIdRef.current;
    if (!executionId) {
      return;
    }
    executionIdRef.current = undefined;
    updateState({ currentOperation: '中止中...' });
    void chrome.runtime
      .sendMessage({ action: 'cancel-csv-download', payload: { executionId } })
      .catch(() => undefined);
  }, [updateState]);

  /**
   * CSVダウンロードの実行
   */
  const downloadCsv = useCallback(async (
    selectedOptions: Set<CsvDownloadType>
  ): Promise<DownloadResponse> => {
    if (state.isDownloading) {
      return { success: false, error: toActionableErrorMessage('ダウンロードが既に実行中です'), code: 'already-running' };
    }

    const executionId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    executionIdRef.current = executionId;
    const total = selectedOptions.size;

    updateState({
      isDownloading: true,
      currentOperation: total > 0 ? `1/${total}件目 取得中...` : 'ダウンロード準備中...'
    });

    console.log(`CSVダウンロード開始: ${Array.from(selectedOptions).join(', ')}`);

    const stopPolling = total > 1 ? startProgressPolling(executionId, total) : undefined;

    try {
      const activeTab = await getActiveTab();
      if (executionIdRef.current !== executionId) {
        return { success: false, error: toActionableErrorMessage(undefined, 'cancelled'), code: 'cancelled' };
      }

      validateRakutenSite(activeTab.url);

      const response = await sendDownloadRequest(selectedOptions, activeTab.id, executionId);

      console.log('バックグラウンドサービスからの応答:', response);
      if (!response.success) {
        return {
          success: false,
          error: toActionableErrorMessage(response.error, response.code),
          code: response.code
        };
      }
      return response;

    } catch (error) {
      console.error(`CSVダウンロードエラー:`, error);
      return handleDownloadError(error);
    } finally {
      stopPolling?.();
      executionIdRef.current = undefined;
      updateState({
        isDownloading: false,
        currentOperation: undefined
      });
    }
  }, [state.isDownloading, updateState, startProgressPolling]);

  return {
    isDownloading: state.isDownloading,
    currentOperation: state.currentOperation,
    downloadCsv,
    cancelDownload
  };
};
