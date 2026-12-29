import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import type { ChromeMessage, CsvDownloadStep, DownloadResponse } from '../types'
import { CSV_DOWNLOAD_CONFIGS } from '../config/csvDownloadConfigs'
import { RakutenUtils, DomUtils } from '../utils'
import { silenceConsole, resetTestDoubles } from '../tests/fixtures'
import { onExecute } from './rakutenContentScript'

/**
 * ステップ実行の挙動を固定する characterization test。
 * 単一ステップも1要素の downloadSteps 配列として送る。
 */
describe('rakutenContentScript ステップ実行', () => {
  type Listener = (message: ChromeMessage, sender: unknown, sendResponse: (r: DownloadResponse) => void) => boolean

  let listener: Listener

  function sendMessage(message: ChromeMessage): Promise<DownloadResponse> {
    return new Promise((resolve) => {
      listener(message, {}, resolve)
    })
  }

  function singleStep(step: CsvDownloadStep, selectors: Record<string, string>) {
    return sendMessage({
      action: 'execute-csv-download-steps',
      payload: { downloadSteps: [step], selectors },
    } as unknown as ChromeMessage)
  }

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

  // シングルトンのため初期化は1回だけ行い、リスナー参照を保持する
  beforeAll(() => {
    vi.spyOn(RakutenUtils, 'isRakutenSecurities').mockReturnValue(true)
    onExecute()
    const addListener = vi.mocked(chrome.runtime.onMessage.addListener)
    expect(addListener).toHaveBeenCalled()
    listener = addListener.mock.calls[addListener.mock.calls.length - 1][0] as unknown as Listener
  })

  beforeEach(() => {
    silenceConsole()
    document.body.innerHTML = ''
    vi.spyOn(RakutenUtils, 'isRakutenSecurities').mockReturnValue(true)
  })

  afterEach(() => {
    resetTestDoubles()
  })

  describe('次のステップの要素の問い合わせ', () => {
    it('キャンセル通知で要素待ちを止める', async () => {
      vi.useFakeTimers()
      const pending = sendMessage({
        action: 'execute-csv-download-steps',
        payload: {
          downloadSteps: ['navigate-to-page'],
          selectors: { menuLink: '#missing' },
          executionId: 'cancelled-run',
        },
      })

      await sendMessage({
        action: 'cancel-csv-download',
        payload: { executionId: 'cancelled-run' },
      })

      await expect(pending).resolves.toMatchObject({ success: false, error: '取得を中止しました' })
      expect(vi.getTimerCount()).toBe(0)
      vi.useRealTimers()
    })

    it.each([
      ['navigate-to-page', 'menuLink'],
      ['select-tab', 'tabSelector'],
      ['select-period', 'periodRadio'],
      ['display-data', 'displayButton'],
      ['download-csv', 'csvButton'],
    ])('%s の要素があってもクリックせず即座に返す', async (step, selectorKey) => {
      const button = document.createElement('button')
      button.id = 'next'
      document.body.appendChild(button)
      makeInteractable(button)
      const safeClick = vi.spyOn(DomUtils, 'safeClick')
      const res = await sendMessage({
        action: 'check-csv-download-step',
        payload: { step, selectors: { [selectorKey]: '#missing, #next' } },
      })
      expect(res.success).toBe(true)
      expect(safeClick).not.toHaveBeenCalled()
    })

    it('要素がなくログイン画面ならログイン切れを返す', async () => {
      document.body.innerHTML = '<input type="password">'
      const response = await sendMessage({
        action: 'check-csv-download-step',
        payload: { step: 'download-csv', selectors: { csvButton: '#missing' } },
      })
      expect(response).toMatchObject({ success: false, code: 'login-required' })
    })

    it('要素がなければ待たずに未検出を返す', async () => {
      const res = await sendMessage({
        action: 'check-csv-download-step',
        payload: { step: 'download-csv', selectors: { csvButton: '#missing' } },
      })
      expect(res.success).toBe(false)
    })

    it.each(['display-data', 'download-csv'])('%s は操作できる要素だけを検出する', async (step) => {
      document.body.innerHTML = '<button id="next" disabled></button>'
      const res = await sendMessage({
        action: 'check-csv-download-step',
        payload: { step, selectors: { displayButton: '#next', csvButton: '#next' } },
      })
      expect(res.success).toBe(false)
    })
  })

  describe('確認系と実行系のセレクター欄の一致', () => {
    const stepToSelectorKey = {
      'navigate-to-page': 'menuLink',
      'select-tab': 'tabSelector',
      'select-period': 'periodRadio',
      'display-data': 'displayButton',
      'download-csv': 'csvButton',
    } as const satisfies Record<CsvDownloadStep, string>

    function addTarget(step: string) {
      const el = document.createElement('input')
      el.type = step === 'select-period' ? 'radio' : 'button'
      el.id = 'target'
      document.body.appendChild(el)
      makeInteractable(el)
    }

    it.each(Object.entries(stepToSelectorKey))('%s は対応欄だけで確認も実行も成功する', async (step, key) => {
      addTarget(step)
      const check = await sendMessage({
        action: 'check-csv-download-step',
        payload: { step: step as CsvDownloadStep, selectors: { [key]: '#target' } },
      })
      expect(check.success).toBe(true)
      const exec = await singleStep(step as CsvDownloadStep, { [key]: '#target' })
      expect(exec.success).toBe(true)
    })

    it.each(Object.entries(stepToSelectorKey))('%s は対応欄が無いと確認も実行も失敗する', async (step, key) => {
      addTarget(step)
      const others = Object.fromEntries(
        Object.entries(stepToSelectorKey)
          .filter(([, k]) => k !== key)
          .map(([, k]) => [k, '#target'])
      )
      const check = await sendMessage({
        action: 'check-csv-download-step',
        payload: { step: step as CsvDownloadStep, selectors: others },
      })
      expect(check.success).toBe(false)
      const exec = await singleStep(step as CsvDownloadStep, others)
      expect(exec.success).toBe(false)
    })
  })

  describe('セレクター未指定時のエラーメッセージ', () => {
    it('navigate-to-page', async () => {
      const res = await singleStep('navigate-to-page', {})
      expect(res).toEqual({ success: false, error: 'ページ遷移のセレクターが指定されていません', code: 'unsupported', step: 'navigate-to-page' })
    })

    it('select-tab', async () => {
      const res = await singleStep('select-tab', {})
      expect(res).toEqual({ success: false, error: 'タブ選択のセレクターが指定されていません', code: 'unsupported', step: 'select-tab' })
    })

    it('select-period', async () => {
      const res = await singleStep('select-period', {})
      expect(res).toEqual({ success: false, error: '期間選択のセレクターが指定されていません', code: 'unsupported', step: 'select-period' })
    })

    it('display-data', async () => {
      const res = await singleStep('display-data', {})
      expect(res).toEqual({ success: false, error: 'データ表示のセレクターが指定されていません', code: 'unsupported', step: 'display-data' })
    })

    it('download-csv', async () => {
      const res = await singleStep('download-csv', {})
      expect(res).toEqual({ success: false, error: 'CSVダウンロードのセレクターが指定されていません', code: 'unsupported', step: 'download-csv' })
    })
  })

  describe('成功時のメッセージ', () => {
    it('navigate-to-page', async () => {
      const el = document.createElement('a')
      el.id = 'menu-link'
      document.body.appendChild(el)
      const res = await singleStep('navigate-to-page', { menuLink: '#menu-link' })
      expect(res).toMatchObject({ success: true, message: 'ステップ群の実行が完了しました' })
    })

    it('select-tab', async () => {
      const el = document.createElement('a')
      el.id = 'tab'
      document.body.appendChild(el)
      const res = await singleStep('select-tab', { tabSelector: '#tab' })
      expect(res).toMatchObject({ success: true, message: 'ステップ群の実行が完了しました' })
    })

    it('select-period', async () => {
      const el = document.createElement('input')
      el.type = 'radio'
      el.id = 'period'
      document.body.appendChild(el)
      const res = await singleStep('select-period', { periodRadio: '#period' })
      expect(res).toMatchObject({ success: true, message: 'ステップ群の実行が完了しました' })
      expect(el.checked).toBe(true)
    })

    it('配当金はラベルから全期間を選択できる', async () => {
      document.body.innerHTML = `
        <label for="termCdAll" onclick="window.dispTermClick && dispTermClick('0')"></label>
        <input type="radio" id="termCdAll">
      `
      const res = await singleStep('select-period', CSV_DOWNLOAD_CONFIGS.dividend.selectors)
      expect(res.success).toBe(true)
      expect(document.querySelector<HTMLInputElement>('#termCdAll')?.checked).toBe(true)
    })

    it('display-data', async () => {
      const el = document.createElement('button')
      el.id = 'display'
      document.body.appendChild(el)
      makeInteractable(el)
      const res = await singleStep('display-data', { displayButton: '#display' })
      expect(res).toMatchObject({ success: true, message: 'ステップ群の実行が完了しました' })
    })

    it('download-csv', async () => {
      const el = document.createElement('button')
      el.id = 'csv'
      document.body.appendChild(el)
      makeInteractable(el)
      const res = await singleStep('download-csv', { csvButton: '#csv' })
      expect(res).toMatchObject({
        success: true,
        message: 'ステップ群の実行が完了しました',
      })
    })
  })

  describe('クリック失敗時のメッセージ', () => {
    it('navigate-to-page はクリック失敗エラーを返す', async () => {
      const el = document.createElement('a')
      el.id = 'menu-link'
      document.body.appendChild(el)
      vi.spyOn(DomUtils, 'safeClick').mockReturnValue(false)
      const res = await singleStep('navigate-to-page', { menuLink: '#menu-link' })
      expect(res).toEqual({ success: false, error: 'ページ遷移のクリックに失敗しました', code: 'step-timeout', step: 'navigate-to-page' })
    })

    it.each(['消失', '無効化'])('検索後に保存ボタンが%sしたら失敗を返しクリックしない', async (change) => {
      vi.useFakeTimers()
      const button = document.createElement('button')
      document.body.appendChild(button)
      makeInteractable(button)
      const click = vi.spyOn(button, 'click')
      const pending = singleStep('download-csv', { csvButton: 'button' })
      if (change === '消失') button.remove()
      else button.disabled = true
      expect(await pending).toMatchObject({ success: false, step: 'download-csv' })
      await vi.runAllTimersAsync()
      expect(click).not.toHaveBeenCalled()
    })
  })

  describe('requireInteractable の使い分け', () => {
    it.each(['display-data', 'download-csv'] as const)('%s は先頭が非表示でも次のボタンを検出して押す', async (step) => {
      vi.useFakeTimers()
      document.body.innerHTML = '<button hidden></button><button></button>'
      const [hidden, visible] = document.querySelectorAll('button')
      makeInteractable(visible)
      const hiddenClick = vi.spyOn(hidden, 'click')
      const visibleClick = vi.spyOn(visible, 'click')
      const selectors = { displayButton: 'button', csvButton: 'button' }
      const check = await sendMessage({ action: 'check-csv-download-step', payload: { step, selectors } })
      expect(check.success).toBe(true)
      const result = await singleStep(step, selectors)
      await vi.runAllTimersAsync()
      expect(result.success).toBe(true)
      expect(hiddenClick).not.toHaveBeenCalled()
      expect(visibleClick).toHaveBeenCalledOnce()
    })

    it('navigate系は非表示要素でも即時成功する', async () => {
      const el = document.createElement('a')
      el.id = 'menu-link'
      el.style.display = 'none'
      document.body.appendChild(el)
      const res = await singleStep('navigate-to-page', { menuLink: '#menu-link' })
      expect(res).toMatchObject({ success: true, message: 'ステップ群の実行が完了しました' })
    })

    it('display-data は要素不在でタイムアウトエラーを返す', async () => {
      vi.useFakeTimers()
      try {
        let settled = false
        const pending = singleStep('display-data', { displayButton: '#missing-display' }).then((res) => {
          settled = true
          return res
        })
        await vi.advanceTimersByTimeAsync(5000)
        expect(settled).toBe(false)
        await vi.advanceTimersByTimeAsync(11000)
        const res = await pending
        expect(res).toMatchObject({
          success: false,
          step: 'display-data',
        })
        expect(res.error).toContain('#missing-display')
      } finally {
        vi.useRealTimers()
      }
    })

    it('5秒を過ぎてから現れた要素も送り直さずに押せる', async () => {
      vi.useFakeTimers()
      try {
        const safeClick = vi.spyOn(DomUtils, 'safeClick')
        const pending = singleStep('display-data', { displayButton: '#late-slow' })
        await vi.advanceTimersByTimeAsync(7000)

        const el = document.createElement('button')
        el.id = 'late-slow'
        document.body.appendChild(el)
        makeInteractable(el)
        await vi.advanceTimersByTimeAsync(500)

        const res = await pending
        expect(res).toMatchObject({ success: true, message: 'ステップ群の実行が完了しました' })
        expect(safeClick).toHaveBeenCalledTimes(1)
      } finally {
        vi.useRealTimers()
      }
    })

    it('display-data は後から出現した操作可能要素で成功する', async () => {
      const pending = singleStep('display-data', { displayButton: '#late-display' })
      const el = document.createElement('button')
      el.id = 'late-display'
      await new Promise((r) => setTimeout(r, 50))
      document.body.appendChild(el)
      makeInteractable(el)
      const res = await pending
      expect(res).toMatchObject({ success: true, message: 'ステップ群の実行が完了しました' })
    })

    it('後から現れた要素は上限を待たずにすぐ操作しクリックは1回だけ行う', async () => {
      const safeClick = vi.spyOn(DomUtils, 'safeClick')
      const startedAt = Date.now()
      const pending = singleStep('display-data', { displayButton: '#late-quick' })
      await new Promise((r) => setTimeout(r, 100))
      const el = document.createElement('button')
      el.id = 'late-quick'
      document.body.appendChild(el)
      makeInteractable(el)
      const res = await pending
      expect(res).toMatchObject({ success: true, message: 'ステップ群の実行が完了しました' })
      expect(Date.now() - startedAt).toBeLessThan(2000)
      expect(safeClick).toHaveBeenCalledTimes(1)
    })

    it('DOMの変化が無くても押せるようになった要素で成功する', async () => {
      vi.useFakeTimers()
      try {
        const el = document.createElement('button')
        el.id = 'late-csv'
        document.body.appendChild(el)

        let size = { width: 0, height: 0 }
        vi.spyOn(el, 'getBoundingClientRect').mockImplementation(
          () => ({
            width: size.width,
            height: size.height,
            top: 0,
            left: 0,
            bottom: size.height,
            right: size.width,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          }) as DOMRect
        )

        const pending = singleStep('display-data', { displayButton: '#late-csv' })
        await vi.advanceTimersByTimeAsync(500)

        // 属性は変えずに押せる状態にする（DOMの変化を待つ方式では気づけない）
        size = { width: 100, height: 30 }
        await vi.advanceTimersByTimeAsync(500)

        expect(await pending).toMatchObject({
          success: true,
          message: 'ステップ群の実行が完了しました',
        })
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe('ステップ群実行', () => {
    it('select-period のセレクター未指定は step 付きで返す', async () => {
      const res = await sendMessage({
        action: 'execute-csv-download-steps',
        payload: { downloadSteps: ['select-period'], selectors: {} },
      } as unknown as ChromeMessage)
      expect(res).toEqual({
        success: false,
        error: '期間選択のセレクターが指定されていません',
        code: 'unsupported',
        step: 'select-period',
      })
    })

    it.each(['dividend', 'domesticstock'] as const)('%s で当月のままなら表示も保存もせず期間選択で失敗する', async (kind) => {
      vi.useFakeTimers()
      const id = kind === 'dividend' ? 'termCdAll' : 'termCdALL'
      document.body.innerHTML = `
        <input type="radio" name="period" checked>
        <label for="${id}" onclick="window.dispTermClick && dispTermClick('0')"></label>
        <input type="radio" name="period" id="${id}" disabled>
        <button id="display"></button><button id="csv"></button>
      `
      const [display, csv] = document.querySelectorAll('button')
      makeInteractable(display)
      makeInteractable(csv)
      const displayClick = vi.spyOn(display, 'click')
      const csvClick = vi.spyOn(csv, 'click')
      const res = await sendMessage({
        action: 'execute-csv-download-steps',
        payload: {
          downloadSteps: ['select-period', 'display-data', 'download-csv'],
          selectors: { periodRadio: CSV_DOWNLOAD_CONFIGS[kind].selectors.periodRadio, displayButton: '#display', csvButton: '#csv' },
        },
      })
      await vi.runAllTimersAsync()
      expect(res).toMatchObject({ success: false, step: 'select-period' })
      expect(displayClick).not.toHaveBeenCalled()
      expect(csvClick).not.toHaveBeenCalled()
    })

    it('表示ボタンを待つ間に全期間が解除されたら検索しない', async () => {
      vi.useFakeTimers()
      const selectors = { periodRadio: '#period', displayButton: '#display' }
      document.body.innerHTML = '<input type="radio" id="period">'
      expect((await singleStep('select-period', selectors)).success).toBe(true)

      const pending = singleStep('display-data', selectors)
      await vi.advanceTimersByTimeAsync(20)
      document.body.innerHTML = '<input type="radio" id="period"><button id="display"></button>'
      const display = document.querySelector('button')!
      makeInteractable(display)
      const click = vi.spyOn(display, 'click')
      await vi.runAllTimersAsync()

      expect(await pending).toMatchObject({ success: false, step: 'display-data' })
      expect(click).not.toHaveBeenCalled()
    })

    it('同一ページ内の連続ステップが成功する', async () => {
      const period = document.createElement('input')
      period.type = 'radio'
      period.id = 'period'
      document.body.appendChild(period)
      const csv = document.createElement('button')
      csv.id = 'csv'
      document.body.appendChild(csv)
      makeInteractable(csv)
      const res = await sendMessage({
        action: 'execute-csv-download-steps',
        payload: {
          downloadSteps: ['select-period', 'download-csv'],
          selectors: { periodRadio: '#period', csvButton: '#csv' },
        },
      } as unknown as ChromeMessage)
      expect(res).toMatchObject({
        success: true,
        message: 'ステップ群の実行が完了しました',
      })
    })
  })

  describe('未対応ステップとサイト判定', () => {
    it('未対応ステップはエラーを返す', async () => {
      const res = await singleStep('unknown-step' as CsvDownloadStep, {})
      expect(res).toEqual({
        success: false,
        error: '未対応のダウンロードステップです: unknown-step',
        code: 'unsupported',
        step: 'unknown-step',
      })
    })

    it('楽天証券サイトでない場合はエラーを返す', async () => {
      vi.mocked(RakutenUtils.isRakutenSecurities).mockReturnValue(false)
      const res = await singleStep('navigate-to-page', { menuLink: '#menu-link' })
      expect(res).toEqual({
        success: false,
        error: '楽天証券のサイトではありません',
        code: 'not-rakuten-tab',
        step: 'navigate-to-page',
      })
    })
  })

  describe('応答とクリックの順序', () => {
    it('download-csv は成功を返してから1回だけクリックする', async () => {
      vi.useFakeTimers()
      const el = document.createElement('button')
      el.id = 'csv'
      document.body.appendChild(el)
      makeInteractable(el)
      const click = vi.spyOn(el, 'click')

      const response = await singleStep('download-csv', { csvButton: '#csv' })
      expect(response.success).toBe(true)
      expect(click).not.toHaveBeenCalled()
      await vi.runAllTimersAsync()
      expect(click).toHaveBeenCalledTimes(1)
    })

    it.each(['応答前', '応答後'])('%sに中止されたらCSVクリックを実行しない', async (timing) => {
      vi.useFakeTimers()
      const button = document.createElement('button')
      button.id = 'csv-cancel'
      document.body.appendChild(button)
      makeInteractable(button)
      const click = vi.spyOn(button, 'click')

      const pending = sendMessage({
        action: 'execute-csv-download-steps',
        payload: {
          downloadSteps: ['download-csv'],
          selectors: { csvButton: '#csv-cancel' },
          executionId: 'scheduled-click',
        },
      })
      if (timing === '応答後') {
        expect(await pending).toMatchObject({ success: true })
      }
      await sendMessage({
        action: 'cancel-csv-download',
        payload: { executionId: 'scheduled-click' },
      })
      if (timing === '応答前') {
        expect(await pending).toMatchObject({ success: false, code: 'cancelled' })
      }
      await vi.runAllTimersAsync()
      expect(click).not.toHaveBeenCalled()
    })
  })

  describe('ログイン状態の確認', () => {
    it('パスワード入力欄があれば未ログインと判定する', async () => {
      document.body.innerHTML = '<input type="password" />'
      const res = await sendMessage({ action: 'check-login-state' } as unknown as ChromeMessage)
      expect(res).toEqual({ success: true, loggedIn: false })
    })

    it('パスワード入力欄が無ければログイン済みと判定する', async () => {
      document.body.innerHTML = '<div>保有銘柄</div>'
      const res = await sendMessage({ action: 'check-login-state' } as unknown as ChromeMessage)
      expect(res).toEqual({ success: true, loggedIn: true })
    })
  })

  describe('ログイン画面のパスキーボタン', () => {
    function sendCheckLoginState() {
      return sendMessage({ action: 'check-login-state' } as unknown as ChromeMessage)
    }

    function addPasskeyButton() {
      const button = document.createElement('button')
      button.id = 'login-passkey'
      document.body.appendChild(button)
      return button
    }

    it('ボタンが無ければクリックしない', async () => {
      document.body.innerHTML = '<input type="password" />'
      const safeClick = vi.spyOn(DomUtils, 'safeClick')

      await sendCheckLoginState()
      await sendCheckLoginState()

      expect(safeClick).not.toHaveBeenCalled()
    })

    it('ログイン済みならボタンがあってもクリックしない', async () => {
      document.body.innerHTML = '<div>保有銘柄</div>'
      addPasskeyButton()
      const safeClick = vi.spyOn(DomUtils, 'safeClick')

      const res = await sendCheckLoginState()

      expect(res).toEqual({ success: true, loggedIn: true })
      expect(safeClick).not.toHaveBeenCalled()
    })

    it('ボタンがあれば1回だけクリックする', async () => {
      document.body.innerHTML = '<input type="password" />'
      const button = addPasskeyButton()
      const safeClick = vi.spyOn(DomUtils, 'safeClick')

      // 同じページで2回検出してから押す仕様のため2回送る。
      // 前のテストで検出済みフラグが立っていると最初の1回で押される
      await sendCheckLoginState()
      await sendCheckLoginState()
      expect(safeClick).toHaveBeenCalledTimes(1)
      expect(safeClick).toHaveBeenCalledWith(button)

      // ダイアログをキャンセルしてボタンが残っていても再クリックしない
      await sendCheckLoginState()
      await sendCheckLoginState()
      expect(safeClick).toHaveBeenCalledTimes(1)
    })
  })

  describe('CSV 横取りの arm 待ち', () => {
    it('確認が返らなければ上限で横取りなしにする', async () => {
      vi.useFakeTimers()
      try {
        const csv = document.createElement('button')
        csv.id = 'csv-timeout'
        document.body.appendChild(csv)
        vi.spyOn(csv, 'getBoundingClientRect').mockReturnValue({
          width: 10, height: 10, top: 0, left: 0, bottom: 10, right: 10, x: 0, y: 0, toJSON: () => ({})
        } as DOMRect)

        const pending = sendMessage({
          action: 'execute-csv-download-steps',
          payload: {
            downloadSteps: ['download-csv'],
            selectors: { csvButton: '#csv-timeout' },
            interceptNonce: 'n-timeout',
            executionId: 'arm-timeout-1',
          },
        } as unknown as ChromeMessage)
        const result = await vi.advanceTimersByTimeAsync(5000).then(() => pending)
        expect(result).toMatchObject({ success: false })
        expect((result as DownloadResponse).error).toContain('横取りなし')
      } finally {
        vi.useRealTimers()
      }
    })

    it('明示解除で横取りをやめる', async () => {
      const disarmed: string[] = []
      const listener = (event: MessageEvent): void => {
        if (event.data?.type === 'rakuten-csv-intercept:disarm') {
          disarmed.push(event.data?.nonce ?? '')
        }
        if (event.data?.type === 'rakuten-csv-intercept:arm') {
          window.postMessage({ type: 'rakuten-csv-intercept:armed', nonce: event.data?.nonce }, '*')
        }
      }
      window.addEventListener('message', listener)

      const csv = document.createElement('button')
      csv.id = 'csv-disarm'
      document.body.appendChild(csv)
      vi.spyOn(csv, 'getBoundingClientRect').mockReturnValue({
        width: 10, height: 10, top: 0, left: 0, bottom: 10, right: 10, x: 0, y: 0, toJSON: () => ({})
      } as DOMRect)

      const arm = await sendMessage({
        action: 'execute-csv-download-steps',
        payload: {
          downloadSteps: ['download-csv'],
          selectors: { csvButton: '#csv-disarm' },
          interceptNonce: 'n-disarm',
          executionId: 'disarm-1',
        },
      } as unknown as ChromeMessage)
      expect(arm.success).toBe(true)

      await sendMessage({
        action: 'disarm-csv-intercept',
        payload: { nonce: 'n-disarm' },
      } as unknown as ChromeMessage)

      await vi.waitFor(() => {
        expect(disarmed).toContain('n-disarm')
      })
      window.removeEventListener('message', listener)
    })

    it('確認待ちの中止で横取りをやめて中止にする', async () => {
      vi.useFakeTimers()
      try {
        const csv = document.createElement('button')
        csv.id = 'csv-abort'
        document.body.appendChild(csv)
        vi.spyOn(csv, 'getBoundingClientRect').mockReturnValue({
          width: 10, height: 10, top: 0, left: 0, bottom: 10, right: 10, x: 0, y: 0, toJSON: () => ({})
        } as DOMRect)

        const pending = sendMessage({
          action: 'execute-csv-download-steps',
          payload: {
            downloadSteps: ['download-csv'],
            selectors: { csvButton: '#csv-abort' },
            interceptNonce: 'n-abort',
            executionId: 'arm-cancel-1',
          },
        } as unknown as ChromeMessage)
        await vi.advanceTimersByTimeAsync(0)
        await sendMessage({
          action: 'cancel-csv-download',
          payload: { executionId: 'arm-cancel-1' },
        } as unknown as ChromeMessage)
        const result = await pending
        expect(result).toMatchObject({ success: false, code: 'cancelled' })
      } finally {
        vi.useRealTimers()
      }
    })

    it('download-csv の直前だけ arm し navigate では arm しない', async () => {
      const armed: string[] = []
      const armListener = (event: MessageEvent): void => {
        if (event.data?.type === 'rakuten-csv-intercept:arm') {
          armed.push('arm')
          window.postMessage({ type: 'rakuten-csv-intercept:armed', nonce: event.data?.nonce }, '*')
        }
      }
      window.addEventListener('message', armListener)

      const menu = document.createElement('a')
      menu.id = 'menu'
      document.body.appendChild(menu)
      const csv = document.createElement('button')
      csv.id = 'csv'
      document.body.appendChild(csv)
      // make interactable
      vi.spyOn(csv, 'getBoundingClientRect').mockReturnValue({
        width: 10, height: 10, top: 0, left: 0, bottom: 10, right: 10, x: 0, y: 0, toJSON: () => ({})
      } as DOMRect)

      await sendMessage({
        action: 'execute-csv-download-steps',
        payload: {
          downloadSteps: ['navigate-to-page', 'download-csv'],
          selectors: { menuLink: '#menu', csvButton: '#csv' },
          interceptNonce: 'nonce-timing',
        },
      } as unknown as ChromeMessage)

      await new Promise((resolve) => setTimeout(resolve, 0))
      window.removeEventListener('message', armListener)
      expect(armed).toHaveLength(1)
    })
  })

  describe('ログの衛生', () => {
    it('クリック時のログは要素参照ではなくセレクター名だけを出す', async () => {
      const el = document.createElement('a')
      el.id = 'menu-link'
      document.body.appendChild(el)

      await singleStep('navigate-to-page', { menuLink: '#menu-link' })

      const calls = vi.mocked(console.log).mock.calls
      expect(calls.length).toBeGreaterThan(0)
      for (const args of calls) {
        for (const arg of args) {
          expect(arg instanceof Element).toBe(false)
        }
      }
      expect(calls.some((args) => args.some((arg) => typeof arg === 'string' && arg.includes('#menu-link')))).toBe(true)
    })
  })
  describe('CSV横取りのデコード', () => {
    it('Shift_JIS の本文をデコードして転送する', async () => {
      const sendMessageMock = vi.fn((_message: unknown, callback?: (response: unknown) => void) => {
        callback?.({ success: true })
        return Promise.resolve({ success: true })
      })
      chrome.runtime.sendMessage = sendMessageMock as never

      const ackListener = (event: MessageEvent): void => {
        if (event.data?.type === 'rakuten-csv-intercept:arm' && event.data?.nonce === 'n-decode') {
          window.postMessage({ type: 'rakuten-csv-intercept:armed', nonce: 'n-decode' }, '*')
        }
      }
      window.addEventListener('message', ackListener)

      const csv = document.createElement('button')
      csv.id = 'csv-decode'
      document.body.appendChild(csv)
      vi.spyOn(csv, 'getBoundingClientRect').mockReturnValue({
        width: 10, height: 10, top: 0, left: 0, bottom: 10, right: 10, x: 0, y: 0, toJSON: () => ({})
      } as DOMRect)

      const res = await sendMessage({
        action: 'execute-csv-download-steps',
        payload: {
          downloadSteps: ['download-csv'],
          selectors: { csvButton: '#csv-decode' },
          interceptNonce: 'n-decode',
          executionId: 'decode-1',
        },
      } as unknown as ChromeMessage)
      expect(res.success).toBe(true)

      window.removeEventListener('message', ackListener)

      const bytes = new Uint8Array([0x82, 0xa0])
      window.postMessage(
        {
          type: 'rakuten-csv-intercept:result',
          nonce: 'n-decode',
          ok: true,
          buffer: bytes.buffer,
          contentType: 'text/csv',
          status: 200,
        },
        '*'
      )

      await new Promise((resolve) => setTimeout(resolve, 50))

      const call = sendMessageMock.mock.calls.find(
        (entry) => (entry[0] as { action?: string })?.action === 'csv-intercept-result'
      )
      expect(call).toBeTruthy()
      expect((call?.[0] as { payload?: { content?: string } })?.payload?.content).toBe('あ')
    })
  })

})
