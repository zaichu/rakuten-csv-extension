import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { DomUtils } from './domUtils'

describe('DomUtils', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    document.body.innerHTML = ''
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function makeInteractable(element: HTMLElement) {
    vi.spyOn(element, 'getBoundingClientRect').mockReturnValue({
      width: 100,
      height: 30,
      top: 0,
      left: 0,
      bottom: 30,
      right: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect)
  }

  describe('isElementInteractable', () => {
    it('要素がなければ偽を返す', () => {
      expect(DomUtils.isElementInteractable(null as unknown as Element)).toBe(false)
    })

    it('HTMLElementでない要素(SVGElement)はfalse', () => {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      document.body.appendChild(svg)
      expect(DomUtils.isElementInteractable(svg)).toBe(false)
    })

    it('disabled属性の要素はfalse', () => {
      const button = document.createElement('button')
      button.disabled = true
      document.body.appendChild(button)
      expect(DomUtils.isElementInteractable(button)).toBe(false)
    })

    it('親のfieldsetが無効な間は保存ボタンを操作できない', () => {
      const fieldset = document.createElement('fieldset')
      const button = document.createElement('button')
      fieldset.append(button)
      document.body.append(fieldset)
      makeInteractable(button)

      fieldset.disabled = true
      expect(DomUtils.isElementInteractable(button)).toBe(false)
      fieldset.disabled = false
      expect(DomUtils.isElementInteractable(button)).toBe(true)
    })

    it('display:noneの要素はfalse', () => {
      const div = document.createElement('div')
      div.style.display = 'none'
      document.body.appendChild(div)
      expect(DomUtils.isElementInteractable(div)).toBe(false)
    })

    it('visibility:hiddenの要素はfalse', () => {
      const div = document.createElement('div')
      div.style.visibility = 'hidden'
      document.body.appendChild(div)
      makeInteractable(div)
      expect(DomUtils.isElementInteractable(div)).toBe(false)
    })

    it('opacity:0の要素はfalse', () => {
      const div = document.createElement('div')
      div.style.opacity = '0'
      document.body.appendChild(div)
      makeInteractable(div)
      expect(DomUtils.isElementInteractable(div)).toBe(false)
    })

    it('サイズ0x0の要素はfalse', () => {
      const div = document.createElement('div')
      document.body.appendChild(div)
      vi.spyOn(div, 'getBoundingClientRect').mockReturnValue({
        width: 0,
        height: 0,
        top: 0,
        left: 0,
        bottom: 0,
        right: 0,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect)
      expect(DomUtils.isElementInteractable(div)).toBe(false)
    })

    it('サイズありの表示要素はtrue', () => {
      const div = document.createElement('div')
      document.body.appendChild(div)
      makeInteractable(div)
      expect(DomUtils.isElementInteractable(div)).toBe(true)
    })
  })

  describe('safeClick', () => {
    it('nullを渡すとfalseを返す', () => {
      expect(DomUtils.safeClick(null)).toBe(false)
      expect(console.warn).toHaveBeenCalled()
    })

    it('HTMLElementでない要素(SVG)はfalseを返す', () => {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      document.body.appendChild(svg)
      expect(DomUtils.safeClick(svg)).toBe(false)
    })

    it('HTMLElementでclick()が呼ばれtrueを返す', () => {
      const button = document.createElement('button')
      document.body.appendChild(button)
      makeInteractable(button)

      const clickSpy = vi.spyOn(button, 'click').mockImplementation(() => {})
      const result = DomUtils.safeClick(button)
      expect(result).toBe(true)
      expect(clickSpy).toHaveBeenCalledOnce()
    })

    it('操作不可能なHTMLElementでも警告なしでclick()を継続する', () => {
      const button = document.createElement('button')
      button.disabled = true
      document.body.appendChild(button)

      const clickSpy = vi.spyOn(button, 'click').mockImplementation(() => {})
      const result = DomUtils.safeClick(button)
      expect(result).toBe(true)
      expect(clickSpy).toHaveBeenCalledOnce()
      expect(console.warn).not.toHaveBeenCalled()
    })
  })

  describe('safeClick の代替経路', () => {
    it('発火が抑止された送信入力はフォーム送信に倒す', () => {
      const form = document.createElement('form')
      const input = document.createElement('input')
      input.type = 'submit'
      form.appendChild(input)
      document.body.appendChild(form)
      vi.spyOn(input, 'click').mockImplementation(() => {
        throw new Error('click failed')
      })
      vi.spyOn(input, 'dispatchEvent').mockReturnValue(false)
      const submitSpy = vi.spyOn(form, 'submit').mockImplementation(() => {})

      expect(DomUtils.safeClick(input)).toBe(true)
      expect(submitSpy).toHaveBeenCalledOnce()
    })

    it('発火が抑止されたチェックボックスは反転させる', () => {
      const input = document.createElement('input')
      input.type = 'checkbox'
      document.body.appendChild(input)
      vi.spyOn(input, 'click').mockImplementation(() => {
        throw new Error('click failed')
      })
      vi.spyOn(input, 'dispatchEvent').mockReturnValue(false)

      expect(DomUtils.safeClick(input)).toBe(true)
      expect(input.checked).toBe(true)
    })

    it('発火が抑止された画像入力は登録済み処理を呼ぶ', () => {
      const input = document.createElement('input')
      input.type = 'image'
      const handler = vi.fn()
      input.onclick = handler
      document.body.appendChild(input)
      vi.spyOn(input, 'click').mockImplementation(() => {
        throw new Error('click failed')
      })
      vi.spyOn(input, 'dispatchEvent').mockReturnValue(false)

      expect(DomUtils.safeClick(input)).toBe(true)
      expect(handler).toHaveBeenCalledOnce()
    })

    it('発火が抑止された送信ボタンはフォーム送信に倒す', () => {
      const form = document.createElement('form')
      const button = document.createElement('button')
      button.type = 'submit'
      form.appendChild(button)
      document.body.appendChild(form)
      vi.spyOn(button, 'click').mockImplementation(() => {
        throw new Error('click failed')
      })
      vi.spyOn(button, 'dispatchEvent').mockReturnValue(false)
      const submitSpy = vi.spyOn(form, 'submit').mockImplementation(() => {})

      expect(DomUtils.safeClick(button)).toBe(true)
      expect(submitSpy).toHaveBeenCalledOnce()
    })

    it('発火が抑止された通常ボタンは登録済み処理を呼ぶ', () => {
      const button = document.createElement('button')
      button.type = 'button'
      const handler = vi.fn()
      button.onclick = handler
      document.body.appendChild(button)
      vi.spyOn(button, 'click').mockImplementation(() => {
        throw new Error('click failed')
      })
      vi.spyOn(button, 'dispatchEvent').mockReturnValue(false)

      expect(DomUtils.safeClick(button)).toBe(true)
      expect(handler).toHaveBeenCalledOnce()
    })

    it('行き先のない送信入力は偽を返す', () => {
      const input = document.createElement('input')
      input.type = 'submit'
      document.body.appendChild(input)
      vi.spyOn(input, 'click').mockImplementation(() => {
        throw new Error('click failed')
      })
      vi.spyOn(input, 'dispatchEvent').mockReturnValue(false)

      expect(DomUtils.safeClick(input)).toBe(false)
    })

    it('登録処理のない画像入力は偽を返す', () => {
      const input = document.createElement('input')
      input.type = 'image'
      document.body.appendChild(input)
      vi.spyOn(input, 'click').mockImplementation(() => {
        throw new Error('click failed')
      })
      vi.spyOn(input, 'dispatchEvent').mockReturnValue(false)

      expect(DomUtils.safeClick(input)).toBe(false)
    })

    it('登録処理のない通常ボタンは偽を返す', () => {
      const button = document.createElement('button')
      button.type = 'button'
      document.body.appendChild(button)
      vi.spyOn(button, 'click').mockImplementation(() => {
        throw new Error('click failed')
      })
      vi.spyOn(button, 'dispatchEvent').mockReturnValue(false)

      expect(DomUtils.safeClick(button)).toBe(false)
    })

    it('登録処理が投げても偽を返す', () => {
      const button = document.createElement('button')
      button.type = 'button'
      button.onclick = () => {
        throw new Error('handler failed')
      }
      document.body.appendChild(button)
      vi.spyOn(button, 'click').mockImplementation(() => {
        throw new Error('click failed')
      })
      vi.spyOn(button, 'dispatchEvent').mockReturnValue(false)

      expect(DomUtils.safeClick(button)).toBe(false)
    })

    it('入力の登録処理が投げても偽を返す', () => {
      const input = document.createElement('input')
      input.type = 'image'
      input.onclick = () => {
        throw new Error('handler failed')
      }
      document.body.appendChild(input)
      vi.spyOn(input, 'click').mockImplementation(() => {
        throw new Error('click failed')
      })
      vi.spyOn(input, 'dispatchEvent').mockReturnValue(false)

      expect(DomUtils.safeClick(input)).toBe(false)
    })

    it('代替手段がなければ偽を返す', () => {
      const div = document.createElement('div')
      document.body.appendChild(div)
      vi.spyOn(div, 'click').mockImplementation(() => {
        throw new Error('click failed')
      })
      vi.spyOn(div, 'dispatchEvent').mockImplementation(() => {
        throw new Error('dispatch failed')
      })

      expect(DomUtils.safeClick(div)).toBe(false)
      expect(console.error).toHaveBeenCalled()
    })
  })


})
