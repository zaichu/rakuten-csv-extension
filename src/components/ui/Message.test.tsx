import { render, screen, fireEvent } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import { Message } from './Message'
import type { MessageType } from '../../types'

describe('Message', () => {
  it.each(['success', 'error', 'warning', 'info'] as const)(
    'type %s でも内容が alert として表示される',
    (type: MessageType) => {
      render(<Message type={type} content="本文テキスト" />)
      const alert = screen.getByRole('alert')
      expect(alert).toHaveTextContent('本文テキスト')
    }
  )

  it('onClose があるときだけ閉じるボタンが出て押すと呼ばれる', () => {
    const onClose = vi.fn()
    const { rerender } = render(<Message type="error" content="失敗しました" onClose={onClose} />)

    fireEvent.click(screen.getByRole('button'))
    expect(onClose).toHaveBeenCalledTimes(1)

    rerender(<Message type="error" content="失敗しました" />)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('閉じるボタンは日本語のアクセシブル名で取得できる', () => {
    render(<Message type="error" content="失敗しました" onClose={() => {}} />)
    expect(screen.getByRole('button', { name: '閉じる' })).toBeInTheDocument()
  })
})
