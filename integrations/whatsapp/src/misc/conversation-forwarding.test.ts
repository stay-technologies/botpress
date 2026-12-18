import axios from 'axios'
import { generateKeyPairSync, verify } from 'node:crypto'
import https from 'node:https'
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import { openConversationConnection, publishToConversation } from './conversation-forwarding'
import { DarwinEnvelope } from './darwin-inbound-forwarding'

vi.mock('axios', () => ({
  default: {
    post: vi.fn(),
  },
}))

const mockedAxiosPost = vi.mocked(axios.post)

const PROJECT_ID = 'darwin-conversation-test'
const CLIENT_EMAIL = 'conv-botpress-publisher@darwin-conversation-test.iam.gserviceaccount.com'
const PRIVATE_KEY_ID = 'key-id-1'
const MESSAGES_URL = `https://us-central1-pubsub.googleapis.com/v1/projects/${PROJECT_ID}/topics/conversation-whatsapp-inbound-event:publish`
const STATUS_URL = `https://us-central1-pubsub.googleapis.com/v1/projects/${PROJECT_ID}/topics/conversation-whatsapp-delivery-status:publish`

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const PRIVATE_KEY_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

function buildCredential(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'service_account',
    project_id: PROJECT_ID,
    private_key_id: PRIVATE_KEY_ID,
    private_key: PRIVATE_KEY_PEM,
    client_email: CLIENT_EMAIL,
    ...overrides,
  })
}

function buildLogger() {
  const error = vi.fn()
  const logger = { forBot: () => ({ error }) }
  return { logger: logger as never, error }
}

const BOT = { phoneNumberId: 'phone-number-id-1', displayPhoneNumber: '15550001111' }

function messageEvent(wamid: string, sender: { phone: string | null; bsuid: string | null }) {
  return {
    wamid,
    occurredAt: '2021-01-01T00:00:00.000Z',
    type: 'text',
    direction: 'INBOUND' as const,
    content: { body: 'hello' },
    text: 'hello',
    sender: { ...sender, name: 'John Doe' },
    replyToWamid: null,
  }
}

function statusEvent(wamid: string) {
  return {
    kind: 'status' as const,
    wamid,
    occurredAt: '2021-01-01T00:00:00.000Z',
    status: 'delivered' as const,
  }
}

function envelopeOf(events: DarwinEnvelope['events']): DarwinEnvelope {
  return { source: 'whatsapp', bot: BOT, events }
}

type PublishedMessage = { data: string; attributes: Record<string, string>; orderingKey?: string }

function publishedCall(index: number) {
  const [url, body, config] = mockedAxiosPost.mock.calls[index] as [
    string,
    { messages: PublishedMessage[] },
    { headers: Record<string, string> },
  ]
  return { url, messages: body.messages, headers: config.headers }
}

function decodeData(message: PublishedMessage): unknown {
  return JSON.parse(Buffer.from(message.data, 'base64').toString('utf-8'))
}

function hangUntilAborted() {
  mockedAxiosPost.mockImplementation(
    (_url, _body, config) =>
      new Promise((_resolve, reject) => {
        config?.signal?.addEventListener?.('abort', () => reject(new Error('canceled')))
      })
  )
}

describe('publishToConversation', () => {
  beforeEach(() => {
    mockedAxiosPost.mockReset()
    mockedAxiosPost.mockResolvedValue({ data: { messageIds: ['1'] } })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  describe('given an envelope with two messages', () => {
    const envelope = envelopeOf([
      messageEvent('wamid.TEST3', { phone: '5511999999999', bsuid: null }),
      messageEvent('wamid.TEST11', { phone: '5511999999999', bsuid: 'BR.TEST11' }),
    ])

    test('publishes once to the messages topic on the regional endpoint', async () => {
      const { logger } = buildLogger()
      await publishToConversation({ credential: buildCredential(), envelope, logger })

      expect(mockedAxiosPost).toHaveBeenCalledTimes(1)
      expect(publishedCall(0).url).toBe(MESSAGES_URL)
    })

    test('sends one message per event with the { event, bot } body', async () => {
      const { logger } = buildLogger()
      await publishToConversation({ credential: buildCredential(), envelope, logger })

      expect(publishedCall(0).messages.map(decodeData)).toEqual([
        { event: envelope.events[0], bot: BOT },
        { event: envelope.events[1], bot: BOT },
      ])
    })

    test('sets the PROD tenant, kind, wamid and receivedAt attributes', async () => {
      const { logger } = buildLogger()
      await publishToConversation({ credential: buildCredential(), envelope, logger })

      const attributes = publishedCall(0).messages[0]!.attributes
      expect(attributes).toEqual({
        executionTenantId: 'PROD',
        kind: 'message',
        wamid: 'wamid.TEST3',
        receivedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      })
    })

    test('publishes over a keep-alive connection that stays open 60 s idle', async () => {
      const { logger } = buildLogger()
      await publishToConversation({ credential: buildCredential(), envelope, logger })

      const { httpsAgent } = mockedAxiosPost.mock.calls[0]![2] as { httpsAgent: https.Agent }
      expect(httpsAgent.options).toMatchObject({ keepAlive: true, timeout: 60_000 })
    })

    test('follows no redirect, so a failure carries the request of the connection it used', async () => {
      const { logger } = buildLogger()
      await publishToConversation({ credential: buildCredential(), envelope, logger })

      expect(mockedAxiosPost.mock.calls[0]![2]).toMatchObject({ maxRedirects: 0 })
    })

    test('sends no ordering key, with or without a BSUID', async () => {
      const { logger } = buildLogger()
      await publishToConversation({ credential: buildCredential(), envelope, logger })

      expect(publishedCall(0).messages.map((message) => message.orderingKey)).toEqual([undefined, undefined])
    })
  })

  describe('given an envelope with a status', () => {
    const envelope = envelopeOf([statusEvent('wamid.TEST2')])

    test('publishes to the status topic', async () => {
      const { logger } = buildLogger()
      await publishToConversation({ credential: buildCredential(), envelope, logger })

      expect(publishedCall(0).url).toBe(STATUS_URL)
    })

    test('sends the status kind without an ordering key', async () => {
      const { logger } = buildLogger()
      await publishToConversation({ credential: buildCredential(), envelope, logger })

      const message = publishedCall(0).messages[0]!
      expect({ kind: message.attributes.kind, orderingKey: message.orderingKey }).toEqual({
        kind: 'status',
        orderingKey: undefined,
      })
    })
  })

  describe('given an envelope with a message and a status', () => {
    const envelope = envelopeOf([
      messageEvent('wamid.TEST3', { phone: '5511999999999', bsuid: null }),
      statusEvent('wamid.TEST2'),
    ])

    test('publishes once to each topic', async () => {
      const { logger } = buildLogger()
      await publishToConversation({ credential: buildCredential(), envelope, logger })

      expect(mockedAxiosPost.mock.calls.map(([url]) => url).sort()).toEqual([MESSAGES_URL, STATUS_URL].sort())
    })

    test('finishes both publications within the 3 s total deadline', async () => {
      vi.useFakeTimers()
      hangUntilAborted()
      const { logger } = buildLogger()
      let finished = false
      void publishToConversation({ credential: buildCredential(), envelope, logger }).then(() => {
        finished = true
      })

      await vi.advanceTimersByTimeAsync(3000)

      expect(finished).toBe(true)
    })
  })

  describe('authorization', () => {
    test('sends an RS256 JWT signed by the key, for the Pub/Sub audience', async () => {
      const { logger } = buildLogger()
      await publishToConversation({
        credential: buildCredential(),
        envelope: envelopeOf([statusEvent('wamid.TEST2')]),
        logger,
      })

      const token = publishedCall(0).headers.Authorization!.replace(/^Bearer /, '')
      const [header, payload, signature] = token.split('.') as [string, string, string]
      const signatureValid = verify(
        'RSA-SHA256',
        Buffer.from(`${header}.${payload}`),
        publicKey,
        Buffer.from(signature, 'base64url')
      )
      const decodedHeader = JSON.parse(Buffer.from(header, 'base64url').toString('utf-8'))
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8'))
      expect({
        signatureValid,
        alg: decodedHeader.alg,
        kid: decodedHeader.kid,
        iss: claims.iss,
        sub: claims.sub,
        aud: claims.aud,
        lifetime: claims.exp - claims.iat,
      }).toEqual({
        signatureValid: true,
        alg: 'RS256',
        kid: PRIVATE_KEY_ID,
        iss: CLIENT_EMAIL,
        sub: CLIENT_EMAIL,
        aud: 'https://pubsub.googleapis.com/',
        lifetime: 3600,
      })
    })
  })

  describe('retries', () => {
    const envelope = envelopeOf([messageEvent('wamid.TEST4', { phone: '5511999999999', bsuid: null })])

    test('publishes again after a failed attempt', async () => {
      vi.useFakeTimers()
      mockedAxiosPost.mockRejectedValueOnce(new Error('503')).mockResolvedValueOnce({ data: {} })
      const { logger, error } = buildLogger()
      const publishing = publishToConversation({ credential: buildCredential(), envelope, logger })
      await vi.advanceTimersByTimeAsync(3000)
      await publishing

      expect({ calls: mockedAxiosPost.mock.calls.length, errors: error.mock.calls.length }).toEqual({
        calls: 2,
        errors: 0,
      })
    })

    test('logs one error with the wamids after 3 failed attempts and does not throw', async () => {
      vi.useFakeTimers()
      mockedAxiosPost.mockRejectedValue(new Error('unavailable'))
      const { logger, error } = buildLogger()
      const failing = envelopeOf([messageEvent('wamid.TEST5', { phone: '5511999999999', bsuid: null })])
      const publishing = publishToConversation({ credential: buildCredential(), envelope: failing, logger })
      await vi.advanceTimersByTimeAsync(3000)
      await expect(publishing).resolves.toBeUndefined()

      expect({ calls: mockedAxiosPost.mock.calls.length, errors: error.mock.calls.length }).toEqual({
        calls: 3,
        errors: 1,
      })
      expect(error.mock.calls[0]![0]).toEqual(expect.stringContaining('wamid.TEST5'))
      expect(error.mock.calls[0]![0]).toEqual(expect.stringContaining('unavailable'))
    })

    describe('given a kept connection that the server already closed', () => {
      const deadKeptConnection = (code: string) =>
        Object.assign(new Error('socket hang up'), { code, request: { reusedSocket: true } })

      test.each(['ECONNRESET', 'EPIPE'])('publishes again at once on a %s, with no backoff', async (code) => {
        vi.useFakeTimers()
        mockedAxiosPost.mockRejectedValueOnce(deadKeptConnection(code)).mockResolvedValueOnce({ data: {} })
        const { logger, error } = buildLogger()
        await publishToConversation({ credential: buildCredential(), envelope, logger })

        expect({ calls: mockedAxiosPost.mock.calls.length, errors: error.mock.calls.length }).toEqual({
          calls: 2,
          errors: 0,
        })
      })

      test('goes back to the backoff when the second connection is dead too', async () => {
        vi.useFakeTimers()
        mockedAxiosPost
          .mockRejectedValueOnce(deadKeptConnection('ECONNRESET'))
          .mockRejectedValueOnce(deadKeptConnection('ECONNRESET'))
          .mockResolvedValueOnce({ data: {} })
        const { logger } = buildLogger()
        const publishing = publishToConversation({ credential: buildCredential(), envelope, logger })
        await vi.advanceTimersByTimeAsync(199)
        const callsBeforeBackoff = mockedAxiosPost.mock.calls.length
        await vi.advanceTimersByTimeAsync(1)
        await publishing

        expect({ callsBeforeBackoff, calls: mockedAxiosPost.mock.calls.length }).toEqual({
          callsBeforeBackoff: 2,
          calls: 3,
        })
      })

      test('shares the 800 ms attempt bound with the immediate retry', async () => {
        vi.useFakeTimers()
        mockedAxiosPost.mockRejectedValueOnce(deadKeptConnection('ECONNRESET'))
        const { logger } = buildLogger()
        void publishToConversation({ credential: buildCredential(), envelope, logger })
        await vi.advanceTimersByTimeAsync(0)

        const [first, second] = mockedAxiosPost.mock.calls.map((call) => (call[2] as { signal: AbortSignal }).signal)
        expect(second).toBe(first)
      })
    })

    test('waits for the backoff on a connection reset that is not on a kept connection', async () => {
      vi.useFakeTimers()
      const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET', request: { reusedSocket: false } })
      mockedAxiosPost.mockRejectedValueOnce(reset).mockResolvedValueOnce({ data: {} })
      const { logger } = buildLogger()
      const publishing = publishToConversation({ credential: buildCredential(), envelope, logger })
      await vi.advanceTimersByTimeAsync(199)
      const callsBeforeBackoff = mockedAxiosPost.mock.calls.length
      await vi.advanceTimersByTimeAsync(1)
      await publishing

      expect({ callsBeforeBackoff, calls: mockedAxiosPost.mock.calls.length }).toEqual({
        callsBeforeBackoff: 1,
        calls: 2,
      })
    })

    test('stops at the 3 s total deadline when every attempt hangs', async () => {
      vi.useFakeTimers()
      hangUntilAborted()
      const { logger } = buildLogger()
      let finished = false
      void publishToConversation({ credential: buildCredential(), envelope, logger }).then(() => {
        finished = true
      })

      await vi.advanceTimersByTimeAsync(2999)
      const finishedBeforeDeadline = finished
      await vi.advanceTimersByTimeAsync(1)

      expect({ finishedBeforeDeadline, finished, calls: mockedAxiosPost.mock.calls.length }).toEqual({
        finishedBeforeDeadline: false,
        finished: true,
        calls: 3,
      })
    })
  })

  describe('permanent and transient failures', () => {
    const envelope = envelopeOf([messageEvent('wamid.TEST12', { phone: '5511999999999', bsuid: null })])
    const httpError = (status: number) =>
      Object.assign(new Error(`Request failed with status code ${status}`), { response: { status } })

    test.each([400, 401, 403, 404])('does not retry a %i and logs it once', async (status) => {
      mockedAxiosPost.mockRejectedValue(httpError(status))
      const { logger, error } = buildLogger()
      await publishToConversation({ credential: buildCredential(), envelope, logger })

      expect({ calls: mockedAxiosPost.mock.calls.length, errors: error.mock.calls.length }).toEqual({
        calls: 1,
        errors: 1,
      })
    })

    test.each([429, 500, 503])('retries a %i', async (status) => {
      vi.useFakeTimers()
      mockedAxiosPost.mockRejectedValueOnce(httpError(status)).mockResolvedValueOnce({ data: {} })
      const { logger } = buildLogger()
      const publishing = publishToConversation({ credential: buildCredential(), envelope, logger })
      await vi.advanceTimersByTimeAsync(3000)
      await publishing

      expect(mockedAxiosPost).toHaveBeenCalledTimes(2)
    })

    test('logs a timeout as a timeout', async () => {
      vi.useFakeTimers()
      hangUntilAborted()
      const { logger, error } = buildLogger()
      const publishing = publishToConversation({ credential: buildCredential(), envelope, logger })
      await vi.advanceTimersByTimeAsync(3000)
      await publishing

      expect(error.mock.calls[0]![0]).toEqual(expect.stringContaining('timed out after 800 ms'))
    })
  })

  describe('given an event the publisher cannot serialize', () => {
    test('does not throw and logs one error with the wamid', async () => {
      const content: Record<string, unknown> = {}
      content.self = content
      const event = { ...messageEvent('wamid.TEST13', { phone: '5511999999999', bsuid: null }), content }
      const { logger, error } = buildLogger()

      await expect(
        publishToConversation({ credential: buildCredential(), envelope: envelopeOf([event]), logger })
      ).resolves.toBeUndefined()

      expect({ calls: mockedAxiosPost.mock.calls.length, errors: error.mock.calls.length }).toEqual({
        calls: 0,
        errors: 1,
      })
      expect(error.mock.calls[0]![0]).toEqual(expect.stringContaining('wamid.TEST13'))
    })
  })

  describe('credential', () => {
    const envelope = envelopeOf([messageEvent('wamid.TEST10', { phone: '5511999999999', bsuid: null })])

    test('without the credential publishes nothing and logs nothing', async () => {
      const { logger, error } = buildLogger()
      await publishToConversation({ credential: undefined, envelope, logger })

      expect({ calls: mockedAxiosPost.mock.calls.length, errors: error.mock.calls.length }).toEqual({
        calls: 0,
        errors: 0,
      })
    })

    test.each([
      ['unreadable JSON', '{not json', 'not valid JSON'],
      ['no project_id', buildCredential({ project_id: undefined }), 'project_id'],
    ])(
      'with %s publishes nothing and logs one error with the wamid and the reason',
      async (_label, credential, reason) => {
        const { logger, error } = buildLogger()
        await expect(publishToConversation({ credential, envelope, logger })).resolves.toBeUndefined()

        expect({ calls: mockedAxiosPost.mock.calls.length, errors: error.mock.calls.length }).toEqual({
          calls: 0,
          errors: 1,
        })
        expect(error.mock.calls[0]![0]).toEqual(expect.stringContaining('wamid.TEST10'))
        expect(error.mock.calls[0]![0]).toEqual(expect.stringContaining(reason))
      }
    )
  })
})

describe('openConversationConnection', () => {
  const request = { on: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn() }

  beforeEach(() => {
    vi.spyOn(https, 'get').mockReturnValue(request as never)
    mockedAxiosPost.mockReset()
    mockedAxiosPost.mockResolvedValue({ data: { messageIds: ['1'] } })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  test('opens the connection on the regional endpoint with the agent the publish uses', async () => {
    const { logger } = buildLogger()
    const envelope = envelopeOf([messageEvent('wamid.TEST3', { phone: '5511999999999', bsuid: null })])
    await publishToConversation({ credential: buildCredential(), envelope, logger })

    openConversationConnection()

    const { httpsAgent } = mockedAxiosPost.mock.calls[0]![2] as { httpsAgent: https.Agent }
    expect(https.get).toHaveBeenCalledWith(
      'https://us-central1-pubsub.googleapis.com/v1',
      { agent: httpsAgent },
      expect.any(Function)
    )
  })

  test('reads the response through, which frees the connection for the publish', () => {
    openConversationConnection()
    const onResponse = vi.mocked(https.get).mock.calls[0]![2] as unknown as (response: { resume: () => void }) => void
    const response = { resume: vi.fn() }
    onResponse(response)

    expect(response.resume).toHaveBeenCalledTimes(1)
  })

  test('swallows a connection error', () => {
    openConversationConnection()

    expect(request.on).toHaveBeenCalledWith('error', expect.any(Function))
  })

  test('destroys the request when it stays silent for the attempt timeout', () => {
    openConversationConnection()
    const [timeoutMs, onTimeout] = request.setTimeout.mock.calls.at(-1) as [number, () => void]
    onTimeout()

    expect({ timeoutMs, destroyed: request.destroy.mock.calls.length > 0 }).toEqual({ timeoutMs: 800, destroyed: true })
  })
})
