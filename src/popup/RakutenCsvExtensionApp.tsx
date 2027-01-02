import React, { useState, useCallback, useEffect, useRef } from 'react';
import {
  Header,
  Footer,
  IconLabel,
  Message,
  CategorySection,
  ProgressDisplay,
  SelectionSummary,
  DOWNLOAD_OPTIONS,
  CATEGORIZED_OPTIONS,
  CATEGORY_META,
} from '../components';
import { useApplicationMessage, useCsvDownload } from '../hooks';
import { RakutenUtils } from '../utils';
import type { CsvDownloadType, DownloadResponse } from '../types';
import type { DownloadCategory } from '../components/downloadOptions';

/**
 * 楽天証券CSV拡張機能のメインアプリケーション
 * 完全にリファクタリングされたバージョン
 */
const RakutenCsvExtensionApp: React.FC = () => {
  const actionsRef = useRef<HTMLDivElement>(null);
  const { message, showError, showSuccess, clearMessage } = useApplicationMessage({
    autoCloseDuration: 3000
  });
  const {
    isDownloading,
    currentOperation,
    reconnect,
    downloadCsv,
    cancelDownload
  } = useCsvDownload();

  // 選択されたオプションの状態管理
  const [selectedOptions, setSelectedOptions] = useState<Set<CsvDownloadType>>(
    new Set()
  );

  const finishDownload = useCallback((result: DownloadResponse) => {
    if (result.success) {
      showSuccess('保存を開始しました');
      setSelectedOptions(new Set());
      return;
    }
    const { completed = 0 } = result;
    if (completed > 0) {
      setSelectedOptions(prev => new Set([...prev].slice(completed)));
    }
    const saved = completed > 0 ? `${completed}件の保存を開始しました。` : '';
    showError(saved + (result.error || 'ダウンロードに失敗しました'));
  }, [showError, showSuccess]);

  useEffect(() => reconnect(setSelectedOptions, finishDownload), [reconnect, finishDownload]);

  /**
   * 個別チェックボックスの変更処理
   */
  const handleOptionChange = useCallback((optionId: CsvDownloadType) => {
    setSelectedOptions(prev => {
      const newSet = new Set(prev);
      if (newSet.has(optionId)) {
        newSet.delete(optionId);
      } else {
        newSet.add(optionId);
      }
      return newSet;
    });
  }, []);

  /**
   * カテゴリ全体の選択/解除
   */
  const handleCategoryToggle = useCallback((category: string) => {
    const categoryOptions = CATEGORIZED_OPTIONS[category]?.map(opt => opt.id) || [];
    const allSelected = categoryOptions.every(id => selectedOptions.has(id));

    setSelectedOptions(prev => {
      const newSet = new Set(prev);

      if (allSelected) {
        // 全て選択されている場合は解除
        categoryOptions.forEach(id => newSet.delete(id));
      } else {
        // 一部または未選択の場合は全て選択
        categoryOptions.forEach(id => newSet.add(id));
      }

      return newSet;
    });
  }, [selectedOptions]);

  /**
   * 全選択/全解除の処理
   */
  const handleSelectAll = useCallback(() => {
    const allOptions = DOWNLOAD_OPTIONS.map(opt => opt.id);
    const allSelected = allOptions.every(id => selectedOptions.has(id));

    if (allSelected) {
      setSelectedOptions(new Set());
    } else {
      setSelectedOptions(new Set(allOptions));
    }
  }, [selectedOptions]);

  /**
   * CSVダウンロード処理
   */
  const handleDownload = useCallback(async (): Promise<void> => {
    clearMessage();

    if (selectedOptions.size === 0) {
      showError('ダウンロードするオプションを選択してください');
      return;
    }

    try {
      finishDownload(await downloadCsv(selectedOptions));
    } catch (error) {
      showError(error instanceof Error ? error.message : '予期しないエラーが発生しました');
    }
  }, [selectedOptions, downloadCsv, clearMessage, showError, finishDownload]);

  /**
   * 楽天証券ページを開く
   */
  const handleOpenRakutenPage = useCallback((): void => {
    RakutenUtils.openRakutenPage();
  }, []);

  /**
   * 証券Webページを開く
   */
  const handleOpenShokenWebPage = useCallback(async (): Promise<void> => {
    try {
      await RakutenUtils.openShokenWebPage();
    } catch (error) {
      console.error('証券Webページを開く際にエラーが発生しました:', error);
    }
  }, []);

  const handleMainFocus = ({ target }: React.FocusEvent<HTMLElement>) => {
    const actions = actionsRef.current;
    if (!actions || !target.matches(':focus-visible')) return;

    const item = target.closest('.option-row') ?? target;
    if (item.getBoundingClientRect().bottom > actions.getBoundingClientRect().top) {
      item.scrollIntoView({ block: 'start' });
    }
  };

  const handleLinkKeyDown = useCallback(
    (handler: () => void) => (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        handler();
      }
    },
    []
  );

  /**
   * ダウンロードボタンの内容を取得
   */
  const getDownloadButtonContent = useCallback(() => {
    if (isDownloading) {
      return <ProgressDisplay currentOperation={currentOperation} />;
    }

    const selectedCount = selectedOptions.size;
    const label = selectedCount > 0 ? `CSV ダウンロード (${selectedCount}件)` : 'CSV ダウンロード';
    return <IconLabel icon="💾" label={label} />;
  }, [isDownloading, currentOperation, selectedOptions.size]);

  return (
    <div className="popup-container">
      <Header title="楽天証券 CSV取得ツール" icon="📈" />

      <main className="popup-main" onFocus={handleMainFocus}>
        {/* クイックアクション */}
        <div className="quick-actions">
          <div
            className="link-row"
            onClick={handleOpenRakutenPage}
            role="link"
            tabIndex={0}
            onKeyDown={handleLinkKeyDown(handleOpenRakutenPage)}
          >
            <span aria-hidden="true">🔗</span>
            <span className="link-text">楽天証券を開く</span>
            <span className="link-ext" aria-hidden="true">↗</span>
          </div>
          <div
            className="link-row"
            onClick={handleOpenShokenWebPage}
            role="link"
            tabIndex={0}
            onKeyDown={handleLinkKeyDown(handleOpenShokenWebPage)}
          >
            <span aria-hidden="true">🔗</span>
            <span className="link-text">証券Webを開く</span>
            <span className="link-ext" aria-hidden="true">↗</span>
          </div>
        </div>

        {/* 選択状況の表示 */}
        <SelectionSummary
          selectedCount={selectedOptions.size}
          totalCount={DOWNLOAD_OPTIONS.length}
          allSelected={selectedOptions.size === DOWNLOAD_OPTIONS.length}
          isDownloading={isDownloading}
          onSelectAll={handleSelectAll}
        />

        {/* カテゴリ別オプション */}
        {Object.entries(CATEGORIZED_OPTIONS).map(([category, options]) => {
          const selectedInCategory = options.filter(opt => selectedOptions.has(opt.id)).length;
          const meta = CATEGORY_META[category as DownloadCategory];
          return (
            <CategorySection
              key={category}
              category={category}
              options={options}
              categoryLabel={meta?.label || category}
              categoryIcon={meta?.icon || '📋'}
              selectedInCategory={selectedInCategory}
              allInCategorySelected={selectedInCategory === options.length}
              selectedOptions={selectedOptions}
              isDownloading={isDownloading}
              onOptionChange={handleOptionChange}
              onCategoryToggle={handleCategoryToggle}
            />
          );
        })}
      </main>

      <div ref={actionsRef} className="shrink-0 px-3 pb-1 sticky bottom-0 bg-[#f0f4f8]">
        {/* ダウンロードボタン */}
        <div className="mb-2 mt-1 flex gap-2">
          <button
            className={selectedOptions.size > 0 && !isDownloading ? 'cta-active' : 'cta-disabled'}
            onClick={handleDownload}
            disabled={isDownloading || selectedOptions.size === 0}
            type="button"
          >
            {getDownloadButtonContent()}
          </button>
          {isDownloading && (
            <button
              className="cta-active w-[72px] shrink-0"
              onClick={cancelDownload}
              type="button"
            >
              中止
            </button>
          )}
        </div>

        {/* メッセージ表示 */}
        {message && (
          <div className="mb-1">
            <Message
              type={message.type}
              content={message.content}
              onClose={clearMessage}
            />
          </div>
        )}
      </div>

      <Footer version={__APP_VERSION__} />
    </div>
  );
};

export default RakutenCsvExtensionApp;
