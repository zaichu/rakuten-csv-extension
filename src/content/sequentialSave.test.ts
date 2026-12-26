import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestExecutor, resetTestDoubles, sentSteps, silenceConsole, stubTabsSendMessage } from '../tests/fixtures'
import { RakutenUtils } from '../utils'
import { CSV_INTERCEPT_RESULT_TYPE } from '../types'
import { onExecute } from './rakutenContentScript'
import { disarm } from './rakutenInterceptCsv'

describe('ポップアップからの複数CSV保存', () => {
  let listener: Parameters<typeof chrome.runtime.onMessage.addListener>[0]
  const events: string[] = []
  const blobs: Blob[] = []
  const fetchCsv = vi.fn<typeof fetch>()

  beforeAll(() => {
    vi.spyOn(RakutenUtils, 'isRakutenSecurities').mockReturnValue(true)
    onExecute()
    listener = vi.mocked(chrome.runtime.onMessage.addListener).mock.calls[0][0]
  })

  beforeEach(() => {
    silenceConsole()
    vi.spyOn(RakutenUtils, 'isRakutenSecurities').mockReturnValue(true)
    document.body.innerHTML = '<form action="/csv"><button>CSV</button></form>'
    const button = document.querySelector('button')!
    button.setAttribute('onclick', 'csvOutput(); csvDownLoad()')
    button.onclick = () => events.push('click')
    button.form!.onsubmit = event => event.preventDefault()
    vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 30))
    events.length = 0
    blobs.length = 0
    fetchCsv.mockReset()
    vi.stubGlobal('fetch', fetchCsv)
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL(blob: Blob) {
        blobs.push(blob)
        return 'blob:mock'
      }
      static revokeObjectURL() {}
    })
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      events.push(this.download)
    })
    stubTabsSendMessage((_tab, message, callback) => {
      if (message.payload?.step === 'navigate-to-page') {
        callback?.({ success: true })
      } else if (sentSteps(message).includes('navigate-to-page')) {
        events.push('navigate')
        callback?.({ success: true })
      } else {
        listener(message, {} as chrome.runtime.MessageSender, callback!)
      }
    })
  })

  afterEach(() => {
    disarm()
    vi.unstubAllGlobals()
    resetTestDoubles()
  })

  function save(signal?: AbortSignal) {
    return createTestExecutor().executeDownloadRequest({
      action: 'download-csv-request',
      payload: { selectedOptions: ['assetbalance', 'fundbalance'] },
    }, undefined, signal)
  }

  it('本文を最後まで受け取って元の名前とバイト列で保存してから次へ進む', async () => {
    const bytes = new Uint8Array([150, 193, 149, 191, 44, 49, 13, 10])
    const body = new TransformStream<Uint8Array>()
    const writer = body.writable.getWriter()
    fetchCsv.mockResolvedValueOnce(new Response(body.readable, {
      headers: { 'Content-Disposition': 'attachment; filename="stocks.csv"' },
    })).mockResolvedValueOnce(new Response('ファンド,口数\r\n', {
      headers: { 'Content-Disposition': "attachment; filename=funds.csv; filename*=UTF-8''%E6%8A%95%E4%BF%A1.csv" },
    }))

    const pending = save()
    await vi.waitFor(() => expect(events).toContain('click'))
    expect(events).toEqual(['navigate', 'click'])
    await writer.write(bytes)
    expect(events).toEqual(['navigate', 'click'])
    await writer.close()
    expect((await pending).success).toBe(true)
    expect(events).toEqual(['navigate', 'click', 'stocks.csv', 'navigate', 'click', '投信.csv'])
    expect(new Uint8Array(await blobs[0].arrayBuffer())).toEqual(bytes)
  })

  it.each([
    new Response('error', { status: 503 }),
    new Response('銘柄,数', { status: 206 }),
    new Response('error', { headers: { 'Content-Disposition': 'attachment; filename=error.html' } }),
    new Response('<html>ログイン</html>'),
    new Response(''),
    new Response('{"error":true}', { headers: { 'Content-Type': 'application/json' } }),
    new Response(new ReadableStream({ start(controller) { controller.error(new Error('中断')) } })),
  ])('先頭のCSVを受け取れないときは種類を伝えて停止する %#', async response => {
    fetchCsv.mockResolvedValueOnce(response)
    const result = await save()
    expect(result.success).toBe(false)
    expect(result.error).toContain('保有銘柄')
    expect(events).toEqual(['navigate', 'click'])
    expect(blobs).toHaveLength(0)
  })

  it('最後のCSVの受信失敗も種類を伝える', async () => {
    fetchCsv.mockResolvedValueOnce(new Response('銘柄,数量', {
      headers: { 'Content-Disposition': 'attachment; filename=first.csv' },
    })).mockRejectedValueOnce(new Error('通信失敗'))
    const result = await save()
    expect(result.success).toBe(false)
    expect(result.error).toContain('投資信託の保有残高')
    expect(events).toEqual(['navigate', 'click', 'first.csv', 'navigate', 'click'])
  })

  it('1種類だけのときはサイトの保存操作をそのまま使う', async () => {
    const result = await createTestExecutor().executeDownloadRequest({
      action: 'download-csv-request',
      payload: { selectedOptions: ['assetbalance'] },
    })
    expect(result.success).toBe(true)
    await vi.waitFor(() => expect(events).toEqual(['navigate', 'click']))
    expect(fetchCsv).not.toHaveBeenCalled()
    expect(blobs).toHaveLength(0)
  })

  it('受信中に中止した場合は遅れて届いた本文を保存しない', async () => {
    const controller = new AbortController()
    let finish!: (response: Response) => void
    fetchCsv.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const pending = save(controller.signal)
    await vi.waitFor(() => expect(fetchCsv).toHaveBeenCalledOnce())
    controller.abort()
    expect(await pending).toMatchObject({ success: false, code: 'cancelled' })
    const received = new Promise<void>(resolve => {
      window.addEventListener('message', function onResult(event) {
        if (event.data?.type !== CSV_INTERCEPT_RESULT_TYPE) return
        window.removeEventListener('message', onResult)
        resolve()
      })
    })
    finish(new Response('銘柄,数量'))
    await received
    expect(events).toEqual(['navigate', 'click'])
    expect(blobs).toHaveLength(0)
  })
})
