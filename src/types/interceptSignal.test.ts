// @vitest-environment node

import { describe, it, expect } from 'vitest'
import {
  CSV_INTERCEPT_ARM_TYPE,
  CSV_INTERCEPT_ARMED_TYPE,
  CSV_INTERCEPT_DISARM_TYPE,
  CSV_INTERCEPT_RESULT_TYPE,
} from './extension'

describe('CSV横取りの合図の文字列', () => {
  it('送る文字列は変わらない', () => {
    expect(CSV_INTERCEPT_ARM_TYPE).toBe('rakuten-csv-intercept:arm')
    expect(CSV_INTERCEPT_ARMED_TYPE).toBe('rakuten-csv-intercept:armed')
    expect(CSV_INTERCEPT_RESULT_TYPE).toBe('rakuten-csv-intercept:result')
    expect(CSV_INTERCEPT_DISARM_TYPE).toBe('rakuten-csv-intercept:disarm')
  })
})
