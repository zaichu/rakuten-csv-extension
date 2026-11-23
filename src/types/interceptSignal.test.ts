import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  CSV_INTERCEPT_ARM_TYPE,
  CSV_INTERCEPT_ARMED_TYPE,
  CSV_INTERCEPT_DISARM_TYPE,
  CSV_INTERCEPT_RESULT_TYPE,
} from './extension'
import { arm, disarm, isArmed } from '../content/rakutenInterceptCsv'

describe('CSV横取りの合図の文字列', () => {
  beforeEach(() => {
    disarm()
  })

  afterEach(() => {
    disarm()
  })

  it('送る文字列は変わらない', () => {
    expect(CSV_INTERCEPT_ARM_TYPE).toBe('rakuten-csv-intercept:arm')
    expect(CSV_INTERCEPT_ARMED_TYPE).toBe('rakuten-csv-intercept:armed')
    expect(CSV_INTERCEPT_RESULT_TYPE).toBe('rakuten-csv-intercept:result')
    expect(CSV_INTERCEPT_DISARM_TYPE).toBe('rakuten-csv-intercept:disarm')
  })

  it('共有の定数の合図で横取りが武装・解除する', async () => {
    window.postMessage({ type: CSV_INTERCEPT_ARM_TYPE, nonce: 'shared-nonce' }, '*')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(isArmed()).toBe(true)

    window.postMessage({ type: CSV_INTERCEPT_DISARM_TYPE, nonce: 'shared-nonce' }, '*')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(isArmed()).toBe(false)
  })

  it('直接の arm 呼び出しも同じ合図として武装する', () => {
    arm('direct-nonce')
    expect(isArmed()).toBe(true)
  })
})
