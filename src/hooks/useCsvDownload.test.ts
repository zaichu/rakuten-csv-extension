import { renderHook, act } from '@testing-library/react'
import { vi, expect, describe, it, beforeEach } from 'vitest'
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
