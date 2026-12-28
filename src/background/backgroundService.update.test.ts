// @vitest-environment node

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import './backgroundService'
import { silenceConsole, resetTestDoubles } from '../tests/fixtures'
import type { ExtensionState } from '../types'

type InstalledListener = (details: chrome.runtime.InstalledDetails) => void
type StartupListener = () => void
type MessageListener = (
  message: { action: string },
  sender: chrome.runtime.MessageSender,
  sendResponse: (response: unknown) => void
) => boolean
type RemovedListener = (tabId: number) => void

function getService(): { getState(): ExtensionState } {
  const service = (globalThis as unknown as { rakutenCsvService?: { getState(): ExtensionState } })
    .rakutenCsvService
  if (!service) {
    throw new Error('backgroundService のシングルトンが初期化されていません')
  }
  return service
}

function lastListener<T>(mockFn: unknown): T {
  const mock = mockFn as { mock: { calls: unknown[][] } }
  return mock.mock.calls[mock.mock.calls.length - 1][0] as T
}

describe('backgroundService 更新と起動', () => {
  let installedListener!: InstalledListener
  let startupListener!: StartupListener
  let messageListener!: MessageListener
  let removedListener!: RemovedListener

function senderWithTab(tabId: number): chrome.runtime.MessageSender {
  return { tab: { id: tabId } as chrome.tabs.Tab } as chrome.runtime.MessageSender
}

  function sendMessage(
    message: { action: string },
    sender: chrome.runtime.MessageSender = {}
  ): Promise<unknown> {
    return new Promise((resolve) => {
      messageListener(message, sender, resolve)
    })
  }

  beforeAll(() => {
    installedListener = lastListener<InstalledListener>(chrome.runtime.onInstalled.addListener)
    startupListener = lastListener<StartupListener>(chrome.runtime.onStartup.addListener)
    messageListener = lastListener<MessageListener>(chrome.runtime.onMessage.addListener)
    removedListener = lastListener<RemovedListener>(chrome.tabs.onRemoved.addListener)
    expect(installedListener).toBeTypeOf('function')
    expect(startupListener).toBeTypeOf('function')
  })

  beforeEach(() => {
    silenceConsole()
  })

  afterEach(() => {
    for (const tabId of Array.from(getService().getState().rakutenTabs)) {
      removedListener(tabId)
    }
    resetTestDoubles()
  })

  it('更新時は楽天タブへ更新完了を知らせる', async () => {
    await sendMessage({ action: 'page-ready' }, senderWithTab(701))
    const sendMock = chrome.tabs.sendMessage as unknown as ReturnType<typeof vi.fn>
    sendMock.mockImplementation(
      (_tabId: unknown, _message: unknown, callback?: (response: unknown) => void) => {
        callback?.({})
      }
    )

    installedListener({ reason: 'update' } as chrome.runtime.InstalledDetails)

    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      701,
      { action: 'extension-updated' },
      expect.any(Function)
    )
  })

  it('応答のないタブは更新通知の対象から外す', async () => {
    await sendMessage({ action: 'page-ready' }, senderWithTab(703))
    const runtime = chrome.runtime as unknown as { lastError?: { message: string } }
    runtime.lastError = { message: 'Could not establish connection' }
    const deadMock = chrome.tabs.sendMessage as unknown as ReturnType<typeof vi.fn>
    deadMock.mockImplementation(
      (_tabId: unknown, _message: unknown, callback?: () => void) => {
        callback?.()
      }
    )
    try {
      installedListener({ reason: 'update' } as chrome.runtime.InstalledDetails)
    } finally {
      delete runtime.lastError
    }

    expect(Array.from(getService().getState().rakutenTabs)).not.toContain(703)
  })

  it('初回導入時は何も送らない', async () => {
    await sendMessage({ action: 'page-ready' }, senderWithTab(702))
    vi.mocked(chrome.tabs.sendMessage).mockClear()

    installedListener({ reason: 'install' } as chrome.runtime.InstalledDetails)

    expect(chrome.tabs.sendMessage).not.toHaveBeenCalled()
  })

  it('起動時は既存の楽天タブを探す', () => {
    const queryMock = chrome.tabs.query as unknown as ReturnType<typeof vi.fn>
    queryMock.mockImplementation((_query: unknown, callback?: (tabs: { id: number; url?: string }[]) => void) => {
      callback?.([{ id: 704, url: 'https://www.rakuten-sec.co.jp/' }, { id: 705 }])
    })

    startupListener()

    expect(chrome.tabs.query).toHaveBeenCalledWith(
      { url: 'https://*.rakuten-sec.co.jp/*' },
      expect.any(Function)
    )
    expect(Array.from(getService().getState().rakutenTabs)).toContain(704)
    expect(getService().getState().rakutenTabs.has(705)).toBe(false)
  })
})
