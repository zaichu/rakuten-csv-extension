import { describe, it, expect, vi, afterEach } from 'vitest'
import { RakutenUtils } from './rakutenUtils'

describe('RakutenUtils.openRakutenPage', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('楽天証券のトップページを新しいタブで開く', () => {
    const createMock = vi.mocked(chrome.tabs.create)
    createMock.mockReset()
    RakutenUtils.openRakutenPage()
    expect(createMock).toHaveBeenCalledWith({ url: 'https://www.rakuten-sec.co.jp' })
  })

  it('タブ作成に失敗したらブラウザで直接開く', () => {
    const createMock = vi.mocked(chrome.tabs.create)
    createMock.mockReset()
    createMock.mockImplementationOnce(() => {
      throw new Error('tabs.create denied')
    })
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
    vi.spyOn(console, 'error').mockImplementation(() => {})

    RakutenUtils.openRakutenPage()

    expect(openSpy).toHaveBeenCalledWith('https://www.rakuten-sec.co.jp', '_blank')
  })
})

describe('RakutenUtils.isRakutenSecurities', () => {
  it('楽天証券のURLなら真を返す', () => {
    expect(RakutenUtils.isRakutenSecurities('https://member.rakuten-sec.co.jp/app/')).toBe(true)
  })

  it('HTTPSの親ドメインと複数階層のサブドメインを受け付ける', () => {
    expect(RakutenUtils.isRakutenSecurities('https://rakuten-sec.co.jp/')).toBe(true)
    expect(RakutenUtils.isRakutenSecurities('https://login.member.rakuten-sec.co.jp/')).toBe(true)
  })

  it.each([
    'https://example.com/',
    'https://example.com/?q=https://rakuten-sec.co.jp',
    'https://rakuten-sec.co.jp.example.com/',
    'https://notrakuten-sec.co.jp/',
    'https://rakuten-sec.co.jp@example.com/',
    'http://www.rakuten-sec.co.jp/',
    'rakuten-sec.co.jp',
  ])('対象外のURLを拒否する (%s)', (url) => {
    expect(RakutenUtils.isRakutenSecurities(url)).toBe(false)
  })

  it('判定できない値でも偽を返して例外を投げない', () => {
    expect(RakutenUtils.isRakutenSecurities(undefined as unknown as string)).toBe(false)
  })
})
