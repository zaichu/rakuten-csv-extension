import { useState, useCallback, useEffect, useRef } from 'react';
import type { ApplicationMessage } from '../types';

/**
 * メッセージ管理の設定
 */
interface MessageConfig {
  readonly autoCloseDuration?: number;
}

/**
 * アプリケーションメッセージ管理のカスタムフック
 * メッセージの表示、自動削除を提供
 */
export const useApplicationMessage = (config: MessageConfig = {}) => {
  const { autoCloseDuration = 5000 } = config;

  const [message, setMessage] = useState<ApplicationMessage | null>(null);
  const timeoutRef = useRef<number | null>(null);

  /**
   * タイマーをクリア
   */
  const clearTimer = useCallback(() => {
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  const clearMessage = useCallback(() => {
    clearTimer();
    setMessage(null);
  }, [clearTimer]);

  const showSuccess = useCallback((content: string) => {
    clearTimer();
    setMessage({ type: 'success', content, timestamp: new Date() });
    timeoutRef.current = window.setTimeout(() => setMessage(null), autoCloseDuration);
  }, [autoCloseDuration, clearTimer]);

  const showError = useCallback((content: string) => {
    clearTimer();
    setMessage({ type: 'error', content, timestamp: new Date() });
  }, [clearTimer]);

  useEffect(() => clearTimer, [clearTimer]);

  return { message, clearMessage, showSuccess, showError };
};
