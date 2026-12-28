// @vitest-environment node

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import type {
  ChromeMessage,
  CsvDownloadMessage,
  CsvDownloadType,
  DownloadResponse,
  ExtensionState,
} from '../types'
import './backgroundService'
import {
  resetTestDoubles,
  sentSteps,
  silenceConsole,
  stubTabsSendMessage as setTabsSendMessageImpl,
} from '../tests/fixtures'

/**
 * backgroundService の現状挙動を固定する characterization test。
 * Issue #68 の責務分割リファクタ前後で無変更のまま全件パスすること。
 *
 * backgroundService モジュールは読み込み時にシングルトンを生成して
 * chrome.* にリスナーを登録するため、各リスナーをモックから取り出して
 * 直接呼ぶことで handleMessage / handleTabUpdate / handleTabRemoval
 * 経由の振る舞いを検証する（private メソッドは直接触らない）。
 */

type BackgroundServiceApi = { getState(): ExtensionState }

function getService(): BackgroundServiceApi {
  const service = (globalThis as unknown as { rakutenCsvService?: BackgroundServiceApi })
    .rakutenCsvService
  if (!service) {
    throw new Error('backgroundService のシングルトンが初期化されていません')
  }
  return service
}

type RuntimeMessageListener = (
  message: ChromeMessage,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response: unknown) => void
) => boolean

type TabUpdatedListener = (
  tabId: number,
  changeInfo: { status?: string },
  tab: { url?: string }
) => void

type TabRemovedListener = (tabId: number) => void

function lastCallArg<T>(mockFn: unknown, index: number): T {
  const mock = mockFn as { mock: { calls: unknown[][] } }
  return mock.mock.calls[mock.mock.calls.length - 1][index] as T
}

function senderWithTab(tabId: number): chrome.runtime.MessageSender {
  return { tab: { id: tabId } } as chrome.runtime.MessageSender
}

const RAKUTEN_URL = 'https://www.rakuten-sec.co.jp/web/dividend/'
const OTHER_URL = 'https://example.com/'

describe('backgroundService characterization', () => {
  let runtimeListener: RuntimeMessageListener
  let tabUpdatedListener: TabUpdatedListener
  let tabRemovedListener: TabRemovedListener
  let wiring: Record<string, boolean>

  function sendRuntimeMessage(
    message: ChromeMessage,
    sender: chrome.runtime.MessageSender = {}
  ): Promise<unknown> {
    return new Promise((resolve) => {
      runtimeListener(message, sender, resolve)
    })
  }

  function downloadRequest(
    tabId: number | undefined,
    selectedOptions: readonly CsvDownloadType[]
  ): Promise<unknown> {
    const message: CsvDownloadMessage = {
      action: 'download-csv-request',
      payload: { selectedOptions, tabId },
    }
    return sendRuntimeMessage(message, {})
  }

  function downloadRequestWithExecutionId(
    tabId: number | undefined,
    selectedOptions: readonly CsvDownloadType[],
    executionId: string
  ): Promise<unknown> {
    const message: CsvDownloadMessage = {
      action: 'download-csv-request',
      payload: { selectedOptions, tabId, executionId },
    }
    return sendRuntimeMessage(message, {})
  }

  function cleanupRegisteredTabs(): void {
    const { rakutenTabs } = getService().getState()
    for (const tabId of Array.from(rakutenTabs)) {
      tabRemovedListener(tabId)
    }
  }

  beforeAll(() => {
    // モジュール読み込み時に登録されたリスナーを取り出す
    // （setup.ts の beforeEach が clearAllMocks する前の呼び出し履歴を参照する）
    runtimeListener = lastCallArg<RuntimeMessageListener>(
      chrome.runtime.onMessage.addListener,
      0
    )
    tabUpdatedListener = lastCallArg<TabUpdatedListener>(chrome.tabs.onUpdated.addListener, 0)
    tabRemovedListener = lastCallArg<TabRemovedListener>(chrome.tabs.onRemoved.addListener, 0)
    wiring = {
      onInstalled: (chrome.runtime.onInstalled.addListener as ReturnType<typeof vi.fn>).mock.calls
        .length > 0,
      onStartup: (chrome.runtime.onStartup.addListener as ReturnType<typeof vi.fn>).mock.calls
        .length > 0,
      tabsOnUpdated: (chrome.tabs.onUpdated.addListener as ReturnType<typeof vi.fn>).mock.calls
        .length > 0,
      tabsOnRemoved: (chrome.tabs.onRemoved.addListener as ReturnType<typeof vi.fn>).mock.calls
        .length > 0,
      tabsOnActivated: (chrome.tabs.onActivated.addListener as ReturnType<typeof vi.fn>).mock.calls
        .length > 0,
      runtimeOnMessage: (chrome.runtime.onMessage.addListener as ReturnType<typeof vi.fn>).mock
        .calls.length > 0,
    }
    expect(runtimeListener).toBeTypeOf('function')
    expect(tabUpdatedListener).toBeTypeOf('function')
    expect(tabRemovedListener).toBeTypeOf('function')
  })

  beforeEach(() => {
    silenceConsole()
    setTabsSendMessageImpl((_tabId, _message, callback) => {
      callback?.({ success: true })
    })
  })

  afterEach(() => {
    cleanupRegisteredTabs()
    resetTestDoubles()
  })

  describe('イベント配線（モジュール読み込み時のリスナー登録）', () => {
    it('必要な chrome イベントにリスナーを登録している', () => {
      expect(wiring).toEqual({
        onInstalled: true,
        onStartup: true,
        tabsOnUpdated: true,
        tabsOnRemoved: true,
        tabsOnActivated: true,
        runtimeOnMessage: true,
      })
    })
  })

  describe('メッセージルーティング', () => {
    it('送信元タブ情報が無くても success を返す', async () => {
      const response = await sendRuntimeMessage({ action: 'page-ready' }, {})
      expect(response).toEqual({ success: true })
    })

    it('page-ready は success を返し送信元タブを登録する', async () => {
      const response = (await sendRuntimeMessage(
        { action: 'page-ready' },
        senderWithTab(102)
      )) as { success: boolean }
      expect(response).toEqual({ success: true })
      expect(Array.from(getService().getState().rakutenTabs)).toContain(102)
    })

    it('未対応の action はエラーを返す', async () => {
      const response = await sendRuntimeMessage({ action: 'unknown-action' }, {})
      expect(response).toEqual({ success: false, error: '未対応のアクション' })
    })

  })

  describe('download-csv-request の一連の流れ', () => {
    it('対象タブが rakutenTabs に無い場合はエラーになる', async () => {
      const response = await downloadRequest(9999, ['dividend'])
      expect(response).toEqual({ success: false, error: '楽天証券のサイトで使用してください。楽天証券のタブを開いてからもう一度お試しください。', code: 'not-rakuten-tab' })
      expect(chrome.tabs.sendMessage).not.toHaveBeenCalled()
    })

    it('tabId 未指定かつアクティブタブが無い場合はエラーになる', async () => {
      vi.mocked(chrome.tabs.query).mockResolvedValueOnce([])
      const response = await downloadRequest(undefined, ['dividend'])
      expect(response).toEqual({ success: false, error: '楽天証券のタブが見つかりませんでした。楽天証券のタブを開いたまま、もう一度お試しください。', code: 'target-tab-missing' })
    })

    it('未対応のダウンロードタイプはエラーになる', async () => {
      await sendRuntimeMessage({ action: 'page-ready' }, senderWithTab(111))
      const response = await downloadRequest(111, ['unknown-type' as CsvDownloadType])
      expect(response).toEqual({
        success: false,
        error: '拡張機能を再読み込みしてから、もう一度お試しください。直らない場合は拡張機能の更新を確認してください。',
        code: 'unsupported',
      })
    })

    it('各ステップ成功時は保存開始を返しグルーピング通りに content script を呼ぶ', async () => {
      await sendRuntimeMessage({ action: 'page-ready' }, senderWithTab(112))
      const response = (await downloadRequest(112, ['dividend'])) as DownloadResponse
      expect(response).toMatchObject({ success: true, message: expect.stringMatching(/保存.*開始/) })

      const calls = vi.mocked(chrome.tabs.sendMessage).mock.calls.filter(call => (call[1] as ChromeMessage).action !== 'check-csv-download-step')
      // 接続確認(1) + 4ステップグループ = 5回
      expect(calls).toHaveLength(5)
      // 0: 接続確認
      expect(calls[1][1]).toMatchObject({
        action: 'execute-csv-download-steps',
        payload: { downloadSteps: ['navigate-to-page'] },
      })
      expect(calls[2][1]).toMatchObject({
        action: 'execute-csv-download-steps',
        payload: { downloadSteps: ['select-period'] },
      })
      expect(calls[3][1]).toMatchObject({
        action: 'execute-csv-download-steps',
        payload: { downloadSteps: ['display-data'] },
      })
      expect(calls[4][1]).toMatchObject({
        action: 'execute-csv-download-steps',
        payload: { downloadSteps: ['download-csv'] },
      })
    })

    it('途中の単一ステップが失敗した場合はそのステップ名とエラーを含めて返す', async () => {
      await sendRuntimeMessage({ action: 'page-ready' }, senderWithTab(113))
      setTabsSendMessageImpl((_tabId, message, callback) => {
        const steps = sentSteps(message)
        if (steps.includes('display-data')) {
          callback?.({ success: false, error: '表示ステップ失敗(stub)', step: 'display-data' })
          return
        }
        callback?.({ success: true })
      })

      const response = (await downloadRequest(113, ['dividend'])) as DownloadResponse
      expect(response.success).toBe(false)
      expect(response.error).toContain('データ表示')
      expect(response.error).toContain('もう一度お試しください')
    })

    it('途中のステップ群が失敗した場合は失敗ステップ名を引き継いで返す', async () => {
      await sendRuntimeMessage({ action: 'page-ready' }, senderWithTab(114))
      setTabsSendMessageImpl((_tabId, message, callback) => {
        const steps = sentSteps(message)
        if (steps.includes('select-period')) {
          callback?.({ success: false, error: '期間選択失敗(stub)', step: 'select-period' })
          return
        }
        callback?.({ success: true })
      })

      const response = (await downloadRequest(114, ['dividend'])) as DownloadResponse
      expect(response.success).toBe(false)
      expect(response.error).toContain('期間選択')
      expect(response.error).toContain('もう一度お試しください')
    })

    it('contentが確定させたステップ失敗は送り直さずエラーになる', async () => {
      await sendRuntimeMessage({ action: 'page-ready' }, senderWithTab(115))
      setTabsSendMessageImpl((_tabId, message, callback) => {
        if (message.action === 'check-csv-download-step') {
          callback?.({ success: true })
          return
        }
        callback?.({ success: false, error: '常時失敗(stub)' })
      })

      const response = (await downloadRequest(115, ['dividend'])) as DownloadResponse
      expect(response.success).toBe(false)
      expect(response.error).toContain('常時失敗(stub)')
      expect(vi.mocked(chrome.tabs.sendMessage).mock.calls.filter(call => (call[1] as ChromeMessage).action === 'execute-csv-download-steps')).toHaveLength(1)
    })
  })

  describe('タブ状態管理', () => {
    it("status complete かつ楽天証券URLでタブが登録される", () => {
      tabUpdatedListener(301, { status: 'complete' }, { url: RAKUTEN_URL })
      expect(Array.from(getService().getState().rakutenTabs)).toContain(301)
    })

    it('非楽天証券URLでは登録されない', () => {
      tabUpdatedListener(302, { status: 'complete' }, { url: OTHER_URL })
      expect(Array.from(getService().getState().rakutenTabs)).not.toContain(302)
    })

    it('楽天証券タブが非楽天証券URLに遷移すると登録が削除される', () => {
      tabUpdatedListener(303, { status: 'complete' }, { url: RAKUTEN_URL })
      expect(Array.from(getService().getState().rakutenTabs)).toContain(303)
      tabUpdatedListener(303, { status: 'complete' }, { url: OTHER_URL })
      expect(Array.from(getService().getState().rakutenTabs)).not.toContain(303)
    })

    it('移動後に URL が取得できないタブは登録とアクティブ状態を解除する', async () => {
      await sendRuntimeMessage({ action: 'page-ready' }, senderWithTab(306))
      expect(getService().getState().activeTabId).toBe(306)
      tabUpdatedListener(306, { status: 'complete' }, {})
      expect(getService().getState().rakutenTabs.has(306)).toBe(false)
      expect(getService().getState().activeTabId).toBeUndefined()
    })

    it('status が complete でない場合は登録されない', () => {
      tabUpdatedListener(304, { status: 'loading' }, { url: RAKUTEN_URL })
      expect(Array.from(getService().getState().rakutenTabs)).not.toContain(304)
    })

    it('onRemoved で登録タブが削除される', () => {
      tabUpdatedListener(305, { status: 'complete' }, { url: RAKUTEN_URL })
      expect(Array.from(getService().getState().rakutenTabs)).toContain(305)
      tabRemovedListener(305)
      expect(Array.from(getService().getState().rakutenTabs)).not.toContain(305)
    })
  })

  describe('popup の手動ダウンロード', () => {
    it('CSV保存ボタンの実行応答で完了する', async () => {
      await sendRuntimeMessage({ action: 'page-ready' }, senderWithTab(401))
      setTabsSendMessageImpl((_tabId, _message, callback) => callback?.({ success: true }))

      const response = (await downloadRequest(401, ['dividend'])) as DownloadResponse
      expect(response.success).toBe(true)
    })
  })

  describe('popup の中止と進捗', () => {
    it('開き直したタブだけに実行中の選択・進捗と途中で失敗した結果を返す', async () => {
      const tabId = 606
      const executionId = 'running'
      const selectedOptions: CsvDownloadType[] = ['fundbalance', 'assetbalance', 'dividend']
      await sendRuntimeMessage({ action: 'page-ready' }, senderWithTab(tabId))
      let release!: (response: DownloadResponse) => void
      setTabsSendMessageImpl((_tabId, message, callback) => {
        if (message.payload?.saveCsvKind === 'assetbalance' && sentSteps(message).includes('download-csv')) {
          release = callback!
          return
        }
        callback?.({ success: true })
      })
      const pending = downloadRequestWithExecutionId(tabId, selectedOptions, executionId)
      await vi.waitFor(() => expect(release).toBeDefined())
      const progress = { action: 'download-progress-request', payload: { tabId } }
      const watch = { action: 'download-result-request', payload: { tabId } }
      const result = sendRuntimeMessage(watch)
      const active = await sendRuntimeMessage(progress)
      const other = await sendRuntimeMessage({ ...progress, payload: { tabId: 607 } })
      const invalid = await sendRuntimeMessage({ action: progress.action, payload: { executionId } }, senderWithTab(607))
      release({ success: false, code: 'intercept-missing' })
      const failed = await pending
      expect(failed).toMatchObject({ success: false, completed: 1 })
      expect(await result).toEqual(failed)
      expect(active).toMatchObject({ success: true, executionId, selectedOptions, completed: 1, total: 3 })
      expect(other).toMatchObject({ success: false })
      expect(invalid).toMatchObject({ success: false })
      expect(await sendRuntimeMessage(progress)).toMatchObject({ success: false })
      expect(await sendRuntimeMessage(watch)).toBeNull()
    })

    it('中止メッセージで実行中を中止し、コンテンツへ中止を伝える', async () => {
      await sendRuntimeMessage({ action: 'page-ready' }, senderWithTab(601))
      let blocked = false
      setTabsSendMessageImpl((_tabId, message, callback) => {
        if (message.action === 'execute-csv-download-steps') {
          blocked = true
          return
        }
        callback?.({ success: true })
      })

      const executionId = 'popup-cancel-1'
      const pending = downloadRequestWithExecutionId(601, ['assetbalance'], executionId)
      await vi.waitFor(() => expect(blocked).toBe(true))

      const cancelResponse = await sendRuntimeMessage(
        { action: 'cancel-csv-download', payload: { executionId } },
        {}
      )
      expect(cancelResponse).toEqual({ success: true })

      const response = (await pending) as DownloadResponse
      expect(response.success).toBe(false)
      expect(response.code).toBe('cancelled')
      expect(
        vi
          .mocked(chrome.tabs.sendMessage)
          .mock.calls.some((call) => (call[1] as ChromeMessage).action === 'cancel-csv-download')
      ).toBe(true)
    })

    it('実行中のタブへの重複依頼は断り、終われば受け付ける', async () => {
      await sendRuntimeMessage({ action: 'page-ready' }, senderWithTab(603))
      let release: ((response: DownloadResponse) => void) | undefined
      setTabsSendMessageImpl((_tabId, message, callback) => {
        if (message.action === 'execute-csv-download-steps' && !release) {
          release = callback as (response: DownloadResponse) => void
          return
        }
        callback?.({ success: true })
      })
      const first = downloadRequestWithExecutionId(603, ['assetbalance'], 'popup-first')
      await vi.waitFor(() => expect(release).toBeDefined())

      const second = (await downloadRequestWithExecutionId(603, ['assetbalance'], 'popup-second')) as DownloadResponse
      expect(second.code).toBe('already-running')

      release?.({ success: true })
      expect(((await first) as DownloadResponse).success).toBe(true)
      const third = (await downloadRequestWithExecutionId(603, ['assetbalance'], 'popup-third')) as DownloadResponse
      expect(third.success).toBe(true)
    })

    it('証券アプリからの取得が使っているタブへの依頼は断る', async () => {
      await sendRuntimeMessage({ action: 'page-ready' }, senderWithTab(604))
      const service = (globalThis as unknown as {
        rakutenCsvService: { getExternalRequestHandler(): { isUsingTab(tabId: number): boolean } }
      }).rakutenCsvService
      vi.spyOn(service.getExternalRequestHandler(), 'isUsingTab').mockImplementation((tabId) => tabId === 604)
      const response = (await downloadRequestWithExecutionId(604, ['assetbalance'], 'popup-external')) as DownloadResponse
      expect(response.code).toBe('already-running')
    })

    it('起動直後でタブの一覧が空でも、開いているURLを見て取得する', async () => {
      vi.mocked(chrome.tabs.get).mockResolvedValue({
        id: 605, url: 'https://member.rakuten-sec.co.jp/app/',
      } as chrome.tabs.Tab)
      setTabsSendMessageImpl((_tabId, _message, callback) => callback?.({ success: true }))
      const response = (await downloadRequestWithExecutionId(605, ['assetbalance'], 'popup-restart')) as DownloadResponse
      expect(response.success).toBe(true)
    })

    it('種類の完了ごとに進捗を返す', async () => {
      await sendRuntimeMessage({ action: 'page-ready' }, senderWithTab(602))
      let executeCount = 0
      let releaseBlocked!: (response: DownloadResponse) => void
      setTabsSendMessageImpl((_tabId, message, callback) => {
        if (message.action === 'execute-csv-download-steps') {
          executeCount += 1
          if (executeCount === 3) {
            releaseBlocked = callback as (response: DownloadResponse) => void
            return
          }
          callback?.({ success: true })
          return
        }
        callback?.({ success: true })
      })

      const executionId = 'popup-progress-1'
      const pending = downloadRequestWithExecutionId(602, ['assetbalance', 'fundbalance'], executionId)
      await vi.waitFor(() => expect(executeCount).toBeGreaterThanOrEqual(3))

      const progress = (await sendRuntimeMessage(
        { action: 'download-progress-request', payload: { executionId } },
        {}
      )) as { success: boolean; completed?: number; total?: number }
      expect(progress).toMatchObject({ success: true, completed: 1, total: 2 })

      releaseBlocked({ success: true })
      const response = (await pending) as DownloadResponse
      expect(response.success).toBe(true)
    })
  })
})
