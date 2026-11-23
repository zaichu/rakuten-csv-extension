import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { CSV_INTERCEPT_ARM_TYPE, CSV_INTERCEPT_DISARM_TYPE } from '../types/extension'
import { arm, disarm, isArmed } from './rakutenInterceptCsv'

describe('共有の定数の合図での武装・解除', () => {
  beforeEach(() => {
    disarm()
  })

  afterEach(() => {
    disarm()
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
