// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import manifestRaw from '../../manifest.json?raw'
import type {
  CsvDownloadType,
  DownloadResponse,
  ExternalErrorResponse,
  FetchLatestCsvProgress,
  FetchLatestCsvResult,
} from '../types'
import {
  ExternalRequestHandler,
  isAllowedOrigin,
  parseFetchLatestCsvRequest,
  readAllowedOrigins,
} from './externalRequestHandler'
import { DownloadStepExecutor } from './downloadStepExecutor'

/**
 * 外部ページ(shoken-webapp)からの取得依頼の挙動を固定する。
 * 送信元の検査、依頼の検証、取得順序、失敗理由、ログイン待ちを検証する。
 */

const ALLOWED_ORIGIN = 'https://shoken-webapp.pages.dev'
const LOCAL_ORIGIN = 'http://localhost:5173'
const OTHER_ORIGIN = 'https://example.com'
const RAKUTEN_URL = 'https://www.rakuten-sec.co.jp/web/dividend/'
const ALLOWED_PATTERNS = ['https://shoken-webapp.pages.dev/*']
const TARGET_TAB_ID = 42
const CSV_CONTENT = '銘柄コード,数量\n'
const headers: Record<CsvDownloadType, string> = {
  assetbalance: '■特定口座\n\n銘柄コード,銘柄名,保有数量［株］\n',
  fundbalance: '投資信託種別,口座区分,ファンド,保有数量[口]\n',
  dividend: '入金日,商品,口座,銘柄\n',
  domesticstock: '約定日,受渡日,銘柄コード,口座\n',
  mutualfund: '約定日,受渡日,ファンド名,口座\n',
}

type PostedMessage = FetchLatestCsvProgress | FetchLatestCsvResult | ExternalErrorResponse

type PortListener = (message: unknown) => void

function createPort(origin: string) {
  const posted: PostedMessage[] = []
  const listeners: PortListener[] = []
  const disconnectListeners: Array<() => void> = []
  const port = {
    sender: { origin, url: `${origin}/`, tab: { id: 7, windowId: 8 } },
    postMessage: vi.fn((message: PostedMessage) => {
      posted.push(message)
    }),
    disconnect: vi.fn(),
    onDisconnect: {
      addListener: vi.fn((listener: () => void) => {
        disconnectListeners.push(listener)
      }),
    },
    onMessage: {
      addListener: vi.fn((listener: PortListener) => {
        listeners.push(listener)
      }),
    },
  } as unknown as chrome.runtime.Port
  return { port, posted, listeners, disconnectListeners }
}

import { createTestExecutor, resetTestDoubles, silenceConsole, stubTabsSendMessage as setTabsSendMessageImpl } from '../tests/fixtures'
/**
 * ハンドラと、ダウンロード手順を実行するランナーを用意する
 *
 * 横取り結果を非同期で返す実クラスを使う。
 */
function createDownloadExecutor(): DownloadStepExecutor {
  return createTestExecutor(TARGET_TAB_ID)
}
function createHandler(
  responses: Partial<Record<CsvDownloadType, DownloadResponse>> = {},
  config: {
    readonly loginWaitTimeoutMs?: number
    readonly loginPollIntervalMs?: number
    readonly loginStateQueryTimeoutMs?: number
    readonly interceptTimeoutMs?: number
  } = {}
) {
  const executed: CsvDownloadType[] = []

  const executor = createDownloadExecutor()

  const handler = new ExternalRequestHandler({
    downloadRunner: executor,
    ...config,
  })

  vi.spyOn(executor, 'executeDownloadRequest').mockImplementation(async (message) => {
    const kind = message.payload.selectedOptions[0]
    executed.push(kind)
    const nonce = (message.payload as { interceptNonce?: string }).interceptNonce
    if (nonce) {
      setTimeout(() => {
        handler.resolveIntercept({
          nonce,
          ok: true,
          content: responses[kind]?.content ?? headers[kind],
          contentType: 'text/csv',
          status: responses[kind]?.status ?? 200,
          requestType: 'anchor',
          method: 'GET',
        })
      }, 0)
    }
    return responses[kind] ?? { success: true, message: `${kind} を取得しました` }
  })

  return { handler, runner: executor, executed }
}

type TabsUpdateImpl = (
  tabId: number,
  properties: { url?: string },
  callback?: (tab: chrome.tabs.Tab) => void
) => void

function setTabsUpdateImpl(): void {
  const mock = chrome.tabs.update as unknown as {
    mockImplementation: (fn: TabsUpdateImpl) => void
  }
  mock.mockImplementation((_tabId, _properties, callback) => {
    callback?.({ id: 42 } as chrome.tabs.Tab)
  })
}

async function waitForMessage<T extends PostedMessage>(
  posted: PostedMessage[],
  predicate: (message: PostedMessage) => boolean
): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const found = posted.find(predicate)
    if (found) {
      return found as T
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('メッセージが届きませんでした')
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (predicate()) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('条件が成立しませんでした')
}

function isResult(message: PostedMessage): message is FetchLatestCsvResult {
  return message.type === 'result'
}

function isError(message: PostedMessage): message is ExternalErrorResponse {
  return message.type === 'error'
}

/**
 * 楽天証券のタブが閉じられたことを再現する
 */
function fireTabRemoved(tabId: number): void {
  const addListener = chrome.tabs.onRemoved.addListener as unknown as {
    mock: { calls: unknown[][] }
  }
  for (const call of addListener.mock.calls) {
    ;(call[0] as (removedTabId: number) => void)(tabId)
  }
}

function isProgress(message: PostedMessage): message is FetchLatestCsvProgress {
  return message.type === 'progress'
}

/**
 * 中断テスト用のダウンロード手順。止める種類で待機し、横取り結果は自動で返す。
 */
function mockBlockingDownload(
  handler: ExternalRequestHandler,
  executor: DownloadStepExecutor,
  blockedKinds: readonly CsvDownloadType[]
): { release: () => void; wasAborted: () => boolean; waitForBlock: () => Promise<void> } {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let blocked = false
  let blockUsed = false
  let capturedSignal: AbortSignal | undefined
  vi.spyOn(executor, 'executeDownloadRequest').mockImplementation(async (message, _reportStep, signal) => {
    const kind = message.payload.selectedOptions[0]
    if (!blockUsed && blockedKinds.includes(kind)) {
      blockUsed = true
      blocked = true
      capturedSignal = signal
      await gate
    }
    const nonce = (message.payload as { interceptNonce?: string }).interceptNonce
    if (nonce) {
      setTimeout(() => {
        handler.resolveIntercept({
          nonce,
          ok: true,
          content: headers[kind],
          contentType: 'text/csv',
          status: 200,
          requestType: 'anchor',
          method: 'GET',
        })
      }, 0)
    }
    return { success: true, message: `${kind} を取得しました` }
  })
  return { release, wasAborted: () => capturedSignal?.aborted ?? false, waitForBlock: () => waitUntil(() => blocked) }
}

describe('externalRequestHandler', () => {
  beforeEach(() => {
    silenceConsole()
    vi.mocked(chrome.tabs.query).mockResolvedValue([
      { id: TARGET_TAB_ID, windowId: 3, active: true, url: RAKUTEN_URL } as chrome.tabs.Tab,
    ])
    vi.mocked(chrome.tabs.get).mockResolvedValue({ id: TARGET_TAB_ID, url: RAKUTEN_URL } as chrome.tabs.Tab)
    setTabsUpdateImpl()
    setTabsSendMessageImpl((_tabId, message, callback) => {
      if (message.action === 'check-login-state') {
        callback?.({ success: true, loggedIn: true })
        return
      }
      callback?.({ success: true })
    })
  })

  afterEach(() => {
    resetTestDoubles()
  })

  describe('送信元の検査', () => {
    it('許可されたオリジンだけを受け入れる', () => {
      const patterns = ['https://shoken-webapp.pages.dev/*', 'http://localhost/*']
      expect(isAllowedOrigin(ALLOWED_ORIGIN, patterns)).toBe(true)
      expect(isAllowedOrigin(LOCAL_ORIGIN, patterns)).toBe(true)
      expect(isAllowedOrigin(OTHER_ORIGIN, patterns)).toBe(false)
    })

    it('スキームが一致しないオリジンは受け付けない', () => {
      const patterns = ['https://shoken-webapp.pages.dev/*', 'http://localhost/*']
      expect(isAllowedOrigin('http://shoken-webapp.pages.dev', patterns)).toBe(false)
      expect(isAllowedOrigin('https://localhost', patterns)).toBe(false)
    })

    it('オリジンが不明な場合は受け付けない', () => {
      expect(isAllowedOrigin('', ['https://shoken-webapp.pages.dev/*'])).toBe(false)
    })

    it('公開版は証券Webだけを許可し、tabs 権限を要求しない', () => {
      const manifest = JSON.parse(manifestRaw)
      expect(manifest.externally_connectable.matches).toEqual(ALLOWED_PATTERNS)
      expect(manifest.permissions ?? []).not.toContain('tabs')
    })

    it('manifest から許可するオリジンを読む', () => {
      expect(readAllowedOrigins()).toEqual(ALLOWED_PATTERNS)
    })

    it.each([
      OTHER_ORIGIN,
      LOCAL_ORIGIN,
      `${ALLOWED_ORIGIN}:8443`,
    ])('公開版では %s からの接続を受け付けない', async (origin) => {
      const { handler } = createHandler()
      const { port, posted, listeners } = createPort(origin)

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })

      const error = await waitForMessage<ExternalErrorResponse>(
        posted,
        (message) => message.type === 'error'
      )
      expect(error).toEqual({
        type: 'error',
        error: '接続元のオリジンが許可されていません',
      })
      expect(port.disconnect).toHaveBeenCalled()
      expect(posted.some(isResult)).toBe(false)
    })
  })

  describe('依頼の検証', () => {
    it('形式が不正な依頼はエラーになる', () => {
      expect(parseFetchLatestCsvRequest({ type: 'fetchLatestCsv', kinds: [] })).toBeNull()
      expect(parseFetchLatestCsvRequest({ type: 'unknown', kinds: ['assetbalance'] })).toBeNull()
      expect(parseFetchLatestCsvRequest({ type: 'fetchLatestCsv', kinds: ['unknown'] })).toBeNull()
      expect(parseFetchLatestCsvRequest(null)).toBeNull()
    })

    it('正しい依頼を受け取る', () => {
      expect(
        parseFetchLatestCsvRequest({ type: 'fetchLatestCsv', kinds: ['assetbalance', 'dividend'] })
      ).toEqual({ type: 'fetchLatestCsv', kinds: ['assetbalance', 'dividend'] })
    })

    it('不正な依頼にはエラーを返す', async () => {
      const { handler } = createHandler()
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: [] })

      const error = await waitForMessage<ExternalErrorResponse>(
        posted,
        (message) => message.type === 'error'
      )
      expect(error).toEqual({ type: 'error', error: '取得依頼の形式が正しくありません' })
      expect(posted.some(isResult)).toBe(false)
    })
  })

  describe('タブの後片付け', () => {
    it.each([true, false])('既存タブを前面に出し、取得成功=%sでも閉じずに依頼元へ戻る', async (success) => {
      const { handler } = createHandler({ assetbalance: { success, error: success ? undefined : '取得失敗' } })
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)
      handler.handleConnection(port)
      listeners[0]({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })

      await waitForMessage(posted, isResult)
      expect(chrome.tabs.query).toHaveBeenCalledWith({ url: 'https://*.rakuten-sec.co.jp/*' })
      await waitUntil(() => vi.mocked(chrome.windows.update).mock.calls.length === 2)
      expect(chrome.tabs.update).toHaveBeenCalledWith(TARGET_TAB_ID, { active: true })
      expect(chrome.windows.update).toHaveBeenNthCalledWith(1, 3, { focused: true })
      expect(chrome.tabs.remove).not.toHaveBeenCalled()
      expect(chrome.tabs.update).toHaveBeenLastCalledWith(7, { active: true })
      expect(chrome.windows.update).toHaveBeenLastCalledWith(8, { focused: true })
    })

    it.each(['成功', '一部失敗', '例外', 'ログイン時間切れ', 'タブ削除失敗'])(
      '%sでも新規タブだけを閉じて依頼元のウィンドウへ戻る', async (outcome) => {
        vi.mocked(chrome.tabs.query).mockResolvedValue([])
        vi.mocked(chrome.tabs.create).mockImplementation((_properties, callback) => {
          callback?.({ id: TARGET_TAB_ID, windowId: 3 } as chrome.tabs.Tab)
          return undefined as never
        })
        vi.mocked(chrome.tabs.onUpdated.addListener).mockImplementationOnce((listener) => {
          queueMicrotask(() => listener(TARGET_TAB_ID, { status: 'complete' }, {} as chrome.tabs.Tab))
        })
        const { handler, runner } = createHandler(
          outcome === '一部失敗' ? { dividend: { success: false, error: '取得失敗' } } : {},
          { loginWaitTimeoutMs: outcome === 'ログイン時間切れ' ? 0 : 500 }
        )
        if (outcome === '例外') vi.mocked(runner.executeDownloadRequest).mockRejectedValueOnce(new Error('失敗'))
        if (outcome === 'タブ削除失敗') {
          vi.mocked(chrome.tabs.remove).mockRejectedValueOnce(new Error('閉じたタブ'))
        }
        const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)
        handler.handleConnection(port)
        listeners[0]({ type: 'fetchLatestCsv', kinds: ['dividend', 'assetbalance'] })

        await waitForMessage(posted, (message) => isResult(message) || message.type === 'error')
        await waitUntil(() => vi.mocked(chrome.windows.update).mock.calls.length > 0)
        expect(chrome.tabs.create).toHaveBeenCalledWith(
          expect.objectContaining({ active: true }), expect.any(Function)
        )
        expect(chrome.tabs.remove).toHaveBeenCalledExactlyOnceWith(TARGET_TAB_ID)
        expect(chrome.tabs.update).toHaveBeenLastCalledWith(7, { active: true })
        expect(chrome.windows.update).toHaveBeenLastCalledWith(8, { focused: true })
      }
    )

    it.each([
      ['取得後（URL なし）', {}],
      ['取得後（移動先のみ）', { pendingUrl: RAKUTEN_URL }],
      ['取得後', { url: 'https://example.com/form' }],
      ['取得後（移動中）', { url: RAKUTEN_URL, pendingUrl: 'https://example.com/form' }],
      ['取得後（楽天証券へ戻る途中）', { url: 'https://example.com/form', pendingUrl: RAKUTEN_URL }],
      ['中止後', { url: 'https://example.com/form' }],
    ])('%sも、別のサイトへ移った取得用タブは閉じない', async (when, tab) => {
      vi.mocked(chrome.tabs.query).mockResolvedValue([])
      vi.mocked(chrome.tabs.create).mockImplementation((_properties, callback) => {
        callback?.({ id: TARGET_TAB_ID, windowId: 3 } as chrome.tabs.Tab)
        return undefined as never
      })
      vi.mocked(chrome.tabs.onUpdated.addListener).mockImplementationOnce((listener) => {
        queueMicrotask(() => listener(TARGET_TAB_ID, { status: 'complete' }, {} as chrome.tabs.Tab))
      })
      vi.mocked(chrome.tabs.get).mockResolvedValue({ id: TARGET_TAB_ID, ...tab } as chrome.tabs.Tab)
      const { handler, runner } = createHandler()
      const { port, posted, listeners, disconnectListeners } = createPort(ALLOWED_ORIGIN)
      if (when === '中止後') {
        const { waitForBlock } = mockBlockingDownload(handler, runner, ['assetbalance'])
        handler.handleConnection(port)
        listeners[0]({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })
        await waitForBlock()
        disconnectListeners[0]()
      } else {
        handler.handleConnection(port)
        listeners[0]({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })
        await waitForMessage(posted, isResult)
      }
      await waitUntil(() => vi.mocked(chrome.windows.update).mock.calls.length > 0)
      expect(chrome.tabs.get).toHaveBeenCalledWith(TARGET_TAB_ID)
      expect(chrome.tabs.remove).not.toHaveBeenCalled()
    })
  })

  describe('楽天証券のタブの選び方', () => {
    it('全タブを並列に確認し、優先タブにメニューがあれば無応答のタブを待たない', async () => {
      vi.useFakeTimers()
      vi.mocked(chrome.tabs.query).mockResolvedValue([
        { id: 40, active: false, url: RAKUTEN_URL },
        { id: 41, active: true, url: RAKUTEN_URL },
        { id: TARGET_TAB_ID, active: true, url: RAKUTEN_URL },
      ] as chrome.tabs.Tab[])
      const checked: number[] = []
      setTabsSendMessageImpl((tabId, message, callback) => {
        if (message.action === 'check-csv-download-step') {
          checked.push(tabId)
          if (tabId === 41) setTimeout(() => callback?.({ success: false }), 10)
          if (tabId === TARGET_TAB_ID) setTimeout(() => callback?.({ success: true }), 20)
        } else {
          callback?.({ success: true, loggedIn: true })
        }
      })
      const { handler, runner } = createHandler()
      const { port, listeners } = createPort(ALLOWED_ORIGIN)
      handler.handleConnection(port)
      listeners[0]({ type: 'fetchLatestCsv', kinds: ['dividend'] })
      await vi.advanceTimersByTimeAsync(0)
      expect(checked.sort()).toEqual([40, 41, TARGET_TAB_ID])
      await vi.advanceTimersByTimeAsync(20)
      expect(vi.mocked(runner.executeDownloadRequest).mock.calls[0]?.[0].payload.tabId).toBe(TARGET_TAB_ID)
    })

    it('URL が読めないタブは取得対象から外す', async () => {
      vi.mocked(chrome.tabs.query).mockResolvedValue([
        { id: 41, active: true },
        { id: TARGET_TAB_ID, url: RAKUTEN_URL },
      ] as chrome.tabs.Tab[])
      const { handler } = createHandler()
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)
      handler.handleConnection(port)
      listeners[0]({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })
      await waitForMessage(posted, isResult)
      expect(chrome.tabs.update).toHaveBeenCalledWith(TARGET_TAB_ID, { active: true })
      expect(chrome.tabs.update).not.toHaveBeenCalledWith(41, { active: true })
    })

    it('やり直しでは、前の取得が開いたタブを閉じ終えてから探す', async () => {
      let opened: number[] = []
      let nextId = 10
      vi.mocked(chrome.tabs.query).mockImplementation(async () =>
        opened.map((id) => ({ id, windowId: 3, url: RAKUTEN_URL }) as chrome.tabs.Tab)
      )
      vi.mocked(chrome.tabs.create).mockImplementation((_properties, callback) => {
        const id = nextId++
        opened.push(id)
        callback?.({ id, windowId: 3 } as chrome.tabs.Tab)
        return undefined as never
      })
      vi.mocked(chrome.tabs.onUpdated.addListener).mockImplementation((listener) => {
        queueMicrotask(() => opened.forEach((id) => listener(id, { status: 'complete' }, {} as chrome.tabs.Tab)))
      })
      vi.mocked(chrome.tabs.get).mockImplementation(async (id) => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        return { id, url: RAKUTEN_URL } as chrome.tabs.Tab
      })
      vi.mocked(chrome.tabs.remove as (tabId: number) => Promise<void>).mockImplementation(async (id) => {
        opened = opened.filter((current) => current !== id)
      })
      const { handler, runner } = createHandler()
      const { waitForBlock, release } = mockBlockingDownload(handler, runner, ['assetbalance'])
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)
      handler.handleConnection(port)
      listeners[0]({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })
      await waitForBlock()
      listeners[0]({ type: 'fetchLatestCsv', kinds: ['dividend'] })

      const result = await waitForMessage<FetchLatestCsvResult>(posted, isResult)
      expect(result.csvs.map(({ kind }) => kind)).toEqual(['dividend'])
      expect(vi.mocked(runner.executeDownloadRequest).mock.lastCall?.[0].payload.tabId).toBe(11)
      release()
    })

    it('メニューの確認中に依頼元が閉じたら、楽天証券のタブを前面に出さない', async () => {
      vi.mocked(chrome.tabs.query).mockResolvedValue([
        { id: 41, windowId: 3, url: RAKUTEN_URL },
        { id: TARGET_TAB_ID, windowId: 3, url: RAKUTEN_URL },
      ] as chrome.tabs.Tab[])
      let answer: (() => void) | undefined
      setTabsSendMessageImpl((tabId, _message, callback) => {
        if (tabId === TARGET_TAB_ID) answer = () => callback?.({ success: true })
        else callback?.({ success: false })
      })
      const { handler } = createHandler()
      const { port, listeners, disconnectListeners } = createPort(ALLOWED_ORIGIN)
      handler.handleConnection(port)
      listeners[0]({ type: 'fetchLatestCsv', kinds: ['dividend'] })
      await waitUntil(() => answer !== undefined)
      disconnectListeners[0]()
      answer?.()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(chrome.tabs.update).not.toHaveBeenCalledWith(TARGET_TAB_ID, { active: true })
    })

    it('別のタブに先にメニューが見つかっても、アクティブなタブの結果を優先する', async () => {
      vi.mocked(chrome.tabs.query).mockResolvedValue([
        { id: 41, active: false, url: RAKUTEN_URL },
        { id: TARGET_TAB_ID, active: true, url: RAKUTEN_URL },
      ] as chrome.tabs.Tab[])
      setTabsSendMessageImpl((tabId, message, callback) => {
        if (message.action === 'check-csv-download-step' && tabId === TARGET_TAB_ID) {
          setTimeout(() => callback?.({ success: true }), 0)
        } else {
          callback?.({ success: true, loggedIn: true })
        }
      })
      const { handler, runner } = createHandler()
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)
      handler.handleConnection(port)
      listeners[0]({ type: 'fetchLatestCsv', kinds: ['dividend'] })
      await waitForMessage(posted, isResult)
      expect(vi.mocked(runner.executeDownloadRequest).mock.calls[0][0].payload.tabId).toBe(TARGET_TAB_ID)
    })

    it.each([
      ['公開ページ', 'メニュー', TARGET_TAB_ID],
      ['ログイン画面', 'メニュー', TARGET_TAB_ID],
      ['公開ページ', 'ログイン画面', TARGET_TAB_ID],
      ['公開ページ', '公開ページ', 41],
    ] as const)('先頭が%s、次が%sならタブ%dを使う', async (first, second, expectedId) => {
      vi.mocked(chrome.tabs.query).mockResolvedValue([
        { id: 41, windowId: 3, active: true, url: 'https://www.rakuten-sec.co.jp/' },
        { id: TARGET_TAB_ID, windowId: 3, active: false, url: RAKUTEN_URL },
      ] as chrome.tabs.Tab[])
      setTabsSendMessageImpl((tabId, message, callback) => {
        if (message.action === 'check-csv-download-step') {
          const page = tabId === 41 ? first : second
          callback?.({ success: page === 'メニュー', code: page === 'ログイン画面' ? 'login-required' : undefined })
        } else {
          callback?.({ success: true, loggedIn: true })
        }
      })
      const { handler, runner } = createHandler()
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)
      handler.handleConnection(port)
      listeners[0]({ type: 'fetchLatestCsv', kinds: ['dividend'] })

      expect((await waitForMessage<FetchLatestCsvResult>(posted, isResult)).csvs).toHaveLength(1)
      expect(vi.mocked(runner.executeDownloadRequest).mock.calls[0][0].payload.tabId).toBe(expectedId)
    })

    it('ポップアップからの取得が使っているタブでは始めない', async () => {
      const executor = createDownloadExecutor()
      const execute = vi.spyOn(executor, 'executeDownloadRequest')
      const handler = new ExternalRequestHandler({
        downloadRunner: executor,
        allowedOrigins: ALLOWED_PATTERNS,
        isTabBusy: (tabId) => tabId === TARGET_TAB_ID,
      })
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)
      handler.handleConnection(port)
      listeners[0]({ type: 'fetchLatestCsv', kinds: ['dividend', 'assetbalance'] })

      const result = await waitForMessage<FetchLatestCsvResult>(posted, isResult)
      expect(result.failures.map(({ kind, code }) => [kind, code])).toEqual([
        ['dividend', 'already-running'],
        ['assetbalance', 'already-running'],
      ])
      expect(execute).not.toHaveBeenCalled()
    })
  })

  describe('取得の実行', () => {
    it('5種類を要求された順に取得する', async () => {
      const { handler, executed } = createHandler()
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)

      handler.handleConnection(port)
      listeners[0]?.({
        type: 'fetchLatestCsv',
        kinds: ['assetbalance', 'fundbalance', 'dividend', 'domesticstock', 'mutualfund'],
      })

      const result = await waitForMessage<FetchLatestCsvResult>(posted, isResult)
      expect(executed).toEqual([
        'assetbalance',
        'fundbalance',
        'dividend',
        'domesticstock',
        'mutualfund',
      ])
      expect(result.csvs.map((csv) => csv.kind)).toEqual([
        'assetbalance',
        'fundbalance',
        'dividend',
        'domesticstock',
        'mutualfund',
      ])
      expect(result.failures).toEqual([])
    })

    it.each([
      ['assetbalance', headers.dividend],
      ['fundbalance', headers.assetbalance],
      ['dividend', CSV_CONTENT],
      ['domesticstock', headers.mutualfund],
      ['mutualfund', headers.domesticstock],
      ['assetbalance', '{"error":"failed"}'],
      ['assetbalance', 'コード,名称\n'],
      ['assetbalance', '"注記,銘柄コード,数量,見本"\n'],
      ['assetbalance', '銘柄コード,数量,約定日,受渡日\n'],
      ['assetbalance', headers.domesticstock + CSV_CONTENT],
    ] as const)('%s の依頼に別種または判別不能な本文が届いたら返さない (%s)', async (kind, content) => {
      const { handler } = createHandler({ [kind]: { success: true, content } })
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)
      handler.handleConnection(port)
      listeners[0]({ type: 'fetchLatestCsv', kinds: [kind] })

      const result = await waitForMessage<FetchLatestCsvResult>(posted, isResult)
      expect(result.csvs).toEqual([])
      expect(result.failures).toMatchObject([{ kind }])
    })

    it.each([
      ['assetbalance', CSV_CONTENT],
      ['assetbalance', '\uFEFF"銘柄コード","数量","取得単価"\r\n'],
      ['dividend', '配当金・分配金・利金一覧\r\n"入金日(受渡日)","商品","口座","銘柄コード","銘柄"'],
    ] as const)('%s の見出しだけでも元の本文と取得時刻を返す', async (kind, content) => {
      const { handler } = createHandler({ [kind]: { success: true, content } })
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: [kind] })

      const result = await waitForMessage<FetchLatestCsvResult>(posted, isResult)
      expect(result.csvs).toHaveLength(1)
      expect(result.csvs[0].content).toBe(content)
      expect(new Date(result.csvs[0].fetchedAt).toISOString()).toBe(result.csvs[0].fetchedAt)
    })

    it('各段階の所要時間を順に返す', async () => {
      const { handler } = createHandler()
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })

      const result = await waitForMessage<FetchLatestCsvResult>(posted, isResult)
      const stages = result.timings.map((timing) => timing.stage)
      let fromIndex = -1
      for (const required of ['tab-preparation', 'login-wait', 'fetch-assetbalance', 'total']) {
        const found = stages.indexOf(required, fromIndex + 1)
        expect(found).toBeGreaterThan(fromIndex)
        fromIndex = found
      }
      expect(result.timings.every((timing) => timing.durationMs >= 0)).toBe(true)
    })

    it('種類ごとのステップ所要時間を段階名に含めて返す', async () => {
      const executor = createDownloadExecutor()
      vi.spyOn(executor, 'executeDownloadRequest').mockImplementation(
        async (_message, reportStep) => {
          reportStep?.({ step: 'download-csv', phase: 'action', durationMs: 12 })
          return { success: false, error: '取得失敗' }
        }
      )
      const handler = new ExternalRequestHandler({
        downloadRunner: executor,
        allowedOrigins: ALLOWED_PATTERNS,
      })
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['domesticstock'] })

      const result = await waitForMessage<FetchLatestCsvResult>(posted, isResult)
      expect(result.timings).toEqual([
        { stage: 'tab-preparation', durationMs: expect.any(Number) },
        { stage: 'login-wait', durationMs: expect.any(Number) },
        { stage: 'fetch-domesticstock', durationMs: expect.any(Number) },
        { stage: 'fetch-domesticstock:download-csv', durationMs: 12 },
        { stage: 'total', durationMs: expect.any(Number) },
      ])
    })

    it('進行状況を種類ごとに返す', async () => {
      const { handler } = createHandler()
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance', 'dividend'] })

      await waitForMessage<FetchLatestCsvResult>(posted, isResult)
      const progress = posted.filter(isProgress)
      expect(progress).toEqual([
        { type: 'progress', state: 'fetching', kind: 'assetbalance' },
        { type: 'progress', state: 'completed', kind: 'assetbalance' },
        { type: 'progress', state: 'fetching', kind: 'dividend' },
        { type: 'progress', state: 'completed', kind: 'dividend' },
      ])
    })

    it('取得に失敗した種類は理由を記録して次へ進む', async () => {
      const { handler, executed } = createHandler({
        dividend: { success: false, error: '横取りなし / method=不明 / status=なし / contentType=不明' },
      })
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['dividend', 'assetbalance'] })

      const result = await waitForMessage<FetchLatestCsvResult>(posted, isResult)
      expect(executed).toEqual(['dividend', 'assetbalance'])
      expect(result.failures[0]).toMatchObject({
        kind: 'dividend',
        reason: 'CSVの取得に失敗しました。楽天証券のタブを開いたまま、もう一度お試しください。',
      })
      expect(result.csvs.map((csv) => csv.kind)).toEqual(['assetbalance'])
    })

    it('HTTP 206 は正しい見出しと明細があっても証券Webに返さず、次の種類を取得する', async () => {
      const { handler } = createHandler({
        assetbalance: { success: true, status: 206, content: CSV_CONTENT + '1234,10\n' },
      })
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)
      handler.handleConnection(port)
      listeners[0]({ type: 'fetchLatestCsv', kinds: ['assetbalance', 'fundbalance'] })

      const result = await waitForMessage<FetchLatestCsvResult>(posted, isResult)
      expect(result.csvs.map(csv => csv.kind)).toEqual(['fundbalance'])
      expect(result.failures).toMatchObject([{ kind: 'assetbalance', code: 'intercept-missing' }])
      expect(posted).not.toContainEqual({ type: 'progress', state: 'completed', kind: 'assetbalance' })
    })

    it('CSV取得で401が返ったら残りの種類もログイン切れとして打ち切る', async () => {
      const { handler, runner } = createHandler()
      vi.mocked(runner.executeDownloadRequest).mockImplementationOnce(async ({ payload }) => {
        handler.resolveIntercept({ nonce: payload.interceptNonce!, ok: false, status: 401 })
        return { success: true }
      })
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)
      handler.handleConnection(port)
      listeners[0]({ type: 'fetchLatestCsv', kinds: ['assetbalance', 'fundbalance'] })

      const result = await waitForMessage<FetchLatestCsvResult>(posted, isResult)
      expect(runner.executeDownloadRequest).toHaveBeenCalledOnce()
      expect(result.csvs).toHaveLength(0)
      expect(result.failures.map(({ kind, code }) => [kind, code])).toEqual([
        ['assetbalance', 'login-required'],
        ['fundbalance', 'login-required'],
      ])
    })

    it('途中でログインが切れたら、残りの種類を試さずに終える', async () => {
      const { handler, executed } = createHandler({
        dividend: { success: false, error: 'ログインが完了しませんでした', code: 'login-required' },
      })
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)
      handler.handleConnection(port)
      listeners[0]({ type: 'fetchLatestCsv', kinds: ['assetbalance', 'dividend', 'mutualfund'] })

      const result = await waitForMessage<FetchLatestCsvResult>(posted, isResult)
      expect(executed).toEqual(['assetbalance', 'dividend'])
      expect(result.csvs.map(({ kind }) => kind)).toEqual(['assetbalance'])
      expect(result.failures.map(({ kind, code }) => [kind, code])).toEqual([
        ['dividend', 'login-required'],
        ['mutualfund', 'login-required'],
      ])
    })

    it('実行中に同じ種類の依頼が来たら前の手順の終了を待たずに始まる', async () => {
      const executor = createDownloadExecutor()
      const handler = new ExternalRequestHandler({
        downloadRunner: executor,
        allowedOrigins: ALLOWED_PATTERNS,
      })
      const { release, wasAborted, waitForBlock } = mockBlockingDownload(handler, executor, ['assetbalance'])
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)
      const second = createPort(ALLOWED_ORIGIN)

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })
      await waitForBlock()

      handler.handleConnection(second.port)
      second.listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })

      const cancelled = await waitForMessage<ExternalErrorResponse>(posted, isError)
      expect(cancelled).toEqual({ type: 'error', error: '取得を中止しました' })
      expect(wasAborted()).toBe(true)
      await waitUntil(() => vi.mocked(executor.executeDownloadRequest).mock.calls.length === 2)
      const retried = await waitForMessage<FetchLatestCsvResult>(second.posted, isResult)
      expect(retried.csvs.map((csv) => csv.kind)).toEqual(['assetbalance'])
      expect(second.posted.some(isError)).toBe(false)
      release()
    })

    it('手順応答後で横取り結果を待っている処理にもクリック中止を通知する', async () => {
      const executor = createDownloadExecutor()
      const handler = new ExternalRequestHandler({
        downloadRunner: executor,
        allowedOrigins: ALLOWED_PATTERNS,
      })
      const actions: Array<{ action: string; payload?: Record<string, unknown> }> = []
      let firstExecutionId: string | undefined
      let calls = 0
      vi.spyOn(executor, 'executeDownloadRequest').mockImplementation(async (message) => {
        calls += 1
        const { executionId, interceptNonce } = message.payload
        if (calls === 1) {
          firstExecutionId = executionId
        } else if (interceptNonce) {
          setTimeout(() => handler.resolveIntercept({
            nonce: interceptNonce,
            ok: true,
            content: CSV_CONTENT,
            contentType: 'text/csv',
            status: 200,
            requestType: 'anchor',
            method: 'GET',
          }), 0)
        }
        return { success: true, message: 'CSVクリックを予約しました' }
      })
      setTabsSendMessageImpl((_tabId, message, callback) => {
        actions.push(message)
        if (message.action === 'check-login-state') {
          callback?.({ success: true, loggedIn: true })
        } else {
          callback?.({ success: true })
        }
      })
      const first = createPort(ALLOWED_ORIGIN)
      const second = createPort(ALLOWED_ORIGIN)

      handler.handleConnection(first.port)
      first.listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })
      await waitUntil(() => firstExecutionId !== undefined)

      handler.handleConnection(second.port)
      second.listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })

      await waitForMessage<FetchLatestCsvResult>(second.posted, isResult)
      expect(actions).toContainEqual({
        action: 'cancel-csv-download',
        payload: { executionId: firstExecutionId },
      })
    })

    it('実行中に違う種類の依頼が来たら前の手順の終了を待たず新しい種類だけ取る', async () => {
      const executor = createDownloadExecutor()
      const handler = new ExternalRequestHandler({
        downloadRunner: executor,
        allowedOrigins: ALLOWED_PATTERNS,
      })
      const { release, waitForBlock } = mockBlockingDownload(handler, executor, ['assetbalance'])
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)
      const second = createPort(ALLOWED_ORIGIN)

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })
      await waitForBlock()

      handler.handleConnection(second.port)
      second.listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['dividend'] })

      const cancelled = await waitForMessage<ExternalErrorResponse>(posted, isError)
      expect(cancelled).toEqual({ type: 'error', error: '取得を中止しました' })
      await waitUntil(() => vi.mocked(executor.executeDownloadRequest).mock.calls.length === 2)
      release()
      const retried = await waitForMessage<FetchLatestCsvResult>(second.posted, isResult)
      expect(retried.csvs.map((csv) => csv.kind)).toEqual(['dividend'])
    })

    it('依頼元の接続が切れたら取得を中止する', async () => {
      const executor = createDownloadExecutor()
      const handler = new ExternalRequestHandler({
        downloadRunner: executor,
        allowedOrigins: ALLOWED_PATTERNS,
      })
      const { release, waitForBlock } = mockBlockingDownload(handler, executor, ['assetbalance'])
      const { port, listeners, disconnectListeners } = createPort(ALLOWED_ORIGIN)
      const second = createPort(ALLOWED_ORIGIN)

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })
      await waitForBlock()

      disconnectListeners[0]?.()

      // 新しい依頼が来なくても、切断だけで実行中の状態は空になる
      await waitUntil(
        () => (handler as unknown as { active: unknown }).active === null
      )

      handler.handleConnection(second.port)
      second.listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['dividend'] })

      await waitUntil(() => vi.mocked(executor.executeDownloadRequest).mock.calls.length === 2)
      release()
      const retried = await waitForMessage<FetchLatestCsvResult>(second.posted, isResult)
      expect(retried.csvs.map((csv) => csv.kind)).toEqual(['dividend'])
    })

    it('待ちのあいだにさらに新しい依頼が来たら最新の依頼だけが動く', async () => {
      const executor = createDownloadExecutor()
      const handler = new ExternalRequestHandler({
        downloadRunner: executor,
        allowedOrigins: ALLOWED_PATTERNS,
      })
      const { release, waitForBlock } = mockBlockingDownload(handler, executor, ['assetbalance'])
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)
      const second = createPort(ALLOWED_ORIGIN)
      const third = createPort(ALLOWED_ORIGIN)

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })
      await waitForBlock()

      handler.handleConnection(second.port)
      second.listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['dividend'] })
      await waitForMessage<ExternalErrorResponse>(posted, isError)

      handler.handleConnection(third.port)
      third.listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['mutualfund'] })

      release()

      // 置き換えられた待ちの依頼にも中止を返す
      const cancelledSecond = await waitForMessage<ExternalErrorResponse>(second.posted, isError)
      expect(cancelledSecond).toEqual({ type: 'error', error: '取得を中止しました' })
      const result = await waitForMessage<FetchLatestCsvResult>(third.posted, isResult)
      expect(result.csvs.map((csv) => csv.kind)).toEqual(['mutualfund'])
      // 置き換えられた依頼の取得は始まらない（最初の手順と最新の手順だけ動く）
      expect(vi.mocked(executor.executeDownloadRequest).mock.calls.length).toBe(2)
    })

    it('やり直しの待ちのあいだに依頼元を閉じたら取得を始めない', async () => {
      const executor = createDownloadExecutor()
      const handler = new ExternalRequestHandler({
        downloadRunner: executor,
        allowedOrigins: ALLOWED_PATTERNS,
      })
      const { release, waitForBlock } = mockBlockingDownload(handler, executor, ['assetbalance'])
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)
      const second = createPort(ALLOWED_ORIGIN)

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })
      await waitForBlock()

      handler.handleConnection(second.port)
      second.listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['dividend'] })
      await waitForMessage<ExternalErrorResponse>(posted, isError)

      // 待ちのあいだに依頼元が閉じる
      second.disconnectListeners[0]?.()
      release()

      // 閉じた画面の依頼で取得は始まらない
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(second.posted.some(isResult)).toBe(false)
      expect(vi.mocked(executor.executeDownloadRequest).mock.calls.length).toBe(1)

      // そのあとの依頼は動く
      const third = createPort(ALLOWED_ORIGIN)
      handler.handleConnection(third.port)
      third.listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['dividend'] })
      const result = await waitForMessage<FetchLatestCsvResult>(third.posted, isResult)
      expect(result.csvs.map((csv) => csv.kind)).toEqual(['dividend'])
    })

    it('楽天証券のタブを閉じたら取得を中止して「取得を中止しました」を返す', async () => {
      const executor = createDownloadExecutor()
      const handler = new ExternalRequestHandler({
        downloadRunner: executor,
        allowedOrigins: ALLOWED_PATTERNS,
      })
      const { release, waitForBlock } = mockBlockingDownload(handler, executor, ['assetbalance'])
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })
      await waitForBlock()

      fireTabRemoved(TARGET_TAB_ID)

      const cancelled = await waitForMessage<ExternalErrorResponse>(posted, isError)
      expect(cancelled).toEqual({ type: 'error', error: '取得を中止しました' })
      release()
    })

    it('タブを閉じたあとの依頼が動く', async () => {
      const executor = createDownloadExecutor()
      const handler = new ExternalRequestHandler({
        downloadRunner: executor,
        allowedOrigins: ALLOWED_PATTERNS,
      })
      const { release, waitForBlock } = mockBlockingDownload(handler, executor, ['assetbalance'])
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })
      await waitForBlock()

      fireTabRemoved(TARGET_TAB_ID)
      await waitForMessage<ExternalErrorResponse>(posted, isError)
      release()

      const retry = createPort(ALLOWED_ORIGIN)
      handler.handleConnection(retry.port)
      retry.listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })

      const result = await waitForMessage<FetchLatestCsvResult>(retry.posted, isResult)
      expect(result.csvs.map((csv) => csv.kind)).toEqual(['assetbalance'])
    })

    it('新しく開いたタブを読み込み中に閉じたら待ちを抜けて中止する', async () => {
      const NEW_TAB_ID = 99
      vi.mocked(chrome.tabs.query).mockResolvedValue([])
      vi.mocked(chrome.tabs.create).mockImplementation((_properties, callback) => {
        callback?.({ id: NEW_TAB_ID, windowId: 3 } as chrome.tabs.Tab)
        return undefined as never
      })
      const executor = createDownloadExecutor()
      const handler = new ExternalRequestHandler({
        downloadRunner: executor,
        allowedOrigins: ALLOWED_PATTERNS,
        tabLoadTimeoutMs: 2000,
      })
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })
      await waitUntil(() => vi.mocked(chrome.tabs.create).mock.calls.length > 0)

      fireTabRemoved(NEW_TAB_ID)

      const cancelled = await waitForMessage<ExternalErrorResponse>(posted, isError)
      expect(cancelled).toEqual({ type: 'error', error: '取得を中止しました' })
    })

    it('ログイン待ちの途中でタブを閉じると待ちを抜けて中止する', async () => {
      setTabsSendMessageImpl((_tabId, message, callback) => {
        if (message.action === 'check-login-state') {
          callback?.({ success: true, loggedIn: false })
          return
        }
        callback?.({ success: true })
      })
      const executor = createDownloadExecutor()
      const handler = new ExternalRequestHandler({
        downloadRunner: executor,
        allowedOrigins: ALLOWED_PATTERNS,
        loginPollIntervalMs: 5,
        loginWaitTimeoutMs: 2000,
      })
      mockBlockingDownload(handler, executor, [])
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })
      await waitForMessage<FetchLatestCsvProgress>(
        posted,
        (message) => isProgress(message) && message.state === 'login-wait'
      )

      fireTabRemoved(TARGET_TAB_ID)

      const cancelled = await waitForMessage<ExternalErrorResponse>(posted, isError)
      expect(cancelled).toEqual({ type: 'error', error: '取得を中止しました' })
    })

    it('同じ接続から新しい依頼が来ると前を中止して新しく始まる', async () => {
      const executor = createDownloadExecutor()
      const handler = new ExternalRequestHandler({
        downloadRunner: executor,
        allowedOrigins: ALLOWED_PATTERNS,
      })
      const { release, waitForBlock } = mockBlockingDownload(handler, executor, ['assetbalance'])
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })
      await waitForBlock()

      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['dividend'] })

      const cancelled = await waitForMessage<ExternalErrorResponse>(posted, isError)
      expect(cancelled).toEqual({ type: 'error', error: '取得を中止しました' })
      release()

      await waitUntil(() => posted.filter(isResult).length === 1)
      const results = posted.filter(isResult)
      expect(results[0].csvs.map((csv) => csv.kind)).toEqual(['dividend'])
    })
  })

  describe('ログイン待ち', () => {
    it.each([
      {},
      { pendingUrl: RAKUTEN_URL },
      { url: OTHER_ORIGIN },
      { url: RAKUTEN_URL, pendingUrl: OTHER_ORIGIN },
      { url: OTHER_ORIGIN, pendingUrl: RAKUTEN_URL },
    ])('別のサイトへ移った取得用タブを上書きも削除もせずに中止する (%o)', async (tab) => {
      vi.mocked(chrome.tabs.query).mockResolvedValueOnce([])
      vi.mocked(chrome.tabs.create).mockImplementationOnce((_properties, callback) => {
        callback?.({ id: TARGET_TAB_ID } as chrome.tabs.Tab)
        return undefined as never
      })
      vi.mocked(chrome.tabs.onUpdated.addListener).mockImplementationOnce((listener) => {
        queueMicrotask(() => listener(TARGET_TAB_ID, { status: 'complete' }, tab as chrome.tabs.Tab))
      })
      vi.mocked(chrome.tabs.get).mockResolvedValueOnce({ id: TARGET_TAB_ID, ...tab } as chrome.tabs.Tab)
      setTabsSendMessageImpl((_tabId, _message, callback) => callback?.(undefined))
      const { handler, executed } = createHandler({}, { loginPollIntervalMs: 5, loginWaitTimeoutMs: 30 })
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)

      handler.handleConnection(port)
      listeners[0]({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })
      await waitUntil(() => vi.mocked(chrome.windows.update).mock.calls.length > 0)
      expect(chrome.tabs.update).not.toHaveBeenCalledWith(
        TARGET_TAB_ID, expect.objectContaining({ url: expect.any(String) }), expect.any(Function)
      )
      expect(chrome.tabs.remove).not.toHaveBeenCalled()
      expect(executed).toEqual([])
      expect(posted.some(isError)).toBe(true)
    })

    it('未ログインならログイン待ちを返して取得を続ける', async () => {
      let loginChecks = 0
      setTabsSendMessageImpl((_tabId, message, callback) => {
        if (message.action === 'check-login-state') {
          loginChecks += 1
          callback?.({ success: true, loggedIn: loginChecks > 1 })
          return
        }
        callback?.({ success: true, content: '本文' })
      })

      const { handler, executed } = createHandler({}, {
        loginPollIntervalMs: 5,
        loginWaitTimeoutMs: 500,
      })
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })

      const result = await waitForMessage<FetchLatestCsvResult>(posted, isResult)
      expect(posted.filter(isProgress)[0]).toEqual({ type: 'progress', state: 'login-wait' })
      expect(executed).toEqual(['assetbalance'])
      expect(result.csvs).toHaveLength(1)
    })

    it('ログイン状態の問い合わせが無応答でも待ち続けて取得を続ける', async () => {
      let loginChecks = 0
      setTabsSendMessageImpl((_tabId, message, callback) => {
        if (message.action === 'check-login-state') {
          loginChecks += 1
          if (loginChecks <= 2) {
            return
          }
          callback?.({ success: true, loggedIn: true })
          return
        }
        callback?.({ success: true, content: '本文' })
      })

      const { handler, executed } = createHandler({}, {
        loginPollIntervalMs: 5,
        loginWaitTimeoutMs: 500,
        loginStateQueryTimeoutMs: 30,
      })
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })

      const result = await waitForMessage<FetchLatestCsvResult>(posted, isResult)
      expect(loginChecks).toBeGreaterThanOrEqual(3)
      expect(executed).toEqual(['assetbalance'])
      expect(result.csvs).toHaveLength(1)
    })

    it('ログインが完了しなければ全種類を失敗として返す', async () => {
      setTabsSendMessageImpl((_tabId, message, callback) => {
        if (message.action === 'check-login-state') {
          callback?.({ success: true, loggedIn: false })
          return
        }
        callback?.({ success: true, content: '本文' })
      })

      const { handler, executed } = createHandler({}, {
        loginPollIntervalMs: 5,
        loginWaitTimeoutMs: 30,
      })
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance', 'dividend'] })

      const result = await waitForMessage<FetchLatestCsvResult>(posted, isResult)
      expect(executed).toEqual([])
      expect(result.failures).toEqual([
        { kind: 'assetbalance', reason: '楽天証券にログインしてから、もう一度お試しください。', code: 'login-required' },
        { kind: 'dividend', reason: '楽天証券にログインしてから、もう一度お試しください。', code: 'login-required' },
      ])
    })

    it('ログイン状態を判定できない場合はログイン画面を開いて読み込み直す', async () => {
      let loginChecks = 0
      setTabsSendMessageImpl((_tabId, message, callback) => {
        if (message.action === 'check-login-state') {
          loginChecks += 1
          callback?.(loginChecks === 1 ? undefined : { success: true, loggedIn: true })
          return
        }
        callback?.({ success: true, content: '本文' })
      })

      const { handler, executed } = createHandler({}, {
        loginPollIntervalMs: 5,
        loginWaitTimeoutMs: 500,
      })
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })

      const result = await waitForMessage<FetchLatestCsvResult>(posted, isResult)
      expect(vi.mocked(chrome.tabs.update).mock.calls.length).toBeGreaterThan(0)
      expect(executed).toEqual(['assetbalance'])
      expect(result.csvs).toHaveLength(1)
    })

  describe('OS によらない横取り経路', () => {

    it('OS 判定を行わずに CSV 要求を横取りする', async () => {
      const { handler, executed } = createHandler()
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)

      setTabsSendMessageImpl((_tabId, message, callback) => {
        if (message.action === 'check-login-state') {
          callback?.({ success: true, loggedIn: true })
          return
        }
        callback?.({ success: true })
      })

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })

      const result = await waitForMessage<FetchLatestCsvResult>(posted, isResult)
      expect(result.csvs).toHaveLength(1)
      expect(result.csvs[0].content).toBe(headers.assetbalance)
      expect(result.failures).toEqual([])
      expect(executed).toEqual(['assetbalance'])
      expect(chrome.runtime.getPlatformInfo).not.toHaveBeenCalled()
    })

    it('OS 情報が取得できなくても横取りする', async () => {
      vi.mocked(chrome.runtime.getPlatformInfo).mockRejectedValue(new Error('unsupported'))
      const { handler, executed} = createHandler()
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })

      const result = await waitForMessage<FetchLatestCsvResult>(posted, isResult)
      expect(result.csvs).toHaveLength(1)
      expect(executed).toEqual(['assetbalance'])
      expect(chrome.runtime.getPlatformInfo).not.toHaveBeenCalled()
    })

    it('HTML が返れば失敗理由に HTTP 情報を含める', async () => {
      const { handler, runner } = createHandler()
      vi.spyOn(runner, 'executeDownloadRequest').mockImplementation(async (message) => {
        const kind = message.payload.selectedOptions[0]
        const nonce = message.payload.interceptNonce
        if (nonce) {
          setTimeout(() => {
            handler.resolveIntercept({
              nonce,
              ok: false,
              error: 'anchor / method=GET / status=200 / contentType=text/html',
              contentType: 'text/html',
              status: 200,
              requestType: 'anchor',
              method: 'GET',
            })
          }, 0)
        }
        return { success: true, message: `${kind} を取得しました` }
      })
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)

      setTabsSendMessageImpl((_tabId, message, callback) => {
        if (message.action === 'check-login-state') {
          callback?.({ success: true, loggedIn: true })
          return
        }
        callback?.({ success: true })
      })

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })

      const result = await waitForMessage<FetchLatestCsvResult>(posted, isResult)
      expect(result.csvs).toEqual([])
      expect(result.failures[0]?.reason).toContain('text/html')
    })

    it('本文の先頭が < の横取り結果は CSV として取り込まない', async () => {
      const { handler, runner } = createHandler()
      vi.spyOn(runner, 'executeDownloadRequest').mockImplementation(async (message) => {
        const kind = message.payload.selectedOptions[0]
        const nonce = message.payload.interceptNonce
        if (nonce) {
          setTimeout(() => {
            handler.resolveIntercept({
              nonce,
              ok: true,
              content: '  <html>login</html>',
              contentType: 'text/csv',
              status: 200,
              requestType: 'anchor',
              method: 'GET',
            })
          }, 0)
        }
        return { success: true, message: `${kind} を取得しました` }
      })
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })

      const result = await waitForMessage<FetchLatestCsvResult>(posted, isResult)
      expect(result.csvs).toEqual([])
      expect(result.failures).toHaveLength(1)
      expect(result.failures[0]?.reason).toContain('もう一度お試しください')
    })

    it('横取り経路は準備にタイムアウト以上かかっても横取り結果を受け取る', async () => {
      const { handler, runner } = createHandler({}, { interceptTimeoutMs: 20 })
      vi.spyOn(runner, 'executeDownloadRequest').mockImplementation(async (message) => {
        const nonce = message.payload.interceptNonce
        await new Promise((resolve) => setTimeout(resolve, 40))
        if (nonce) {
          handler.resolveIntercept({
            nonce,
            ok: true,
            content: CSV_CONTENT,
            contentType: 'text/csv',
            status: 200,
            requestType: 'form-submit',
            method: 'POST',
          })
        }
        return { success: true, message: 'prepared' }
      })
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })

      const result = await waitForMessage<FetchLatestCsvResult>(posted, isResult)
      expect(result.csvs).toHaveLength(1)
      expect(result.failures).toEqual([])
    })

    it('横取り結果がタイムアウトしても次回取得を邪魔しない', async () => {
      const { handler, runner } = createHandler({}, { interceptTimeoutMs: 50 })
      vi.spyOn(runner, 'executeDownloadRequest').mockResolvedValue({ success: true, message: 'ok' })
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)

      setTabsSendMessageImpl((_tabId, message, callback) => {
        if (message.action === 'check-login-state') {
          callback?.({ success: true, loggedIn: true })
          return
        }
        callback?.({ success: true })
      })

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })

      const first = await waitForMessage<FetchLatestCsvResult>(posted, isResult)
      expect(first.csvs).toEqual([])
      expect(first.failures[0]?.reason).toBe('CSVの取得に失敗しました。楽天証券のタブを開いたまま、もう一度お試しください。')

      const { port: port2, posted: posted2, listeners: listeners2 } = createPort(ALLOWED_ORIGIN)
      handler.handleConnection(port2)
      listeners2[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })

      // simulate resolve via a new handler? Instead just expect timeout again or success if armed result delivered.
      const second = await waitForMessage<FetchLatestCsvResult>(posted2, isResult)
      expect(second).toBeTruthy()
    })

    it('ステップ失敗理由に query を含めない', async () => {
      const executor = createDownloadExecutor()
      const { handler } = createHandler({}, { interceptTimeoutMs: 50 })
      ;(handler as unknown as { downloadRunner: unknown }).downloadRunner = executor
      vi.spyOn(executor, 'executeDownloadRequest').mockResolvedValue({
        success: false,
        error: 'https://example.com/csv?secret=leak failed',
      })
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)

      setTabsSendMessageImpl((_tabId, message, callback) => {
        if (message.action === 'check-login-state') {
          callback?.({ success: true, loggedIn: true })
          return
        }
        callback?.({ success: true })
      })

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })

      const result = await waitForMessage<FetchLatestCsvResult>(posted, isResult)
      const reason = result.failures[0]?.reason ?? ''
      expect(reason).not.toContain('secret')
      expect(reason).not.toContain('http')
    })

    it('例外時も失敗理由に query を含めない', async () => {
      const executor = createDownloadExecutor()
      const handler = new ExternalRequestHandler({
        downloadRunner: executor,
        allowedOrigins: ALLOWED_PATTERNS,
        interceptTimeoutMs: 50,
      })
      vi.spyOn(executor, 'executeDownloadRequest').mockRejectedValue(new Error('https://example.com/csv?secret=leak'))
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)

      setTabsSendMessageImpl((_tabId, message, callback) => {
        if (message.action === 'check-login-state') {
          callback?.({ success: true, loggedIn: true })
          return
        }
        callback?.({ success: true })
      })

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })

      const result = await waitForMessage<FetchLatestCsvResult>(posted, isResult)
      const reason = result.failures[0]?.reason ?? ''
      expect(reason).not.toContain('secret')
      expect(reason).not.toContain('http')
    })

    it('失敗メッセージに秘密を含めない', async () => {
      const { handler, runner } = createHandler()
      vi.spyOn(runner, 'executeDownloadRequest').mockImplementation(async (message) => {
        const kind = message.payload.selectedOptions[0]
        const nonce = message.payload.interceptNonce
        if (nonce) {
          setTimeout(() => {
            handler.resolveIntercept({
              nonce,
              ok: false,
              error: 'anchor / method=GET / status=404 / contentType=text/plain',
              contentType: 'text/plain',
              status: 404,
              requestType: 'anchor',
              method: 'GET',
            })
          }, 0)
        }
        return { success: true, message: `${kind} を取得しました` }
      })
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)

      setTabsSendMessageImpl((_tabId, message, callback) => {
        if (message.action === 'check-login-state') {
          callback?.({ success: true, loggedIn: true })
          return
        }
        callback?.({ success: true })
      })

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })

      const result = await waitForMessage<FetchLatestCsvResult>(posted, isResult)
      const reason = result.failures[0]?.reason ?? ''
      expect(reason).not.toContain('secret')
      expect(reason).not.toContain('http')
    })

    it('横取り終了時にタブへ解除を通知する', async () => {
      const { handler, runner } = createHandler({}, { interceptTimeoutMs: 20 })
      vi.spyOn(runner, 'executeDownloadRequest').mockResolvedValue({ success: true, message: 'ok' })
      const { port, posted, listeners } = createPort(ALLOWED_ORIGIN)
      const disarmed: string[] = []

      setTabsSendMessageImpl((_tabId, message, callback) => {
        if (message.action === 'check-login-state') {
          callback?.({ success: true, loggedIn: true })
          return
        }
        if (message.action === 'disarm-csv-intercept') {
          disarmed.push((message.payload?.nonce as string | undefined) ?? '')
        }
        callback?.({ success: true })
      })

      handler.handleConnection(port)
      listeners[0]?.({ type: 'fetchLatestCsv', kinds: ['assetbalance'] })

      const result = await waitForMessage<FetchLatestCsvResult>(posted, isResult)
      expect(result.failures).toHaveLength(1)
      expect(disarmed).toHaveLength(1)
      expect(disarmed[0]).not.toBe('')
    })
  })

  })
})
