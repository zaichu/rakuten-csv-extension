import { render, screen, fireEvent, within, act } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import { mockChrome } from '../tests/setup'
import RakutenCsvExtensionApp from './RakutenCsvExtensionApp'

// RakutenCsvExtensionApp は描画時に __APP_VERSION__ グローバルを参照する。
// vitest.config.ts には define が無いためテスト側でスタブする。
vi.stubGlobal('__APP_VERSION__', 'test-version')

/**
 * Issue #70 分割前の振る舞いを固定する characterization test。
 * リファクタ前後で1文字も変更せずに通り続けることが成功条件。
 */
describe('RakutenCsvExtensionApp characterization', () => {
  it('初期表示でカテゴリ見出し・アイコン・各オプションのチェックボックスが表示される', () => {
    const { container } = render(<RakutenCsvExtensionApp />)

    // カテゴリ見出しとアイコン
    expect(screen.getByText('ポートフォリオ')).toBeInTheDocument()
    expect(screen.getByText('取引履歴')).toBeInTheDocument()
    expect(screen.getByText('収益情報')).toBeInTheDocument()
    // 📈 は Header アイコンとポートフォリオのカテゴリアイコンで複数存在する
    expect(screen.getAllByText('📈').length).toBeGreaterThanOrEqual(2)
    // 📊 はカテゴリアイコン(取引履歴)と assetbalance のオプションアイコンで複数存在する
    expect(screen.getAllByText('📊').length).toBeGreaterThanOrEqual(2)
    expect(screen.getAllByText('💰').length).toBeGreaterThanOrEqual(2)

    // 各オプションのチェックボックス (5件)
    const checkboxes = screen.getAllByRole('checkbox')
    expect(checkboxes).toHaveLength(5)
    // 国内株式ラベルは assetbalance / domesticstock、投資信託ラベルは
    // fundbalance / mutualfund で重複する点も仕様通り
    expect(screen.getAllByText('国内株式')).toHaveLength(2)
    expect(screen.getByText('配当金・分配金')).toBeInTheDocument()
    expect(screen.getAllByText('投資信託')).toHaveLength(2)

    // 初期状態は未選択 (「選択中」テキストは子要素で分割されるため textContent で確認)
    checkboxes.forEach((checkbox) => {
      expect(checkbox).not.toBeChecked()
    })
    expect(container.querySelector('.selection-info')?.textContent).toContain('選択中')
  })

  it('チェックボックスをクリックすると選択状態が変わる', () => {
    const { container } = render(<RakutenCsvExtensionApp />)

    const summary = container.querySelector('.selection-summary')
    expect(summary?.textContent).toContain('選択中')
    expect(summary?.textContent).toContain('0')
    expect(summary?.textContent).toContain('5')

    const dividend = screen.getByRole('checkbox', { name: /配当金・分配金/ })
    fireEvent.click(dividend)

    expect(dividend).toBeChecked()
    expect(container.querySelector('.selection-summary')?.textContent).toContain('1')

    // 選択された行に option-row-selected クラスが付く
    const selectedRows = container.querySelectorAll('.option-row-selected')
    expect(selectedRows).toHaveLength(1)
    expect(selectedRows[0].textContent).toContain('配当金・分配金')

    // もう一度クリックすると解除される
    fireEvent.click(dividend)
    expect(dividend).not.toBeChecked()
    expect(container.querySelector('.selection-summary')?.textContent).toContain('0')
    expect(container.querySelectorAll('.option-row-selected')).toHaveLength(0)
  })

  it('カテゴリの「全選択」ボタンでカテゴリ内が一括選択/解除される', () => {
    const { container } = render(<RakutenCsvExtensionApp />)

    // 取引履歴カテゴリ (国内株式 domesticstock / 投資信託 の2件)
    const transactionSection = container.querySelector('[data-category="transaction"]')
    expect(transactionSection).not.toBeNull()
    const categoryButton = within(transactionSection as HTMLElement).getByRole('button', {
      name: '全選択',
    })

    fireEvent.click(categoryButton)

    // カテゴリ内2件が選択され、他カテゴリは未選択のまま
    expect(container.querySelectorAll('.option-row-selected')).toHaveLength(2)
    expect(
      (transactionSection as HTMLElement).querySelector('.category-count')?.textContent,
    ).toBe('2/2')
    // ボタン表示が「全解除」に変わる
    expect(
      within(transactionSection as HTMLElement).getByRole('button', { name: '全解除' }),
    ).toBeInTheDocument()

    fireEvent.click(
      within(transactionSection as HTMLElement).getByRole('button', { name: '全解除' }),
    )
    expect(container.querySelectorAll('.option-row-selected')).toHaveLength(0)
    expect(
      (transactionSection as HTMLElement).querySelector('.category-count')?.textContent,
    ).toBe('0/2')
  })

  it('全体の「全選択」ボタンで全オプションが一括選択/解除される', () => {
    const { container } = render(<RakutenCsvExtensionApp />)

    const summary = container.querySelector('.selection-summary')
    const selectAllButton = within(summary as HTMLElement).getByRole('button', {
      name: '全選択',
    })

    fireEvent.click(selectAllButton)

    expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(5)
    expect(container.querySelectorAll('.option-row-selected')).toHaveLength(5)
    expect(container.querySelector('.selection-summary')?.textContent).toContain('5')
    expect(
      within(summary as HTMLElement).getByRole('button', { name: '全解除' }),
    ).toBeInTheDocument()

    fireEvent.click(within(summary as HTMLElement).getByRole('button', { name: '全解除' }))
    expect(screen.getAllByRole('checkbox', { checked: false })).toHaveLength(5)
    expect(container.querySelectorAll('.option-row-selected')).toHaveLength(0)
    expect(container.querySelector('.selection-summary')?.textContent).toContain('0')
  })

  it('ダウンロードボタンは未選択時は無効・選択時は有効になる', () => {
    render(<RakutenCsvExtensionApp />)

    const downloadButton = screen.getByRole('button', { name: /CSV ダウンロード/ })
    expect(downloadButton).toBeDisabled()
    expect(downloadButton).toHaveTextContent('CSV ダウンロード')

    fireEvent.click(screen.getByRole('checkbox', { name: /配当金・分配金/ }))

    const enabledButton = screen.getByRole('button', { name: /CSV ダウンロード \(1件\)/ })
    expect(enabledButton).not.toBeDisabled()
  })
})

describe('RakutenCsvExtensionApp の中止', () => {
  it('取得中に中止ボタンが出て進捗がn/m件目になる', async () => {
    const mockTabsQuery = mockChrome.tabs.query as unknown as ReturnType<typeof vi.fn>
    const mockSendMessage = mockChrome.runtime.sendMessage as unknown as ReturnType<typeof vi.fn>
    mockTabsQuery.mockResolvedValue([{ id: 7, url: 'https://member.rakuten-sec.co.jp/app/' }])
    let downloadResolve!: (value: unknown) => void
    mockSendMessage.mockImplementation((message: { action?: string }) => {
      if (message.action === 'download-csv-request') {
        return new Promise((resolve) => {
          downloadResolve = resolve
        })
      }
      return Promise.resolve({ success: true })
    })

    render(<RakutenCsvExtensionApp />)
    fireEvent.click(screen.getByRole('checkbox', { name: /配当金・分配金/ }))
    fireEvent.click(screen.getByRole('button', { name: /CSV ダウンロード \(1件\)/ }))

    expect(await screen.findByRole('button', { name: '中止' })).toBeInTheDocument()
    expect((await screen.findAllByText(/1\/1件目/)).length).toBeGreaterThanOrEqual(1)

    fireEvent.click(screen.getByRole('button', { name: '中止' }))
    const cancelCall = mockSendMessage.mock.calls.find((call) => call[0].action === 'cancel-csv-download')
    expect(cancelCall).toBeDefined()

    await act(async () => {
      downloadResolve({ success: false, error: '取得を中止しました', code: 'cancelled' })
    })
    expect(await screen.findByText('取得を中止しました')).toBeInTheDocument()
  })
})
