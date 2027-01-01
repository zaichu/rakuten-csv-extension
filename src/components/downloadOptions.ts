import type { CsvDownloadType } from '../types';

/**
 * ダウンロードオプションのカテゴリ
 */
export type DownloadCategory = 'portfolio' | 'transaction' | 'income';

/**
 * CSV ダウンロードオプション
 */
export interface DownloadOption {
  readonly id: CsvDownloadType;
  readonly label: string;
  readonly icon: string;
}

/**
 * カテゴリの表示定義（ラベル・アイコンを1箇所に統合）
 */
export const CATEGORY_META: Record<DownloadCategory, { readonly label: string; readonly icon: string }> = {
  portfolio: { label: 'ポートフォリオ', icon: '📈' },
  transaction: { label: '取引履歴', icon: '📊' },
  income: { label: '収益情報', icon: '💰' },
} as const;

const optionsByCategory = {
  portfolio: [
    { id: 'assetbalance', label: '国内株式', icon: '📊' },
    { id: 'fundbalance', label: '投資信託', icon: '📊' },
  ],
  income: [
    { id: 'dividend', label: '配当金・分配金', icon: '💰' },
  ],
  transaction: [
    { id: 'domesticstock', label: '国内株式', icon: '📋' },
    { id: 'mutualfund', label: '投資信託', icon: '📋' },
  ],
} as const satisfies Record<DownloadCategory, readonly DownloadOption[]>;

export const CATEGORIZED_OPTIONS: Record<string, readonly DownloadOption[]> = optionsByCategory;
export const DOWNLOAD_OPTIONS = Object.values(optionsByCategory).flat();

type MissingDownloadOption = Exclude<CsvDownloadType, (typeof DOWNLOAD_OPTIONS)[number]['id']>;
const _downloadOptionsCoverAllCsvTypes: [MissingDownloadOption] extends [never] ? true : never = true;
void _downloadOptionsCoverAllCsvTypes;
