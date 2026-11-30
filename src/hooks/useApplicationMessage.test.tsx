import { renderHook, act } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useApplicationMessage } from './useApplicationMessage'

describe('useApplicationMessage', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('成功メッセージは既定の時間で自動で消える', () => {
    const { result } = renderHook(() => useApplicationMessage())
    act(() => {
      result.current.showSuccess('完了')
    })
    expect(result.current.message?.content).toBe('完了')
    act(() => {
      vi.advanceTimersByTime(5000)
    })
    expect(result.current.message).toBeNull()
  })

  it('エラーメッセージは時間が経っても残る', () => {
    const { result } = renderHook(() => useApplicationMessage())
    act(() => {
      result.current.showError('失敗')
    })
    act(() => {
      vi.advanceTimersByTime(30000)
    })
    expect(result.current.message?.content).toBe('失敗')
  })

  it('上書きすると前のタイマーが消える', () => {
    const { result } = renderHook(() => useApplicationMessage())
    act(() => {
      result.current.showSuccess('一つ目')
    })
    act(() => {
      vi.advanceTimersByTime(4000)
    })
    act(() => {
      result.current.showSuccess('二つ目')
    })
    act(() => {
      vi.advanceTimersByTime(4000)
    })
    expect(result.current.message?.content).toBe('二つ目')
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(result.current.message).toBeNull()
  })

  it('指定した秒数で自動で消える', () => {
    const { result } = renderHook(() => useApplicationMessage({ autoCloseDuration: 3000 }))
    act(() => {
      result.current.showSuccess('完了')
    })
    act(() => {
      vi.advanceTimersByTime(2999)
    })
    expect(result.current.message?.content).toBe('完了')
    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(result.current.message).toBeNull()
  })

  it('消去するとタイマーも止まる', () => {
    const { result } = renderHook(() => useApplicationMessage())
    act(() => {
      result.current.showSuccess('完了')
    })
    act(() => {
      result.current.clearMessage()
    })
    expect(result.current.message).toBeNull()
    act(() => {
      vi.advanceTimersByTime(5000)
    })
    expect(result.current.message).toBeNull()
  })
})
