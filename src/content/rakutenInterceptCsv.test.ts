import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { arm, disarm, isArmed } from './rakutenInterceptCsv'

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

describe('rakutenInterceptCsv (MAIN world)', () => {
  beforeEach(() => {
    disarm()
    document.body.innerHTML = ''
  })

  afterEach(() => {
    disarm()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('古い実行の解除要求は新しい横取りを解除しない', () => {
    arm('old-run')
    arm('new-run')

    disarm('old-run')

    expect(isArmed()).toBe(true)
    disarm('new-run')
    expect(isArmed()).toBe(false)
  })

  it('古いCSV通信の完了は新しい横取りを解除しない', async () => {
    let finishFetch!: (response: Response) => void
    vi.stubGlobal('fetch', () => new Promise<Response>((resolve) => {
      finishFetch = resolve
    }))

    arm('old-run')
    const form = document.createElement('form')
    form.action = 'https://example.com/csv'
    document.body.appendChild(form)
    form.submit()

    arm('new-run')
    finishFetch(new Response(new ArrayBuffer(1), { status: 200, headers: { 'content-type': 'text/csv' } }))
    await flush()
    await flush()

    expect(isArmed()).toBe(true)
    disarm('new-run')
  })

  it('CSVの応答待ちでも通常のリンクとフォーム送信を妨げない', () => {
    vi.useFakeTimers()
    const fetchSpy = vi.fn(() => new Promise<Response>(() => {}))
    vi.stubGlobal('fetch', fetchSpy)
    const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {})
    document.body.innerHTML = '<form action="/csv"></form><a href="#next"></a><form></form>'
    const [csv, other] = document.querySelectorAll('form')
    const link = document.querySelector('a')!
    arm('pending')
    csv.submit()

    const click = new MouseEvent('click', { bubbles: true, cancelable: true })
    const send = new Event('submit', { bubbles: true, cancelable: true })
    link.dispatchEvent(click)
    other.dispatchEvent(send)
    other.submit()

    expect(click.defaultPrevented).toBe(false)
    expect(send.defaultPrevented).toBe(false)
    expect(submit).toHaveBeenCalledOnce()
    expect(fetchSpy).toHaveBeenCalledOnce()
  })

  it.each(['リンク', 'フォーム'])('前回の%sの遅延処理が新しい取得を横取りしない', async (target) => {
    vi.useFakeTimers()
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    document.body.innerHTML = '<a href="/old"></a><form action="/old"></form>'
    arm('old-run')
    if (target === 'リンク') document.querySelector('a')!.click()
    else document.querySelector('form')!.requestSubmit()
    arm('new-run')
    await vi.runAllTimersAsync()

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(isArmed()).toBe(true)
  })

  it('合図なしでは横取りしない', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)

    const form = document.createElement('form')
    form.method = 'POST'
    form.action = 'https://example.com/csv'
    document.body.appendChild(form)

    form.submit()

    await flush()
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(isArmed()).toBe(false)
  })

  it('submit で同一 method の fetch を行い元 submit を抑止する', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(new ArrayBuffer(4), { status: 200, headers: { 'content-type': 'text/csv' } })
    )
    vi.stubGlobal('fetch', fetchSpy)

    arm('nonce-submit')
    const form = document.createElement('form')
    form.method = 'POST'
    form.action = 'https://example.com/csv'
    const input = document.createElement('input')
    input.name = 'q'
    input.value = 'secret-value'
    form.appendChild(input)
    document.body.appendChild(form)

    const messages: unknown[] = []
    const listener = (event: MessageEvent): void => { messages.push(event.data) }
    window.addEventListener('message', listener)

    form.submit()

    for (let attempt = 0; attempt < 8; attempt++) await flush()

    window.removeEventListener('message', listener)

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [, options] = fetchSpy.mock.calls[0]
    expect(options.method).toBe('POST')
    expect(options.credentials).toBe('include')
    expect(isArmed()).toBe(false)
    expect(messages.some((m) => (m as { ok?: boolean }).ok === true)).toBe(true)
  })

  it('GET form の送信では action の既存 query をフォーム値で置き換える', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(new ArrayBuffer(2), { status: 200, headers: { 'content-type': 'text/csv' } })
    )
    vi.stubGlobal('fetch', fetchSpy)

    arm('nonce-get-query')
    const form = document.createElement('form')
    form.method = 'GET'
    form.action = 'https://example.com/csv?old=stale&shared=old'
    const input = document.createElement('input')
    input.name = 'shared'
    input.value = 'new'
    form.appendChild(input)
    document.body.appendChild(form)

    form.submit()
    await flush()

    expect(String(fetchSpy.mock.calls[0][0])).toBe('https://example.com/csv?shared=new')
  })

  it('fetch 失敗でも元 API を復元する', async () => {
    const fetchSpy = vi.fn().mockRejectedValue(new Error('network down'))
    vi.stubGlobal('fetch', fetchSpy)

    arm('nonce-fail')
    const form = document.createElement('form')
    form.method = 'GET'
    form.action = 'https://example.com/csv'
    document.body.appendChild(form)

    form.submit()
    await flush()
    await flush()

    expect(isArmed()).toBe(false)
    expect(typeof HTMLFormElement.prototype.submit).toBe('function')
  })

  it('HTML レスポンスは失敗として返す', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html' } })
    )
    vi.stubGlobal('fetch', fetchSpy)

    arm('nonce-html')
    const messages: unknown[] = []
    const listener = (event: MessageEvent): void => { messages.push(event.data) }
    window.addEventListener('message', listener)

    const form = document.createElement('form')
    form.method = 'GET'
    form.action = 'https://example.com/csv'
    document.body.appendChild(form)
    form.submit()

    await flush()
    await flush()

    window.removeEventListener('message', listener)

    const result = messages.find((m) => (m as { type?: string }).type === 'rakuten-csv-intercept:result') as
      | { ok?: boolean; error?: string; contentType?: string }
      | undefined
    expect(result?.ok).toBe(false)
    expect(result?.error).toContain('text/html')
    expect(result?.error).not.toContain('secret')
  })

  it('requestSubmit / anchor / location / window.open を捕捉する', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(new ArrayBuffer(2), { status: 200, headers: { 'content-type': 'text/csv' } })
    )
    vi.stubGlobal('fetch', fetchSpy)

    arm('n1')
    const form = document.createElement('form')
    form.method = 'POST'
    form.action = 'https://example.com/csv'
    document.body.appendChild(form)
    form.requestSubmit()
    await flush()
    await flush()
    expect(fetchSpy).toHaveBeenCalled()

    disarm()
    arm('n2')
    fetchSpy.mockClear()
    const a = document.createElement('a')
    a.href = 'https://example.com/csv'
    document.body.appendChild(a)
    a.click()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(fetchSpy).toHaveBeenCalled()

    disarm()
    arm('n4')
    fetchSpy.mockClear()
    window.open('https://example.com/csv')
    await flush()
    await flush()
    expect(fetchSpy).toHaveBeenCalled()
  })

  it('楽天ページの blob URL anchor を fetch して本文を返す', async () => {
    const blobUrl = 'blob:https://www.rakuten-sec.co.jp/csv-id'
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response('csv,data', { status: 200, headers: { 'content-type': 'text/csv' } })
    )
    vi.stubGlobal('fetch', fetchSpy)
    arm('nonce-blob-anchor')
    const messages: unknown[] = []
    const listener = (event: MessageEvent): void => { messages.push(event.data) }
    window.addEventListener('message', listener)
    const anchor = document.createElement('a')
    anchor.href = blobUrl
    anchor.download = '保有銘柄.csv'
    document.body.appendChild(anchor)
    anchor.click()
    for (let attempt = 0; attempt < 8; attempt++) await flush()
    window.removeEventListener('message', listener)

    expect(fetchSpy).toHaveBeenCalledWith(blobUrl, { method: 'GET', body: undefined, credentials: 'include' })
    expect(messages).toContainEqual(expect.objectContaining({ ok: true, filename: anchor.download }))
  })

  it('fetch rejection の本文を結果に含めない', async () => {
    const fetchSpy = vi.fn().mockRejectedValue(new Error('https://example.com/csv?secret=leak failed'))
    vi.stubGlobal('fetch', fetchSpy)

    arm('nonce-secret')
    const messages: unknown[] = []
    const listener = (event: MessageEvent): void => { messages.push(event.data) }
    window.addEventListener('message', listener)

    const form = document.createElement('form')
    form.method = 'GET'
    form.action = 'https://example.com/csv'
    document.body.appendChild(form)
    form.submit()

    await flush()
    await flush()

    window.removeEventListener('message', listener)

    const result = messages.find((m) => (m as { type?: string }).type === 'rakuten-csv-intercept:result') as
      | { ok?: boolean; error?: string }
      | undefined
    expect(result?.ok).toBe(false)
    expect(result?.error).not.toContain('secret')
    expect(result?.error).not.toContain('http')
    expect(result?.error).toContain('form-submit')
  })

  it('GET form は値を query に含め body なしで fetch する', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(new ArrayBuffer(2), { status: 200, headers: { 'content-type': 'text/csv' } })
    )
    vi.stubGlobal('fetch', fetchSpy)

    arm('nonce-get')
    const form = document.createElement('form')
    form.method = 'GET'
    form.action = 'https://example.com/csv'
    const input = document.createElement('input')
    input.name = 'q'
    input.value = 'v'
    form.appendChild(input)
    document.body.appendChild(form)

    form.submit()
    await flush()
    await flush()

    const [url, options] = fetchSpy.mock.calls[0]
    expect(String(url)).toContain('q=v')
    expect(options.body).toBeUndefined()
  })

  it('POST urlencoded は URLSearchParams を body にする', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(new ArrayBuffer(2), { status: 200, headers: { 'content-type': 'text/csv' } })
    )
    vi.stubGlobal('fetch', fetchSpy)

    arm('nonce-post-ue')
    const form = document.createElement('form')
    form.method = 'POST'
    form.enctype = 'application/x-www-form-urlencoded'
    form.action = 'https://example.com/csv'
    const input = document.createElement('input')
    input.name = 'q'
    input.value = 'v'
    form.appendChild(input)
    document.body.appendChild(form)

    form.submit()
    await flush()
    await flush()

    const [, options] = fetchSpy.mock.calls[0]
    expect(options.method).toBe('POST')
    expect(options.body).toBeInstanceOf(URLSearchParams)
  })

  it('POST multipart は FormData を body にする', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(new ArrayBuffer(2), { status: 200, headers: { 'content-type': 'text/csv' } })
    )
    vi.stubGlobal('fetch', fetchSpy)

    arm('nonce-post-mp')
    const form = document.createElement('form')
    form.method = 'POST'
    form.enctype = 'multipart/form-data'
    form.action = 'https://example.com/csv'
    const input = document.createElement('input')
    input.name = 'q'
    input.value = 'v'
    form.appendChild(input)
    document.body.appendChild(form)

    form.submit()
    await flush()
    await flush()

    const [, options] = fetchSpy.mock.calls[0]
    expect(options.body).toBeInstanceOf(FormData)
  })

  it('POST text/plain は仕様どおりに body を直列化する', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(new ArrayBuffer(2), { status: 200, headers: { 'content-type': 'text/csv' } })
    )
    vi.stubGlobal('fetch', fetchSpy)

    arm('nonce-post-tp')
    const form = document.createElement('form')
    form.method = 'POST'
    form.enctype = 'text/plain'
    form.action = 'https://example.com/csv'
    const input = document.createElement('input')
    input.name = 'q'
    input.value = 'v'
    form.appendChild(input)
    document.body.appendChild(form)

    form.submit()
    await flush()
    await flush()

    const [, options] = fetchSpy.mock.calls[0]
    expect(options.body).toBe('q=v')
  })

  it.each([
    [401, 'text/csv'],
    [500, 'text/plain'],
    [200, 'Text/HTML; charset=UTF-8'],
  ] as const)('%i %s は本文の読み込みも中止完了も待たずに失敗を通知する', async (status, contentType) => {
    const cancel = vi.fn(() => new Promise<void>(() => {}))
    const response = new Response(new ReadableStream({ cancel }), { status, headers: { 'content-type': contentType } })
    const read = vi.spyOn(response, 'arrayBuffer')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response))
    const post = vi.spyOn(window, 'postMessage')
    arm('headers')
    window.open('/csv')
    await flush()

    expect(read).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledOnce()
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({ ok: false, nonce: 'headers', status, contentType }),
      window.location.origin
    )
  })

  it('BOM/空白の後に HTML が始まる本文は拒否する', async () => {
    const html = new TextEncoder().encode('\ufeff   <html>login</html>')
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(html, { status: 200, headers: { 'content-type': 'text/csv' } })
    )
    vi.stubGlobal('fetch', fetchSpy)

    arm('nonce-bom')
    const messages: unknown[] = []
    const listener = (event: MessageEvent): void => { messages.push(event.data) }
    window.addEventListener('message', listener)

    const form = document.createElement('form')
    form.method = 'GET'
    form.action = 'https://example.com/csv'
    document.body.appendChild(form)
    form.submit()

    await flush()
    await flush()

    window.removeEventListener('message', listener)

    const result = messages.find((m) => (m as { type?: string }).type === 'rakuten-csv-intercept:result') as
      | { ok?: boolean; error?: string }
      | undefined
    expect(result?.ok).toBe(false)
  })

  it('requestSubmit でも fetch は1回だけ', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(new ArrayBuffer(2), { status: 200, headers: { 'content-type': 'text/csv' } })
    )
    vi.stubGlobal('fetch', fetchSpy)

    arm('nonce-reqsubmit-once')
    const form = document.createElement('form')
    form.method = 'POST'
    form.action = 'https://example.com/csv'
    document.body.appendChild(form)

    form.requestSubmit()
    await flush()
    await flush()

    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('requestSubmit submitter の form* 属性と name/value を反映する', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(new ArrayBuffer(2), { status: 200, headers: { 'content-type': 'text/csv' } })
    )
    vi.stubGlobal('fetch', fetchSpy)

    arm('nonce-submitter')
    const form = document.createElement('form')
    form.method = 'GET'
    form.action = 'https://example.com/csv'
    const button = document.createElement('button')
    button.type = 'submit'
    button.name = 'btn'
    button.value = 'go'
    button.setAttribute('formaction', 'https://example.com/other')
    button.setAttribute('formmethod', 'POST')
    button.setAttribute('formenctype', 'text/plain')
    form.appendChild(button)
    document.body.appendChild(form)

    form.requestSubmit(button)
    await flush()
    await flush()

    const [url, options] = fetchSpy.mock.calls[0]
    expect(String(url)).toBe('https://example.com/other')
    expect(options.method).toBe('POST')
    expect(options.body).toBe('btn=go')
  })

  it('クリックで保存先が更新されたら新しいリンクだけを取得する', async () => {
    vi.useFakeTimers()
    const fetchSpy = vi.fn().mockResolvedValue(new Response('csv'))
    vi.stubGlobal('fetch', fetchSpy)
    document.body.innerHTML = '<a href="/old.csv"></a>'
    const anchor = document.querySelector('a')!
    anchor.onclick = () => { anchor.href = '/fresh.csv' }

    arm('rewrite')
    anchor.click()
    await vi.runAllTimersAsync()

    expect(fetchSpy).toHaveBeenCalledOnce()
    expect(fetchSpy).toHaveBeenCalledWith(new URL('/fresh.csv', location.href).href, expect.anything())
  })

  it('anchor の onclick が requestSubmit しても fetch は1回でフォーム要求を使う', async () => {
    vi.useFakeTimers()
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(new ArrayBuffer(2), { status: 200, headers: { 'content-type': 'text/csv' } })
    )
    vi.stubGlobal('fetch', fetchSpy)

    arm('nonce-anchor-onclick')
    const form = document.createElement('form')
    form.method = 'POST'
    form.action = 'https://example.com/form'
    const input = document.createElement('input')
    input.name = 'q'
    input.value = 'v'
    form.appendChild(input)
    document.body.appendChild(form)

    const anchor = document.createElement('a')
    anchor.href = 'https://example.com/anchor'
    anchor.onclick = () => {
      form.requestSubmit()
    }
    document.body.appendChild(anchor)

    anchor.click()
    await vi.runAllTimersAsync()

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, options] = fetchSpy.mock.calls[0]
    expect(String(url)).toBe('https://example.com/form')
    expect(options.method).toBe('POST')
  })

  it('javascript anchor の既定動作を保ち、href を fetch しない', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(new ArrayBuffer(2), { status: 200, headers: { 'content-type': 'text/csv' } })
    )
    vi.stubGlobal('fetch', fetchSpy)

    arm('nonce-javascript-anchor')
    const form = document.createElement('form')
    form.method = 'POST'
    form.action = 'https://example.com/form'
    document.body.appendChild(form)
    const anchor = document.createElement('a')
    anchor.href = 'javascript:csvOutput()'
    anchor.onclick = () => form.requestSubmit()
    document.body.appendChild(anchor)
    anchor.addEventListener('click', (event) => event.preventDefault(), { once: true })
    const clickSpy = vi.spyOn(anchor, 'click')

    anchor.click()
    await flush()
    await flush()
    await flush()

    expect(clickSpy).toHaveBeenCalledOnce()
    expect(anchor.getAttribute('href')).toBe('javascript:csvOutput()')
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(String(fetchSpy.mock.calls[0][0])).toBe('https://example.com/form')
  })

  it('Navigation API の navigate で location を捕捉する', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(new ArrayBuffer(2), { status: 200, headers: { 'content-type': 'text/csv' } })
    )
    vi.stubGlobal('fetch', fetchSpy)

    const listeners: Array<(event: unknown) => void> = []
    const nav = {
      addEventListener: vi.fn((type: string, cb: (event: unknown) => void) => {
        if (type === 'navigate') listeners.push(cb)
      }),
      removeEventListener: vi.fn(),
    }
    ;(window as unknown as { navigation: unknown }).navigation = nav

    arm('nonce-nav')
    const event = {
      destination: { url: `${window.location.origin}/csv` },
      preventDefault: vi.fn(),
    }
    for (const listener of listeners) listener(event)

    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(fetchSpy).toHaveBeenCalled()
    expect((fetchSpy.mock.calls[0][0] as string)).toContain('/csv')

    disarm()
    delete (window as unknown as { navigation?: unknown }).navigation
  })

  it('armed 中の form.submit は元の submit を呼ばない', () => {
    const realOriginal = HTMLFormElement.prototype.submit
    const originalSpy = vi.fn()
    HTMLFormElement.prototype.submit = originalSpy
    try {
      arm('nonce-no-original-submit')
      const form = document.createElement('form')
      form.method = 'GET'
      form.action = 'https://example.com/csv'
      document.body.appendChild(form)
      form.submit()
      expect(originalSpy).not.toHaveBeenCalled()
    } finally {
      disarm()
      HTMLFormElement.prototype.submit = realOriginal
    }
  })

  it('disarm 後に prototype と Navigation listener を復元する', () => {
    const realSubmit = HTMLFormElement.prototype.submit
    const realRequestSubmit = HTMLFormElement.prototype.requestSubmit
    const nav = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }
    ;(window as unknown as { navigation: unknown }).navigation = nav

    arm('nonce-restore')
    expect(HTMLFormElement.prototype.submit).not.toBe(realSubmit)

    disarm()
    expect(HTMLFormElement.prototype.submit).toBe(realSubmit)
    expect(HTMLFormElement.prototype.requestSubmit).toBe(realRequestSubmit)
    expect(nav.removeEventListener).toHaveBeenCalledWith('navigate', expect.any(Function))

    delete (window as unknown as { navigation?: unknown }).navigation
  })

  it('arm で張った面が disarm ですべて戻る', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(new ArrayBuffer(2), { status: 200, headers: { 'content-type': 'text/csv' } })
    )
    vi.stubGlobal('fetch', fetchSpy)

    const realSubmit = HTMLFormElement.prototype.submit
    const realRequestSubmit = HTMLFormElement.prototype.requestSubmit
    const openSpy = vi.fn()
    const openDescBefore = Object.getOwnPropertyDescriptor(window, 'open')
    Object.defineProperty(window, 'open', { value: openSpy, writable: true, configurable: true })
    const assignOwnBefore = Object.prototype.hasOwnProperty.call(window.location, 'assign')
    const replaceOwnBefore = Object.prototype.hasOwnProperty.call(window.location, 'replace')
    const hrefOwnBefore = Object.prototype.hasOwnProperty.call(window.location, 'href')
    const nav = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }
    ;(window as unknown as { navigation: unknown }).navigation = nav
    const removeEventListenerSpy = vi.spyOn(document, 'removeEventListener')

    try {
      arm('nonce-restore-all')
      expect(HTMLFormElement.prototype.submit).not.toBe(realSubmit)
      expect(HTMLFormElement.prototype.requestSubmit).not.toBe(realRequestSubmit)
      expect(window.open).not.toBe(openSpy)
      expect(nav.addEventListener).toHaveBeenCalledWith('navigate', expect.any(Function))
      const addedNavigateListener = nav.addEventListener.mock.calls[0][1]

      disarm()

      expect(HTMLFormElement.prototype.submit).toBe(realSubmit)
      expect(HTMLFormElement.prototype.requestSubmit).toBe(realRequestSubmit)
      expect(window.open).toBe(openSpy)
      expect(nav.removeEventListener).toHaveBeenCalledWith('navigate', addedNavigateListener)
      expect(removeEventListenerSpy).toHaveBeenCalledWith('submit', expect.any(Function), true)
      expect(removeEventListenerSpy).toHaveBeenCalledWith('click', expect.any(Function), true)
      expect(Object.prototype.hasOwnProperty.call(window.location, 'assign')).toBe(assignOwnBefore)
      expect(Object.prototype.hasOwnProperty.call(window.location, 'replace')).toBe(replaceOwnBefore)
      expect(Object.prototype.hasOwnProperty.call(window.location, 'href')).toBe(hrefOwnBefore)
      expect(isArmed()).toBe(false)

      fetchSpy.mockClear()
      const form = document.createElement('form')
      form.method = 'POST'
      form.action = 'https://example.com/csv'
      document.body.appendChild(form)
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await flush()
      await flush()
      expect(fetchSpy).not.toHaveBeenCalled()

      fetchSpy.mockClear()
      openSpy.mockClear()
      window.open('https://example.com/csv')
      expect(openSpy).toHaveBeenCalledTimes(1)
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      disarm()
      if (openDescBefore) {
        Object.defineProperty(window, 'open', openDescBefore);
      } else {
        delete (window as unknown as { open?: unknown }).open;
      }
      delete (window as unknown as { navigation?: unknown }).navigation
    }
  })

  it('disarm 後に armed が false になる', () => {
    arm('nonce-disarm')
    expect(isArmed()).toBe(true)
    disarm()
    expect(isArmed()).toBe(false)
  })

  it('armedでないときは元のlocation動作になる', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const realLocation = window.location
    const originalAssign = vi.fn()
    const originalReplace = vi.fn()
    let currentHref = 'https://example.com/page'
    const fakeLocation = {
      origin: 'https://example.com',
      assign: originalAssign,
      replace: originalReplace,
      get href(): string {
        return currentHref
      },
      set href(value: string) {
        currentHref = value
      },
    }
    Object.defineProperty(window, 'location', {
      value: fakeLocation,
      writable: true,
      configurable: true,
    })

    try {
      arm('nonce-location-cold')
      disarm()
      fakeLocation.assign('https://example.com/csv')
      fakeLocation.replace('https://example.com/csv')
      fakeLocation.href = 'https://example.com/changed'
      await flush()
      await flush()

      expect(originalAssign).toHaveBeenCalledWith('https://example.com/csv')
      expect(originalReplace).toHaveBeenCalledWith('https://example.com/csv')
      expect(currentHref).toBe('https://example.com/changed')
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      disarm()
      Object.defineProperty(window, 'location', {
        value: realLocation,
        writable: true,
        configurable: true,
      })
    }
  })

  it('フォーム外のsubmitは横取りしない', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)

    arm('nonce-non-form-submit')
    document.body.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flush()
    await flush()

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(isArmed()).toBe(true)
    disarm()
  })

  it('壊れたactionでも失敗の結果を返す', async () => {
    const fetchSpy = vi.fn().mockRejectedValue(new TypeError('fetch failed'))
    vi.stubGlobal('fetch', fetchSpy)

    arm('nonce-bad-action')
    const messages: unknown[] = []
    const listener = (event: MessageEvent): void => { messages.push(event.data) }
    window.addEventListener('message', listener)

    try {
      const form = document.createElement('form')
      form.method = 'POST'
      form.setAttribute('action', 'http://exa mple.com/csv')
      document.body.appendChild(form)
      form.submit()
      await flush()
      await flush()

      const result = messages.find((m) => (m as { type?: string }).type === 'rakuten-csv-intercept:result') as
        | { ok?: boolean; error?: string }
        | undefined
      expect(result?.ok).toBe(false)
      expect(isArmed()).toBe(false)
    } finally {
      window.removeEventListener('message', listener)
      disarm()
    }
  })

  it('location.assign で横取りする', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(new ArrayBuffer(2), { status: 200, headers: { 'content-type': 'text/csv' } })
    )
    vi.stubGlobal('fetch', fetchSpy)
    const realLocation = window.location
    let currentHref = 'https://example.com/page'
    const fakeLocation = {
      origin: 'https://example.com',
      assign: vi.fn(),
      replace: vi.fn(),
      get href(): string {
        return currentHref
      },
      set href(value: string) {
        currentHref = value
      },
    }
    Object.defineProperty(window, 'location', {
      value: fakeLocation,
      writable: true,
      configurable: true,
    })

    try {
      arm('nonce-location-assign')
      fakeLocation.assign('https://example.com/csv')
      await flush()
      await flush()

      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(String(fetchSpy.mock.calls[0][0])).toBe('https://example.com/csv')
      expect(fetchSpy.mock.calls[0][1].method).toBe('GET')
      expect(isArmed()).toBe(false)
    } finally {
      disarm()
      Object.defineProperty(window, 'location', {
        value: realLocation,
        writable: true,
        configurable: true,
      })
    }
  })

  it('location.replace で横取りする', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(new ArrayBuffer(2), { status: 200, headers: { 'content-type': 'text/csv' } })
    )
    vi.stubGlobal('fetch', fetchSpy)
    const realLocation = window.location
    let currentHref = 'https://example.com/page'
    const fakeLocation = {
      origin: 'https://example.com',
      assign: vi.fn(),
      replace: vi.fn(),
      get href(): string {
        return currentHref
      },
      set href(value: string) {
        currentHref = value
      },
    }
    Object.defineProperty(window, 'location', {
      value: fakeLocation,
      writable: true,
      configurable: true,
    })

    try {
      arm('nonce-location-replace')
      fakeLocation.replace('https://example.com/csv')
      await flush()
      await flush()

      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(String(fetchSpy.mock.calls[0][0])).toBe('https://example.com/csv')
      expect(fetchSpy.mock.calls[0][1].method).toBe('GET')
      expect(isArmed()).toBe(false)
    } finally {
      disarm()
      Object.defineProperty(window, 'location', {
        value: realLocation,
        writable: true,
        configurable: true,
      })
    }
  })

  it('location.href への代入で横取りする', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(new ArrayBuffer(2), { status: 200, headers: { 'content-type': 'text/csv' } })
    )
    vi.stubGlobal('fetch', fetchSpy)
    const realLocation = window.location
    let currentHref = 'https://example.com/page'
    const fakeLocation = {
      origin: 'https://example.com',
      assign: vi.fn(),
      replace: vi.fn(),
      get href(): string {
        return currentHref
      },
      set href(value: string) {
        currentHref = value
      },
    }
    Object.defineProperty(window, 'location', {
      value: fakeLocation,
      writable: true,
      configurable: true,
    })

    try {
      arm('nonce-location-href')
      fakeLocation.href = 'https://example.com/csv'
      await flush()
      await flush()

      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(String(fetchSpy.mock.calls[0][0])).toBe('https://example.com/csv')
      expect(fetchSpy.mock.calls[0][1].method).toBe('GET')
      expect(isArmed()).toBe(false)
    } finally {
      disarm()
      Object.defineProperty(window, 'location', {
        value: realLocation,
        writable: true,
        configurable: true,
      })
    }
  })
})
