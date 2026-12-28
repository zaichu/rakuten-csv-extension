import { render, screen, fireEvent, within, waitFor, act } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import RakutenCsvExtensionApp from './RakutenCsvExtensionApp'
import { mockChrome } from '../tests/setup'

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
    expect(screen.getByRole('button', { name: /1\/1件目/ })).toContainElement(screen.getByText(/1\/1件目/))

    fireEvent.click(screen.getByRole('button', { name: '中止' }))
    const cancelCall = mockSendMessage.mock.calls.find((call) => call[0].action === 'cancel-csv-download')
    expect(cancelCall).toBeDefined()

    await act(async () => {
      downloadResolve({ success: false, error: '取得を中止しました', code: 'cancelled' })
    })
    expect(await screen.findByText('取得を中止しました')).toBeInTheDocument()
  })
})

describe('RakutenCsvExtensionApp ダウンロード実行', () => {
  const mockTabsQuery = mockChrome.tabs.query as unknown as ReturnType<typeof vi.fn>
  const mockSendMessage = mockChrome.runtime.sendMessage as unknown as ReturnType<typeof vi.fn>
  const mockTabsCreate = mockChrome.tabs.create as unknown as ReturnType<typeof vi.fn>
  const rakutenTab = { id: 1, url: 'https://member.rakuten-sec.co.jp/app/' }

  beforeEach(() => {
    mockTabsQuery.mockReset()
    mockSendMessage.mockReset()
    mockTabsCreate.mockReset()
    mockTabsQuery.mockResolvedValue([rakutenTab])
  })

  function selectDividend(): void {
    fireEvent.click(screen.getByRole('checkbox', { name: /配当金・分配金/ }))
  }

  function clickDownload(): void {
    fireEvent.click(screen.getByRole('button', { name: /CSV ダウンロード \(1件\)/ }))
  }

  it('成功すると選択が消えて保存開始を通知する', async () => {
    mockSendMessage.mockResolvedValue({ success: true })
    render(<RakutenCsvExtensionApp />)
    selectDividend()
    clickDownload()

    expect(await screen.findByRole('alert')).toHaveTextContent(/保存.*開始/)
    await waitFor(() => {
      expect(screen.getByRole('checkbox', { name: /配当金・分配金/ })).not.toBeChecked()
    })
  })

  it('失敗すると選択を残して失敗表示になる', async () => {
    mockSendMessage.mockResolvedValue({ success: false, error: '取得に失敗しました' })
    render(<RakutenCsvExtensionApp />)
    selectDividend()
    clickDownload()

    expect(await screen.findByText('取得に失敗しました。もう一度お試しください。')).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: /配当金・分配金/ })).toBeChecked()
  })

  it('一部の保存後に失敗したら失敗分と未着手分だけを同じ順で再要求する', async () => {
    const requests: string[][] = []
    mockSendMessage.mockImplementation(async ({ action, payload }) => {
      if (action !== 'download-csv-request') return null
      requests.push(payload.selectedOptions)
      return requests.length === 1 ? { success: false, completed: 1 } : { success: true }
    })
    render(<RakutenCsvExtensionApp />)
    selectDividend()
    const [stock, fund] = screen.getAllByRole('checkbox')
    fireEvent.click(fund)
    fireEvent.click(stock)
    fireEvent.click(screen.getByRole('button', { name: /CSV ダウンロード/ }))
    await screen.findByRole('alert')
    fireEvent.click(screen.getByRole('button', { name: /CSV ダウンロード/ }))
    await waitFor(() => expect(requests).toHaveLength(2))
    expect(requests).toEqual([['dividend', 'fundbalance', 'assetbalance'], ['fundbalance', 'assetbalance']])
  })

  it('開き直して実行中の選択と進捗を復元し、同じ取得を中止できる', async () => {
    const executionId = 'before-reopen'
    let finish!: (response: unknown) => void
    const result = new Promise(resolve => { finish = resolve })
    mockSendMessage.mockImplementation(async ({ action, payload }) => {
      if (action === 'download-progress-request' && payload.tabId === rakutenTab.id) {
        return { success: true, executionId, completed: 1, total: 2, selectedOptions: ['fundbalance', 'dividend'] }
      }
      if (action === 'download-result-request' && payload.tabId === rakutenTab.id) return result
      if (action === 'cancel-csv-download' && payload.executionId === executionId) {
        finish({ success: false, code: 'cancelled', completed: 1 })
      }
    })
    render(<RakutenCsvExtensionApp />)
    const cancel = await screen.findByRole('button', { name: '中止' })
    expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(2)
    expect(screen.getAllByText(/2\/2件目/).length).toBeGreaterThan(0)
    fireEvent.click(cancel)
    await screen.findByRole('alert')
    expect(screen.getByRole('checkbox', { checked: true })).toHaveAccessibleName(/配当金・分配金/)
    expect(mockSendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'download-csv-request' }))
  })

  it('通信例外は予期しないエラー表示になる', async () => {
    mockSendMessage.mockRejectedValue(new Error('boom'))
    render(<RakutenCsvExtensionApp />)
    selectDividend()
    clickDownload()

    expect(await screen.findByText(/予期しないエラーが発生しました.*boom/)).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: /配当金・分配金/ })).toBeChecked()
  })

  it('実行中は進捗が出て応答後に保存開始を通知する', async () => {
    let resolveSend!: (value: unknown) => void
    mockSendMessage.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSend = resolve
        })
    )
    render(<RakutenCsvExtensionApp />)
    selectDividend()
    clickDownload()

    expect(await screen.findAllByText(/1\/1件目/)).not.toHaveLength(0)

    await act(async () => {
      resolveSend({ success: true, message: '完了' })
    })
    expect(await screen.findByRole('alert')).toHaveTextContent(/保存.*開始/)
  })

  it('楽天証券を開く操作でトップページを開く', () => {
    render(<RakutenCsvExtensionApp />)
    fireEvent.click(screen.getByRole('link', { name: /楽天証券を開く/ }))
    expect(mockTabsCreate).toHaveBeenCalledWith({ url: 'https://www.rakuten-sec.co.jp' })
  })

  it('証券Webを開く操作で証券Webを開く', () => {
    mockTabsCreate.mockResolvedValue({ id: 2 })
    render(<RakutenCsvExtensionApp />)
    fireEvent.click(screen.getByRole('link', { name: /証券Webを開く/ }))
    expect(mockTabsCreate).toHaveBeenCalledWith({ url: 'https://shoken-webapp.pages.dev' })
  })

  it('証券Webを開けないときは記録して落ちない', async () => {
    mockTabsCreate.mockRejectedValue(new Error('denied'))
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      render(<RakutenCsvExtensionApp />)
      fireEvent.click(screen.getByRole('link', { name: /証券Webを開く/ }))

      await waitFor(() => {
        expect(errorSpy).toHaveBeenCalledWith(
          '証券Webページを開く際にエラーが発生しました:',
          expect.any(Error)
        )
      })
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('キーボード操作でもリンクを開く', () => {
    render(<RakutenCsvExtensionApp />)
    fireEvent.keyDown(screen.getByRole('link', { name: /楽天証券を開く/ }), { key: 'Enter' })
    expect(mockTabsCreate).toHaveBeenCalledWith({ url: 'https://www.rakuten-sec.co.jp' })
  })
})
