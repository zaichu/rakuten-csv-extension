import { renderHook, act } from '@testing-library/react'
import { vi, expect, describe, it } from 'vitest'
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
