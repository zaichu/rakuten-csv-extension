import { renderHook, act } from '@testing-library/react'
import { vi, expect, describe, it, beforeEach, afterEach } from 'vitest'
import { mockChrome } from '../tests/setup'
import { useCsvDownload } from './useCsvDownload'

const mockTabsQuery = mockChrome.tabs.query as ReturnType<typeof vi.fn>
const mockSendMessage = mockChrome.runtime.sendMessage as ReturnType<typeof vi.fn>

const rakutenTab = { id: 1, url: 'https://member.rakuten-sec.co.jp/app/' }

describe('useCsvDownload', () => {
  it('未選択時は Chrome API を呼ばずエラーになる', async () => {
    const { result } = renderHook(() => useCsvDownload())

    let response
    await act(async () => {
      response = await result.current.downloadCsv(new Set())
    })

    expect(mockSendMessage).not.toHaveBeenCalled()
    expect(response).toMatchObject({ success: false })
  })

  it('楽天証券タブで選択済みの場合、selectedOptions は配列として background に送信される', async () => {
    mockTabsQuery.mockResolvedValue([rakutenTab])
    mockSendMessage.mockResolvedValue({ success: true, message: '完了' })

    const { result } = renderHook(() => useCsvDownload())

    await act(async () => {
      await result.current.downloadCsv(new Set(['dividend', 'domesticstock'] as const))
    })

    expect(mockSendMessage).toHaveBeenCalledOnce()
    const call = mockSendMessage.mock.calls[0][0]
    expect(Array.isArray(call.payload.selectedOptions)).toBe(true)
    expect(call.payload.selectedOptions).toEqual(expect.arrayContaining(['dividend', 'domesticstock']))
    expect(call.payload.interceptNonce).toBeUndefined()
  })

  it('background response が不正形状の場合、失敗レスポンスになる', async () => {
    mockTabsQuery.mockResolvedValue([rakutenTab])
    mockSendMessage.mockResolvedValue({ foo: 'bar' })

    const { result } = renderHook(() => useCsvDownload())

    let response
    await act(async () => {
      response = await result.current.downloadCsv(new Set(['dividend'] as const))
    })

    expect(response).toMatchObject({ success: false })
  })

  it('アクティブタブのログはクエリを含まない', async () => {
    const fullUrl = 'https://member.rakuten-sec.co.jp/app/?BV_SessionID=abc123&eventType=init'
    mockTabsQuery.mockResolvedValue([{ id: 1, url: fullUrl }])
    mockSendMessage.mockResolvedValue({ success: true, message: '完了' })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    try {
      const { result } = renderHook(() => useCsvDownload())
      await act(async () => {
        await result.current.downloadCsv(new Set(['dividend'] as const))
      })

      const logged = logSpy.mock.calls.flat()
      expect(logged.some((arg) => typeof arg === 'string' && arg.includes(fullUrl))).toBe(false)
      expect(logged.some((arg) => typeof arg === 'string' && arg.includes('BV_SessionID'))).toBe(false)
      const activeTabCall = logSpy.mock.calls.find((args) => args[0] === 'アクティブなタブ:')
      expect(activeTabCall?.[1]).toEqual({ id: 1, url: 'https://member.rakuten-sec.co.jp/app/' })
    } finally {
      logSpy.mockRestore()
    }
  })

  it('サイト検証のログはクエリを含まない', async () => {
    const fullUrl = 'https://example.com/page?token=secret'
    mockTabsQuery.mockResolvedValue([{ id: 1, url: fullUrl }])
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    try {
      const { result } = renderHook(() => useCsvDownload())
      let response
      await act(async () => {
        response = await result.current.downloadCsv(new Set(['dividend'] as const))
      })

      expect(response).toMatchObject({ success: false })
      const logged = logSpy.mock.calls.flat()
      expect(logged.some((arg) => typeof arg === 'string' && arg.includes(fullUrl))).toBe(false)
      expect(logged.some((arg) => typeof arg === 'string' && arg.includes('token=secret'))).toBe(false)
    } finally {
      logSpy.mockRestore()
    }
  })

  it('応答がなければ再読み込み案内の失敗になる', async () => {
    mockTabsQuery.mockResolvedValue([rakutenTab])
    mockSendMessage.mockResolvedValue(undefined)

    const { result } = renderHook(() => useCsvDownload())

    let response
    await act(async () => {
      response = await result.current.downloadCsv(new Set(['dividend'] as const))
    })

    expect(response).toMatchObject({ success: false })
  })

  it('タブ検索中に中止したら検索完了後も取得を開始しない', async () => {
    let resolveQuery!: (tabs: typeof rakutenTab[]) => void
    mockTabsQuery.mockReturnValueOnce(new Promise((resolve) => { resolveQuery = resolve }))
    mockSendMessage.mockResolvedValue({ success: true })
    const { result } = renderHook(() => useCsvDownload())

    let response
    await act(async () => {
      const pending = result.current.downloadCsv(new Set(['assetbalance']))
      result.current.cancelDownload()
      resolveQuery([rakutenTab])
      response = await pending
    })

    expect(mockSendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'download-csv-request' }))
    expect(response).toMatchObject({ success: false, code: 'cancelled' })
    expect(result.current.isDownloading).toBe(false)
  })

  it('中止で同じexecutionIdの中止を送る', async () => {
    mockTabsQuery.mockResolvedValue([rakutenTab])
    let downloadExecutionId: string | undefined
    let downloadResolve!: (value: unknown) => void
    mockSendMessage.mockImplementation((message: { action?: string; payload?: { executionId?: string } }) => {
      if (message.action === 'download-csv-request') {
        downloadExecutionId = message.payload?.executionId
        return new Promise((resolve) => {
          downloadResolve = resolve
        })
      }
      return Promise.resolve({ success: true })
    })

    const { result } = renderHook(() => useCsvDownload())
    let pending: Promise<{ success: boolean }> | undefined
    await act(async () => {
      pending = result.current.downloadCsv(new Set(['dividend'] as const)) as Promise<{ success: boolean }>
      await Promise.resolve()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(downloadExecutionId).toBeDefined()
    expect(result.current.isDownloading).toBe(true)
    expect(result.current.currentOperation).toContain('1/1件目')

    await act(async () => {
      result.current.cancelDownload()
      await Promise.resolve()
    })

    const cancelCall = mockSendMessage.mock.calls.find((call) => call[0].action === 'cancel-csv-download')
    expect(cancelCall).toBeDefined()
    expect(cancelCall?.[0].payload.executionId).toBe(downloadExecutionId)
    expect(result.current.currentOperation).toContain('中止中')

    await act(async () => {
      downloadResolve({ success: false, error: '取得を中止しました', code: 'cancelled' })
      const response = (await pending) as unknown as { success: boolean; code?: string }
      expect(response).toMatchObject({ success: false, code: 'cancelled' })
    })
    expect(result.current.isDownloading).toBe(false)
  })

  it('進捗の問い合わせでn/m件目を出す', async () => {
    vi.useFakeTimers()
    try {
      mockTabsQuery.mockResolvedValue([rakutenTab])
      let downloadResolve!: (value: unknown) => void
      mockSendMessage.mockImplementation((message: { action?: string }) => {
        if (message.action === 'download-csv-request') {
          return new Promise((resolve) => {
            downloadResolve = resolve
          })
        }
        if (message.action === 'download-progress-request') {
          return Promise.resolve({ success: true, completed: 1, total: 2 })
        }
        return Promise.resolve({ success: false })
      })

      const { result } = renderHook(() => useCsvDownload())
      let pending: Promise<unknown> | undefined
      await act(async () => {
        pending = result.current.downloadCsv(new Set(['dividend', 'domesticstock'] as const))
      })
      expect(result.current.currentOperation).toContain('1/2件目')

      await act(async () => {
        await vi.advanceTimersByTimeAsync(200)
      })
      expect(result.current.currentOperation).toContain('2/2件目')

      await act(async () => {
        downloadResolve({ success: true, message: '完了' })
        await pending
      })
      expect(result.current.isDownloading).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('進捗の更新', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mockTabsQuery.mockResolvedValue([rakutenTab])
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  async function start(total: 1 | 2 | 3) {
    let resolveDownload!: (value: unknown) => void
    const progress = vi.fn()
    mockSendMessage.mockImplementation(({ action }) => {
      if (action === 'download-csv-request') return new Promise(resolve => { resolveDownload = resolve })
      if (action === 'download-progress-request') return progress()
      return Promise.resolve()
    })
    const render = vi.fn(useCsvDownload)
    const { result } = renderHook(render)
    const options = ['assetbalance', 'dividend', 'domesticstock'] as const
    let pending!: Promise<unknown>
    await act(async () => {
      pending = result.current.downloadCsv(new Set(options.slice(0, total)))
    })
    render.mockClear()
    const finish = () => act(async () => {
      resolveDownload({ success: true })
      await pending
    })
    return { result, progress, render, finish }
  }

  it('1件なら進捗を問い合わせない', async () => {
    const { progress, finish } = await start(1)
    progress.mockResolvedValue({ completed: 0, total: 1 })
    await act(() => vi.advanceTimersByTimeAsync(600))
    await finish()
    expect(progress).not.toHaveBeenCalled()
  })

  it('件数が進んだときだけ描画し、最終件では完了を待つだけにする', async () => {
    const { progress, render, result, finish } = await start(3)
    for (const completed of [0, 1, 1, 0, 2, 2]) {
      progress.mockResolvedValue({ completed, total: 3 })
      await act(() => vi.advanceTimersByTimeAsync(200))
    }
    expect(render).toHaveBeenCalledTimes(2)
    expect(progress).toHaveBeenCalledTimes(5)
    expect(result.current.isDownloading).toBe(true)
    await finish()
    expect(result.current.isDownloading).toBe(false)
  })

  it.each(['中止', '完了'])('%s後に届いた進捗は反映しない', async (event) => {
    const { progress, result, finish } = await start(2)
    let reply!: (value: unknown) => void
    progress.mockReturnValue(new Promise(resolve => { reply = resolve }))
    await act(() => vi.advanceTimersByTimeAsync(200))
    if (event === '中止') act(() => result.current.cancelDownload())
    else await finish()
    const operation = result.current.currentOperation
    await act(async () => {
      reply({ completed: 1, total: 2 })
      await vi.advanceTimersByTimeAsync(400)
    })
    expect(result.current.currentOperation).toBe(operation)
    expect(progress).toHaveBeenCalledOnce()
    if (event === '中止') await finish()
  })
})

describe('useCsvDownload エラー文言', () => {
  beforeEach(() => {
    mockTabsQuery.mockReset()
    mockSendMessage.mockReset()
    mockTabsQuery.mockResolvedValue([rakutenTab])
  })

  it('タブがなければ失敗する', async () => {
    mockTabsQuery.mockResolvedValue([])

    const { result } = renderHook(() => useCsvDownload())

    let response
    await act(async () => {
      response = await result.current.downloadCsv(new Set(['dividend'] as const))
    })

    expect(String((response as unknown as { error?: string }).error)).toContain('見つかりません')
  })

  it('接続できないときは拡張機能の再読み込み案内になる', async () => {
    mockSendMessage.mockRejectedValue(
      new Error('Could not establish connection. Receiving end does not exist')
    )

    const { result } = renderHook(() => useCsvDownload())

    let response
    await act(async () => {
      response = await result.current.downloadCsv(new Set(['dividend'] as const))
    })

    expect(response).toMatchObject({ success: false })
    expect(String((response as unknown as { error?: string }).error)).toContain('再読み込み')
  })

  it('実行環境が無効化されたときは再読み込み案内になる', async () => {
    mockSendMessage.mockRejectedValue(new Error('Extension context invalidated.'))

    const { result } = renderHook(() => useCsvDownload())

    let response
    await act(async () => {
      response = await result.current.downloadCsv(new Set(['dividend'] as const))
    })

    expect(String((response as unknown as { error?: string }).error)).toContain('再読み込み')
  })

  it('楽天証券の注意はそのまま返す', async () => {
    mockSendMessage.mockRejectedValue(new Error('楽天証券のサイトで使用してください'))

    const { result } = renderHook(() => useCsvDownload())

    let response
    await act(async () => {
      response = await result.current.downloadCsv(new Set(['dividend'] as const))
    })

    expect(response).toMatchObject({
      success: false,
      error: '楽天証券のサイトで使用してください。楽天証券のタブを開いてからもう一度お試しください。',
    })
  })

  it('文字列の失敗はそのまま返す', async () => {
    mockSendMessage.mockRejectedValue('ただの文字列エラー')

    const { result } = renderHook(() => useCsvDownload())

    let response
    await act(async () => {
      response = await result.current.downloadCsv(new Set(['dividend'] as const))
    })

    expect(response).toMatchObject({ success: false, error: 'ただの文字列エラー。もう一度お試しください。' })
  })

  it('想定外の失敗は予期しないエラーになる', async () => {
    mockSendMessage.mockRejectedValue(new Error('boom'))

    const { result } = renderHook(() => useCsvDownload())

    let response
    await act(async () => {
      response = await result.current.downloadCsv(new Set(['dividend'] as const))
    })

    expect(String((response as unknown as { error?: string }).error)).toContain('予期しないエラー')
  })

  it('実行中の二重起動はすぐ断る', async () => {
    let resolveQuery!: (tabs: typeof rakutenTab[]) => void
    mockTabsQuery.mockImplementation(
      () => new Promise<typeof rakutenTab[]>((resolve) => {
        resolveQuery = resolve
      })
    )
    mockSendMessage.mockResolvedValue({ success: true })

    const { result } = renderHook(() => useCsvDownload())

    let pending!: Promise<unknown>
    await act(async () => {
      pending = result.current.downloadCsv(new Set(['dividend'] as const))
    })
    expect(result.current.isDownloading).toBe(true)

    let second
    await act(async () => {
      second = await result.current.downloadCsv(new Set(['dividend'] as const))
    })
    expect(second).toMatchObject({ success: false, error: 'ダウンロードが既に実行中です。しばらく待ってからもう一度お試しください。' })
    expect(mockSendMessage).not.toHaveBeenCalled()

    await act(async () => {
      resolveQuery([rakutenTab])
      await pending
    })
  })
})
