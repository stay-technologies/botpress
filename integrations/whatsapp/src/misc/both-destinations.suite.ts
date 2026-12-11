import axios from 'axios'
import { generateKeyPairSync } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, test, vi, type Mock } from 'vitest'

const CONVERSATION_PRIVATE_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString()

export const CONVERSATION_CREDENTIAL = JSON.stringify({
  project_id: 'darwin-conversation-test',
  client_email: 'conv-botpress-publisher@darwin-conversation-test.iam.gserviceaccount.com',
  private_key: CONVERSATION_PRIVATE_KEY,
  private_key_id: 'key-id-1',
})

export type BothDestinationsCase = {
  name: string
  /** false for the delegated conversation, which skips the Statsig gate and tries Darwin twice. */
  gated: boolean
  run: (logger: never, overrides?: { url?: string | undefined }) => Promise<void>
}

type BothDestinationsMocks = {
  axiosPost: ReturnType<typeof vi.mocked<typeof axios.post>>
  isInboundForwardingEnabled: Mock
  isConversationForwardingEnabled: Mock
}

function buildLogger() {
  const error = vi.fn()
  return { logger: { forBot: () => ({ error }) } as never, error }
}

function isPubSub(url: unknown): boolean {
  return typeof url === 'string' && url.includes('pubsub.googleapis.com')
}

/**
 * Shared scenarios for every forwarding point (FOU-1333): the event is published to
 * darwin-conversation first and then delivered to Darwin exactly as before. The real
 * publisher runs against the mocked axios, told apart from the Darwin POST by its URL.
 */
export function describeBothDestinations(cases: BothDestinationsCase[], mocks: BothDestinationsMocks): void {
  const { axiosPost, isInboundForwardingEnabled, isConversationForwardingEnabled } = mocks

  const callsTo = (destination: 'pubsub' | 'darwin') =>
    axiosPost.mock.calls.filter(([url]) => isPubSub(url) === (destination === 'pubsub')).length

  const firstCallOrder = (destination: 'pubsub' | 'darwin') =>
    axiosPost.mock.invocationCallOrder.find(
      (_order, index) => isPubSub(axiosPost.mock.calls[index]![0]) === (destination === 'pubsub')
    )

  const routeByDestination = (pubsub: () => Promise<unknown>, darwin: () => Promise<unknown>) =>
    axiosPost.mockImplementation((url) => (isPubSub(url) ? pubsub() : darwin()) as never)

  const hangPubSubUntilAborted = () =>
    axiosPost.mockImplementation(
      (url, _body, config) =>
        (isPubSub(url)
          ? new Promise((_resolve, reject) => {
              config?.signal?.addEventListener?.('abort', () => reject(new Error('canceled')))
            })
          : Promise.resolve({ status: 200 })) as never
    )

  describe.each(cases)('$name to darwin-conversation and Darwin', ({ gated, run }) => {
    beforeEach(() => {
      vi.clearAllMocks()
      axiosPost.mockReset()
      axiosPost.mockResolvedValue({ status: 200 } as never)
      isInboundForwardingEnabled.mockResolvedValue(true)
      isConversationForwardingEnabled.mockResolvedValue(true)
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    test('publishes once and delivers to Darwin once', async () => {
      await run(buildLogger().logger)

      expect({ pubsub: callsTo('pubsub'), darwin: callsTo('darwin') }).toEqual({ pubsub: 1, darwin: 1 })
    })

    test('publishes before delivering to Darwin', async () => {
      await run(buildLogger().logger)

      expect(firstCallOrder('pubsub')!).toBeLessThan(firstCallOrder('darwin')!)
    })

    test('without the Darwin secrets publishes nothing and delivers nothing', async () => {
      await run(buildLogger().logger, { url: undefined })

      expect(axiosPost).not.toHaveBeenCalled()
    })

    test('publishes even when the Darwin delivery fails', async () => {
      routeByDestination(
        () => Promise.resolve({ status: 200 }),
        () => Promise.reject(new Error('darwin down'))
      )

      await expect(run(buildLogger().logger)).resolves.toBeUndefined()

      expect(callsTo('pubsub')).toBe(1)
    })

    test('delivers to Darwin once when every publish attempt fails, without throwing', async () => {
      vi.useFakeTimers()
      routeByDestination(
        () => Promise.reject(new Error('pubsub down')),
        () => Promise.resolve({ status: 200 })
      )

      const forwarding = run(buildLogger().logger)
      await vi.advanceTimersByTimeAsync(3000)

      await expect(forwarding).resolves.toBeUndefined()
      expect(callsTo('darwin')).toBe(1)
    })

    test('starts the Darwin delivery after a hanging publication ends, at most 3 s after it started', async () => {
      vi.useFakeTimers()
      hangPubSubUntilAborted()

      const forwarding = run(buildLogger().logger)
      await vi.advanceTimersByTimeAsync(2999)
      const darwinCallsBeforeDeadline = callsTo('darwin')
      await vi.advanceTimersByTimeAsync(1)
      await forwarding

      expect({ darwinCallsBeforeDeadline, darwinCalls: callsTo('darwin') }).toEqual({
        darwinCallsBeforeDeadline: 0,
        darwinCalls: 1,
      })
    })

    test('with the darwin-conversation gate off still delivers to Darwin once and publishes nothing', async () => {
      isConversationForwardingEnabled.mockResolvedValue(false)

      await run(buildLogger().logger)

      expect({ pubsub: callsTo('pubsub'), darwin: callsTo('darwin') }).toEqual({ pubsub: 0, darwin: 1 })
    })

    test('consults the darwin-conversation gate once', async () => {
      await run(buildLogger().logger)

      expect(isConversationForwardingEnabled).toHaveBeenCalledTimes(1)
    })

    test('without the Darwin secrets does not consult the darwin-conversation gate', async () => {
      await run(buildLogger().logger, { url: undefined })

      expect(isConversationForwardingEnabled).not.toHaveBeenCalled()
    })

    if (gated) {
      test('with the Darwin gate off does not consult the darwin-conversation gate', async () => {
        isInboundForwardingEnabled.mockResolvedValue(false)

        await run(buildLogger().logger)

        expect(isConversationForwardingEnabled).not.toHaveBeenCalled()
      })

      test('with the gate off reaches neither destination', async () => {
        isInboundForwardingEnabled.mockResolvedValue(false)

        await run(buildLogger().logger)

        expect(axiosPost).not.toHaveBeenCalled()
      })

      test('consults the gate once for both destinations', async () => {
        await run(buildLogger().logger)

        expect(isInboundForwardingEnabled).toHaveBeenCalledTimes(1)
      })
    } else {
      test('does not consult the gate', async () => {
        await run(buildLogger().logger)

        expect(isInboundForwardingEnabled).not.toHaveBeenCalled()
      })

      test('keeps the 2 Darwin attempts and publishes once', async () => {
        routeByDestination(
          () => Promise.resolve({ status: 200 }),
          () => Promise.reject(new Error('darwin down'))
        )

        await run(buildLogger().logger)

        expect({ pubsub: callsTo('pubsub'), darwin: callsTo('darwin') }).toEqual({ pubsub: 1, darwin: 2 })
      })
    }
  })
}
