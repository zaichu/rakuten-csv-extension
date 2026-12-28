/**
 * 進捗表示の props
 * このコンポーネントは受け取った props を描画するだけ
 */
export interface ProgressDisplayProps {
  readonly currentOperation?: string;
}

/**
 * 進捗表示コンポーネント（見た目のみ）
 */
export const ProgressDisplay = ({
  currentOperation,
}: ProgressDisplayProps) => {
  return (
    <>
      <span className="spinner-xs" role="status"><span className="sr-only">読み込み中...</span></span>
      <span>{currentOperation || 'ダウンロード中...'}</span>
    </>
  );
};
