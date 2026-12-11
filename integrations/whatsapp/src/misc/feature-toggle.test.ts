import { describe, test, expect, beforeEach, vi } from 'vitest'
import {
  isConversationForwardingEnabled,
  isInboundForwardingEnabled,
  CONVERSATION_FORWARDING_GATE,
  INBOUND_FORWARDING_GATE,
} from './feature-toggle'

const isGateEnabled = vi.fn()

vi.mock('./statsig', () => ({
  isGateEnabled: (...args: unknown[]) => isGateEnabled(...args),
}))

const PHONE = '5511999999999'

function buildLogger() {
  const error = vi.fn()
  const logger = { forBot: () => ({ error }) }
  return { logger }
}

describe('isInboundForwardingEnabled', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  test('delegates to isGateEnabled with the inbound forwarding gate and the phone as userID', async () => {
    isGateEnabled.mockResolvedValue(true)
    const { logger } = buildLogger()

    await isInboundForwardingEnabled(PHONE, logger as never)

    expect(isGateEnabled).toHaveBeenCalledWith(INBOUND_FORWARDING_GATE, PHONE, logger)
  })

  test('returns the result of isGateEnabled', async () => {
    isGateEnabled.mockResolvedValue(true)
    const { logger } = buildLogger()

    const result = await isInboundForwardingEnabled(PHONE, logger as never)

    expect(result).toBe(true)
  })
})

describe('isConversationForwardingEnabled', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  test('delegates to isGateEnabled with the darwin-conversation gate and the identifier as userID', async () => {
    isGateEnabled.mockResolvedValue(false)
    const { logger } = buildLogger()

    await isConversationForwardingEnabled(PHONE, logger as never)

    expect(isGateEnabled).toHaveBeenCalledWith(CONVERSATION_FORWARDING_GATE, PHONE, logger)
  })

  test('returns the result of isGateEnabled', async () => {
    isGateEnabled.mockResolvedValue(true)
    const { logger } = buildLogger()

    const result = await isConversationForwardingEnabled(PHONE, logger as never)

    expect(result).toBe(true)
  })

  test('uses a gate of its own, apart from the Darwin forwarding gate', () => {
    expect(CONVERSATION_FORWARDING_GATE).not.toBe(INBOUND_FORWARDING_GATE)
  })
})
