// @vitest-environment node

import { describe, it, expect } from 'vitest'
import { toActionableErrorMessage, toActionableErrorCode } from './actionableErrors'

describe('toActionableErrorMessage', () => {
  it.each([
    ['タブの再読み込みがタイムアウトしました', 'tab-reload-timeout'],
    ['ステップ群の実行がタイムアウトしました', 'step-timeout'],
  ])('%s の案内はコードから選んだ案内と一致し、呼び出し元でも変わらない', (raw, code) => {
    expect(toActionableErrorCode(raw)).toBe(code)
    const message = toActionableErrorMessage(raw)
    expect(message).toBe(toActionableErrorMessage(undefined, code))
    expect(toActionableErrorMessage(message, code)).toBe(message)
  })

  it('中止はそのまま返す', () => {
    expect(toActionableErrorMessage('取得を中止しました', 'cancelled')).toBe('取得を中止しました')
  })

  it('content-script-missing は再読み込み案内になる', () => {
    expect(toActionableErrorMessage('Receiving end does not exist', 'content-script-missing')).toContain('再読み込み')
    expect(toActionableErrorMessage('Receiving end does not exist', 'content-script-missing')).toContain('もう一度お試しください')
  })

  it('楽天証券外はタブを開く案内になる', () => {
    const message = toActionableErrorMessage('楽天証券のタブではありません', 'not-rakuten-tab')
    expect(message).toContain('楽天証券のサイトで使用してください')
    expect(message).toContain('もう一度お試しください')
  })

  it('タブが無いときは開いたまま試す案内になる', () => {
    const message = toActionableErrorMessage('ターゲットタブが見つかりません', 'target-tab-missing')
    expect(message).toContain('見つかりませんでした')
    expect(message).toContain('もう一度お試しください')
  })

  it('ログイン待ちはログイン案内になる', () => {
    expect(toActionableErrorMessage('ログインが完了しませんでした', 'login-required')).toContain('ログイン')
  })

  it('横取りなしは技術文言を出さずに再試行案内になる', () => {
    const message = toActionableErrorMessage('横取りなし / method=不明 / status=なし / contentType=不明', 'intercept-missing')
    expect(message).toContain('もう一度お試しください')
    expect(message).not.toContain('横取りなし')
    expect(message).not.toContain('method=不明')
  })

  it('英語ステップIDは利用者向け文言に含めない', () => {
    const message = toActionableErrorMessage('ステップ navigate-to-page の要素待ちがタイムアウトしました')
    expect(message).toContain('もう一度お試しください')
    expect(message).not.toContain('navigate-to-page')
  })

  it('URLやクエリは画面に出さない', () => {
    const message = toActionableErrorMessage('https://example.com/csv?secret=leak failed')
    expect(message).not.toContain('secret')
    expect(message).not.toContain('http')
    expect(message).toContain('もう一度お試しください')
  })

  it('未対応は更新確認の案内になる', () => {
    expect(toActionableErrorMessage('未対応のダウンロードタイプです: x', 'unsupported')).toContain('拡張機能')
  })
})

describe('toActionableErrorCode', () => {
  it('主な技術文言からコードを推定する', () => {
    expect(toActionableErrorCode('取得を中止しました')).toBe('cancelled')
    expect(toActionableErrorCode('Receiving end does not exist')).toBe('content-script-missing')
    expect(toActionableErrorCode('横取りなし / method=不明')).toBe('intercept-missing')
    expect(toActionableErrorCode('ターゲットタブが見つかりません')).toBe('target-tab-missing')
  })
})
