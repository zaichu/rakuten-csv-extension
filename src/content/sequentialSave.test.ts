import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestExecutor, resetTestDoubles, sentSteps, silenceConsole, stubTabsSendMessage } from '../tests/fixtures'
import { RakutenUtils } from '../utils'
import { CSV_INTERCEPT_RESULT_TYPE, type CsvDownloadType } from '../types'
import { disarm } from './rakutenInterceptCsv'

const stockHeader = '銘柄コード,数量\r\n'
const fundHeader = '投資信託種別,ファンド,保有数量[口]\r\n'

describe('ポップアップからのCSV保存', () => {
  let listener: Parameters<typeof chrome.runtime.onMessage.addListener>[0]
  const events: string[] = []
  const blobs: Blob[] = []
  const fetchCsv = vi.fn<typeof fetch>()
  const sendMessage = chrome.runtime.sendMessage as ReturnType<typeof vi.fn>

  beforeAll(async () => {
    vi.spyOn(RakutenUtils, 'isRakutenSecurities').mockReturnValue(true)
    await import('./rakutenContentScript')
    listener = vi.mocked(chrome.runtime.onMessage.addListener).mock.calls[0][0]
  })

  beforeEach(() => {
    silenceConsole()
    sendMessage.mockResolvedValue({ success: true })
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

  function save(selectedOptions: CsvDownloadType[] = ['assetbalance', 'fundbalance'], signal?: AbortSignal) {
    return createTestExecutor().executeDownloadRequest({
      action: 'download-csv-request',
      payload: { selectedOptions },
    }, undefined, signal)
  }

  it('本文を最後まで受け取って元の名前とバイト列で保存してから次へ進む', async () => {
    const bytes = new Uint8Array([150, 193, 149, 191, 131, 82, 129, 91, 131, 104, 44, 144, 148, 151, 202, 13, 10])
    const body = new TransformStream<Uint8Array>()
    const writer = body.writable.getWriter()
    fetchCsv.mockResolvedValueOnce(new Response(body.readable, {
      headers: { 'Content-Disposition': 'attachment; filename="stocks.csv"' },
    })).mockResolvedValueOnce(new Response(fundHeader, {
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
    ['HTTP 503', 'intercept-missing', new Response(stockHeader, { status: 503 })],
    ['部分応答', 'intercept-missing', new Response(stockHeader, { status: 206 })],
    ['末尾の文字が不完全', 'intercept-missing', new Response(new Uint8Array([...new TextEncoder().encode(stockHeader), 0x82]))],
    ['HTML本文', 'intercept-missing', new Response('<html>ログイン</html>')],
    ['空の本文', 'intercept-missing', new Response('')],
    ['受信中断', 'intercept-missing', new Response(new ReadableStream({
      start(controller) { controller.error(new Error('中断')) },
    }))],
    ['拡張子が .html', 'intercept-missing', new Response(stockHeader, {
      headers: { 'Content-Disposition': 'attachment; filename=error.html' },
    })],
    ['形式がJSON', 'intercept-missing', new Response(stockHeader, {
      headers: { 'Content-Type': 'application/json' },
    })],
    ['見出し不足', 'csv-kind-mismatch', new Response('銘柄,数')],
    ['JSON本文', 'csv-kind-mismatch', new Response('{"error":true}', {
      headers: { 'Content-Type': 'application/json' },
    })],
    ['ファイル名が正しくても別の種類の見出し', 'csv-kind-mismatch', new Response(fundHeader, {
      headers: { 'Content-Disposition': 'attachment; filename="assetbalance_jp.csv"' },
    })],
  ] as const)('先頭のCSVが保存できないときは種類を伝えて停止する（%s）', async (_, code, response) => {
    fetchCsv.mockResolvedValueOnce(response)
    const result = await save()
    expect(result).toMatchObject({ success: false, code })
    expect(result.error).toContain('保有銘柄')
    if (code === 'csv-kind-mismatch') expect(result.error).toContain('見出し')
    expect(events).toEqual(['navigate', 'click'])
    expect(blobs).toHaveLength(0)
  })

  it('最後のCSVの受信失敗も種類を伝える', async () => {
    fetchCsv.mockResolvedValueOnce(new Response(stockHeader, {
      headers: { 'Content-Disposition': 'attachment; filename=first.csv' },
    })).mockRejectedValueOnce(new Error('通信失敗'))
    const result = await save()
    expect(result.success).toBe(false)
    expect(result.error).toContain('投資信託の保有残高')
    expect(events).toEqual(['navigate', 'click', 'first.csv', 'navigate', 'click'])
  })

  it('1種類でも見出しだけのCSVを保存してから成功を返す', async () => {
    fetchCsv.mockResolvedValueOnce(new Response(stockHeader))
    const result = await save(['assetbalance'])
    expect(result.success).toBe(true)
    expect(events).toEqual(['navigate', 'click', 'download.csv'])
    expect(await blobs[0].text()).toBe(stockHeader)
  })

  it('本文の受信中に実行記録が消えたら保存せず次の種類にも進まない', async () => {
    fetchCsv.mockImplementationOnce(async () => {
      sendMessage.mockResolvedValue({ success: false })
      return new Response(stockHeader)
    })
    const result = await save()
    expect(events).toEqual(['navigate', 'click'])
    expect(blobs).toHaveLength(0)
    expect(result).toMatchObject({ success: false, code: 'interrupted' })
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({
      action: 'download-progress-request', payload: { executionId: expect.any(String) },
    })
  })

  it.each([
    ['assetbalance'],
    ['assetbalance', 'fundbalance'],
  ] as const)('401なら保存せずログインを案内する %#', async (...kinds) => {
    fetchCsv.mockResolvedValueOnce(new Response('', { status: 401 }))
    const result = await save(kinds)
    expect(result).toMatchObject({ success: false, code: 'login-required' })
    expect(result.error).toContain('ログイン')
    expect(events).toEqual(['navigate', 'click'])
    expect(blobs).toHaveLength(0)
  })

  it('保存を開始できないときは失敗し、例外内のURLをログに残さない', async () => {
    fetchCsv.mockResolvedValueOnce(new Response(stockHeader))
    vi.mocked(HTMLAnchorElement.prototype.click).mockImplementationOnce(() => {
      throw new Error('https://example.com/account/UX-FAKE-2468')
    })
    const result = await save(['assetbalance'])
    expect(result.success).toBe(false)
    expect(vi.mocked(console.error).mock.calls.flat().some(arg => String(arg).includes('UX-FAKE-2468'))).toBe(false)
  })

  it('受信中に中止した場合は遅れて届いた本文を保存しない', async () => {
    const controller = new AbortController()
    let finish!: (response: Response) => void
    fetchCsv.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const pending = save(['assetbalance', 'fundbalance'], controller.signal)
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
    finish(new Response(stockHeader))
    await received
    expect(events).toEqual(['navigate', 'click'])
    expect(blobs).toHaveLength(0)
  })
})
