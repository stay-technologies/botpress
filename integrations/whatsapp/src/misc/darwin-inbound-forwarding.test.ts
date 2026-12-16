import axios from 'axios'
import https from 'node:https'
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  buildInboundEnvelope,
  buildOutboundEnvelope,
  buildStatusEnvelope,
  forwardInboundMessage,
} from './darwin-inbound-forwarding'
import {
  forwardDelegatedInboundMessage,
  forwardOutboundMessage,
  forwardStatus,
  warmUpConversationPublish,
} from './darwin-inbound-forwarding'
import { CONVERSATION_CREDENTIAL, describeBothDestinations } from './both-destinations.suite'
import { WhatsAppEchoMessage, WhatsAppMessageEchoValue, WhatsAppMessageValue, WhatsAppStatusValue } from './types'

vi.mock('axios', () => ({
  default: {
    post: vi.fn(),
  },
}))

const isInboundForwardingEnabled = vi.fn()
const isConversationForwardingEnabled = vi.fn()
vi.mock('./feature-toggle', () => ({
  isInboundForwardingEnabled: (...args: unknown[]) => isInboundForwardingEnabled(...args),
  isConversationForwardingEnabled: (...args: unknown[]) => isConversationForwardingEnabled(...args),
}))

const mockedAxiosPost = vi.mocked(axios.post)

const URL = 'https://darwin.example.com/inbound'
const API_KEY = 'secret-api-key'
const PHONE = '5511999999999'
const BSUID = 'bsuid-123'
const NAME = 'Alice'
// 2021-01-01T00:00:00.000Z
const TIMESTAMP = '1609459200'

function buildLogger() {
  const error = vi.fn()
  const logger = { forBot: () => ({ error }) }
  return { logger, error }
}

function buildValue(): WhatsAppMessageValue {
  return {
    messaging_product: 'whatsapp',
    metadata: {
      display_phone_number: '15550001111',
      phone_number_id: 'phone-number-id-1',
    },
  } as WhatsAppMessageValue
}

type AnyMessage = NonNullable<WhatsAppMessageValue['messages']>[number]
type AnyContact = NonNullable<WhatsAppMessageValue['contacts']>[number]

function buildTextMessage(overrides: Partial<Record<string, unknown>> = {}): AnyMessage {
  return {
    from: PHONE,
    id: 'wamid.TEXT',
    timestamp: TIMESTAMP,
    type: 'text',
    text: { body: 'hello world' },
    ...overrides,
  } as AnyMessage
}

function buildImageMessage(): AnyMessage {
  return {
    from: PHONE,
    id: 'wamid.IMAGE',
    timestamp: TIMESTAMP,
    type: 'image',
    image: { id: 'media-1', sha256: 'abc', mime_type: 'image/jpeg', caption: 'a pic' },
  } as AnyMessage
}

function buildContact(overrides: Partial<AnyContact> = {}): AnyContact {
  return {
    wa_id: PHONE,
    user_id: BSUID,
    profile: { name: NAME },
    ...overrides,
  } as AnyContact
}

function buildEchoValue(): WhatsAppMessageEchoValue {
  return {
    messaging_product: 'whatsapp',
    metadata: {
      display_phone_number: '15550001111',
      phone_number_id: 'phone-number-id-1',
    },
    message_echoes: [],
  } as WhatsAppMessageEchoValue
}

function buildTextEcho(overrides: Partial<Record<string, unknown>> = {}): WhatsAppEchoMessage {
  return {
    from: '15550001111',
    to: PHONE,
    id: 'wamid.ECHO_TEXT',
    timestamp: TIMESTAMP,
    type: 'text',
    text: { body: 'hello back' },
    message_creation_type: 'agent',
    ...overrides,
  } as WhatsAppEchoMessage
}

function buildImageEcho(): WhatsAppEchoMessage {
  return {
    from: '15550001111',
    to: PHONE,
    id: 'wamid.ECHO_IMAGE',
    timestamp: TIMESTAMP,
    type: 'image',
    image: { id: 'media-1', sha256: 'abc', mime_type: 'image/jpeg', caption: 'a pic' },
    message_creation_type: 'agent',
  } as WhatsAppEchoMessage
}

function buildStatus(overrides: Partial<WhatsAppStatusValue> = {}): WhatsAppStatusValue {
  return {
    id: 'wamid.STATUS',
    status: 'delivered',
    timestamp: TIMESTAMP,
    recipient_id: PHONE,
    ...overrides,
  } as WhatsAppStatusValue
}

const METADATA = {
  display_phone_number: '15550001111',
  phone_number_id: 'phone-number-id-1',
}

describe('buildInboundEnvelope', () => {
  test('builds the exact contract shape for a text message', () => {
    const { logger } = buildLogger()
    const message = buildTextMessage({ context: { id: 'wamid.REPLIED' } })

    const envelope = buildInboundEnvelope(message, buildValue(), buildContact(), logger as never)

    expect(envelope).toEqual({
      source: 'whatsapp',
      bot: {
        phoneNumberId: 'phone-number-id-1',
        displayPhoneNumber: '15550001111',
      },
      events: [
        {
          wamid: 'wamid.TEXT',
          occurredAt: '2021-01-01T00:00:00.000Z',
          type: 'text',
          direction: 'INBOUND',
          content: { body: 'hello world' },
          text: 'hello world',
          sender: {
            phone: PHONE,
            bsuid: BSUID,
            name: NAME,
          },
          replyToWamid: 'wamid.REPLIED',
        },
      ],
    })
  })

  test('text message: text = message.text.body and content = raw text sub-object', () => {
    const { logger } = buildLogger()
    const envelope = buildInboundEnvelope(buildTextMessage(), buildValue(), buildContact(), logger as never)

    expect(envelope.events[0]!.text).toBe('hello world')
    expect(envelope.events[0]!.content).toEqual({ body: 'hello world' })
  })

  test('non-text message: text is absent and content = raw per-type sub-object', () => {
    const { logger } = buildLogger()
    const message = buildImageMessage()

    const envelope = buildInboundEnvelope(message, buildValue(), buildContact(), logger as never)

    expect(envelope.events[0]!.type).toBe('image')
    expect('text' in envelope.events[0]!).toBe(false)
    expect(envelope.events[0]!.content).toEqual({
      id: 'media-1',
      sha256: 'abc',
      mime_type: 'image/jpeg',
      caption: 'a pic',
    })
  })

  test('sender.name comes from contact.profile?.name; null when absent', () => {
    const { logger } = buildLogger()

    const withName = buildInboundEnvelope(buildTextMessage(), buildValue(), buildContact(), logger as never)
    expect(withName.events[0]!.sender.name).toBe(NAME)

    const noProfile = buildInboundEnvelope(
      buildTextMessage(),
      buildValue(),
      buildContact({ profile: undefined }),
      logger as never
    )
    expect(noProfile.events[0]!.sender.name).toBeNull()
  })

  test('phone and bsuid are null when absent on the contact', () => {
    const { logger } = buildLogger()

    const envelope = buildInboundEnvelope(
      buildTextMessage(),
      buildValue(),
      buildContact({ wa_id: undefined, user_id: undefined }),
      logger as never
    )

    expect(envelope.events[0]!.sender.phone).toBeNull()
    expect(envelope.events[0]!.sender.bsuid).toBeNull()
  })

  test('replyToWamid is the raw Meta wamid from message.context?.id; null when absent', () => {
    const { logger } = buildLogger()

    const noContext = buildInboundEnvelope(buildTextMessage(), buildValue(), buildContact(), logger as never)
    expect(noContext.events[0]!.replyToWamid).toBeNull()

    const withContext = buildInboundEnvelope(
      buildTextMessage({ context: { id: 'wamid.META' } }),
      buildValue(),
      buildContact(),
      logger as never
    )
    expect(withContext.events[0]!.replyToWamid).toBe('wamid.META')
  })

  test('occurredAt is ISO-8601 UTC derived from the epoch-seconds string', () => {
    const { logger } = buildLogger()
    const message = buildTextMessage({ timestamp: '1700000000' })

    const envelope = buildInboundEnvelope(message, buildValue(), buildContact(), logger as never)

    expect(envelope.events[0]!.occurredAt).toBe(new Date(1700000000 * 1000).toISOString())
  })

  test('invalid timestamp: logs a fallback and still produces an envelope', () => {
    const { logger, error } = buildLogger()
    const message = buildTextMessage({ timestamp: 'not-a-number' })

    const envelope = buildInboundEnvelope(message, buildValue(), buildContact(), logger as never)

    expect(error).toHaveBeenCalledTimes(1)
    // A valid ISO-8601 string was still produced (fallback to current time)
    expect(() => new Date(envelope.events[0]!.occurredAt).toISOString()).not.toThrow()
    expect(Number.isNaN(Date.parse(envelope.events[0]!.occurredAt))).toBe(false)
  })

  test('empty/whitespace timestamp: treated as invalid (fallback to now), not epoch 0 / 1970', () => {
    const { logger, error } = buildLogger()
    const before = Date.now()
    const message = buildTextMessage({ timestamp: '   ' })

    const envelope = buildInboundEnvelope(message, buildValue(), buildContact(), logger as never)
    const after = Date.now()

    expect(error).toHaveBeenCalledTimes(1)
    const occurredAtMs = Date.parse(envelope.events[0]!.occurredAt)
    // Fallback is current time, NOT 1970 (which is what Number('   ') === 0 would produce)
    expect(occurredAtMs).toBeGreaterThanOrEqual(before)
    expect(occurredAtMs).toBeLessThanOrEqual(after)
  })

  test('contact is undefined: sender phone/bsuid/name all null, no throw', () => {
    const { logger } = buildLogger()

    const envelope = buildInboundEnvelope(buildTextMessage(), buildValue(), undefined, logger as never)

    expect(envelope.events[0]!.sender).toEqual({ phone: null, bsuid: null, name: null })
  })
})

describe('buildOutboundEnvelope', () => {
  test('builds the exact contract shape for a text echo with direction OUTBOUND', () => {
    const { logger } = buildLogger()
    const echo = buildTextEcho({ context: { id: 'wamid.REPLIED' } })

    const envelope = buildOutboundEnvelope(echo, buildEchoValue(), logger as never)

    expect(envelope).toEqual({
      source: 'whatsapp',
      bot: {
        phoneNumberId: 'phone-number-id-1',
        displayPhoneNumber: '15550001111',
      },
      events: [
        {
          wamid: 'wamid.ECHO_TEXT',
          occurredAt: '2021-01-01T00:00:00.000Z',
          type: 'text',
          direction: 'OUTBOUND',
          content: { body: 'hello back' },
          text: 'hello back',
          sender: {
            phone: PHONE,
            bsuid: null,
            name: null,
          },
          replyToWamid: 'wamid.REPLIED',
        },
      ],
    })
  })

  test('direction is OUTBOUND and sender.phone = echo.to (recipient), bsuid/name null', () => {
    const { logger } = buildLogger()

    const envelope = buildOutboundEnvelope(buildTextEcho(), buildEchoValue(), logger as never)

    expect(envelope.events[0]!.direction).toBe('OUTBOUND')
    expect(envelope.events[0]!.sender).toEqual({ phone: PHONE, bsuid: null, name: null })
  })

  test('text echo: text = echo.text.body and content = raw text sub-object', () => {
    const { logger } = buildLogger()

    const envelope = buildOutboundEnvelope(buildTextEcho(), buildEchoValue(), logger as never)

    expect(envelope.events[0]!.text).toBe('hello back')
    expect(envelope.events[0]!.content).toEqual({ body: 'hello back' })
  })

  test('non-text echo: text is absent and content = raw per-type sub-object', () => {
    const { logger } = buildLogger()

    const envelope = buildOutboundEnvelope(buildImageEcho(), buildEchoValue(), logger as never)

    expect(envelope.events[0]!.type).toBe('image')
    expect('text' in envelope.events[0]!).toBe(false)
    expect(envelope.events[0]!.content).toEqual({
      id: 'media-1',
      sha256: 'abc',
      mime_type: 'image/jpeg',
      caption: 'a pic',
    })
  })

  test('replyToWamid is echo.context?.id; null when absent', () => {
    const { logger } = buildLogger()

    const noContext = buildOutboundEnvelope(buildTextEcho(), buildEchoValue(), logger as never)
    expect(noContext.events[0]!.replyToWamid).toBeNull()

    const withContext = buildOutboundEnvelope(
      buildTextEcho({ context: { id: 'wamid.META' } }),
      buildEchoValue(),
      logger as never
    )
    expect(withContext.events[0]!.replyToWamid).toBe('wamid.META')
  })

  test('occurredAt is ISO-8601 UTC derived from the epoch-seconds string', () => {
    const { logger } = buildLogger()
    const echo = buildTextEcho({ timestamp: '1700000000' })

    const envelope = buildOutboundEnvelope(echo, buildEchoValue(), logger as never)

    expect(envelope.events[0]!.occurredAt).toBe(new Date(1700000000 * 1000).toISOString())
  })

  test('bot is taken from the echo value metadata', () => {
    const { logger } = buildLogger()

    const envelope = buildOutboundEnvelope(buildTextEcho(), buildEchoValue(), logger as never)

    expect(envelope.bot).toEqual({ phoneNumberId: 'phone-number-id-1', displayPhoneNumber: '15550001111' })
  })
})

describe('buildStatusEnvelope', () => {
  test('builds the exact contract shape for a delivery status', () => {
    const { logger } = buildLogger()

    const envelope = buildStatusEnvelope(buildStatus(), METADATA, logger as never)

    expect(envelope).toEqual({
      source: 'whatsapp',
      bot: {
        phoneNumberId: 'phone-number-id-1',
        displayPhoneNumber: '15550001111',
      },
      events: [
        {
          kind: 'status',
          wamid: 'wamid.STATUS',
          occurredAt: '2021-01-01T00:00:00.000Z',
          status: 'delivered',
        },
      ],
    })
  })

  test('event kind is "status" and carries wamid + status value', () => {
    const { logger } = buildLogger()

    const envelope = buildStatusEnvelope(buildStatus({ status: 'read', id: 'wamid.READ' }), METADATA, logger as never)

    const event = envelope.events[0]!
    expect('kind' in event && event.kind).toBe('status')
    expect(event.wamid).toBe('wamid.READ')
    expect('status' in event && event.status).toBe('read')
  })

  test('occurredAt is ISO-8601 UTC derived from the epoch-seconds string', () => {
    const { logger } = buildLogger()

    const envelope = buildStatusEnvelope(buildStatus({ timestamp: '1700000000' }), METADATA, logger as never)

    expect(envelope.events[0]!.occurredAt).toBe(new Date(1700000000 * 1000).toISOString())
  })

  test('bot is taken from the provided metadata', () => {
    const { logger } = buildLogger()

    const envelope = buildStatusEnvelope(buildStatus(), METADATA, logger as never)

    expect(envelope.bot).toEqual({ phoneNumberId: 'phone-number-id-1', displayPhoneNumber: '15550001111' })
  })

  test('failed status carries only code and title of each Meta error', () => {
    const { logger } = buildLogger()
    const status = buildStatus({
      status: 'failed',
      errors: [
        {
          code: 131026,
          title: 'Message undeliverable',
          message: 'Message undeliverable',
          error_data: { details: 'Recipient is not a valid WhatsApp user' },
        },
        { code: 131049, title: 'Marketing limit reached', message: 'Marketing limit reached' },
      ],
    })

    const envelope = buildStatusEnvelope(status, METADATA, logger as never)

    expect(envelope.events[0]).toEqual({
      kind: 'status',
      wamid: 'wamid.STATUS',
      occurredAt: '2021-01-01T00:00:00.000Z',
      status: 'failed',
      errors: [
        { code: 131026, title: 'Message undeliverable' },
        { code: 131049, title: 'Marketing limit reached' },
      ],
    })
  })

  test('failed status without Meta errors posts no errors field', () => {
    const { logger } = buildLogger()

    const envelope = buildStatusEnvelope(buildStatus({ status: 'failed' }), METADATA, logger as never)

    expect(JSON.parse(JSON.stringify(envelope)).events[0]).toStrictEqual({
      kind: 'status',
      wamid: 'wamid.STATUS',
      occurredAt: '2021-01-01T00:00:00.000Z',
      status: 'failed',
    })
  })
})

describe('forwardInboundMessage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    isInboundForwardingEnabled.mockResolvedValue(true)
    mockedAxiosPost.mockResolvedValue({ status: 200 } as never)
  })

  test('secrets present + gate ON: POSTs once with exact url, envelope, headers and timeout', async () => {
    const { logger } = buildLogger()
    const message = buildTextMessage({ context: { id: 'wamid.REPLIED' } })
    const value = buildValue()
    const contact = buildContact()

    await forwardInboundMessage({
      url: URL,
      apiKey: API_KEY,
      phone: PHONE,
      message,
      value,
      contact,
      logger: logger as never,
    })

    expect(mockedAxiosPost).toHaveBeenCalledTimes(1)
    expect(mockedAxiosPost).toHaveBeenCalledWith(URL, buildInboundEnvelope(message, value, contact, logger as never), {
      headers: {
        'X-API-KEY': API_KEY,
        'Content-Type': 'application/json',
      },
      timeout: 3000,
    })
  })

  test('DARWIN_INBOUND_URL missing: no POST and gate is not consulted', async () => {
    const { logger } = buildLogger()

    await forwardInboundMessage({
      url: undefined,
      apiKey: API_KEY,
      phone: PHONE,
      message: buildTextMessage(),
      value: buildValue(),
      contact: buildContact(),
      logger: logger as never,
    })

    expect(mockedAxiosPost).not.toHaveBeenCalled()
    expect(isInboundForwardingEnabled).not.toHaveBeenCalled()
  })

  test('DARWIN_INBOUND_URL empty string: no POST and gate is not consulted', async () => {
    const { logger } = buildLogger()

    await forwardInboundMessage({
      url: '',
      apiKey: API_KEY,
      phone: PHONE,
      message: buildTextMessage(),
      value: buildValue(),
      contact: buildContact(),
      logger: logger as never,
    })

    expect(mockedAxiosPost).not.toHaveBeenCalled()
    expect(isInboundForwardingEnabled).not.toHaveBeenCalled()
  })

  test('DARWIN_API_KEY empty string: no POST and gate is not consulted', async () => {
    const { logger } = buildLogger()

    await forwardInboundMessage({
      url: URL,
      apiKey: '',
      phone: PHONE,
      message: buildTextMessage(),
      value: buildValue(),
      contact: buildContact(),
      logger: logger as never,
    })

    expect(mockedAxiosPost).not.toHaveBeenCalled()
    expect(isInboundForwardingEnabled).not.toHaveBeenCalled()
  })

  test('DARWIN_API_KEY missing: no POST and gate is not consulted', async () => {
    const { logger } = buildLogger()

    await forwardInboundMessage({
      url: URL,
      apiKey: undefined,
      phone: PHONE,
      message: buildTextMessage(),
      value: buildValue(),
      contact: buildContact(),
      logger: logger as never,
    })

    expect(mockedAxiosPost).not.toHaveBeenCalled()
    expect(isInboundForwardingEnabled).not.toHaveBeenCalled()
  })

  test('secrets present but gate OFF: no POST', async () => {
    const { logger } = buildLogger()
    isInboundForwardingEnabled.mockResolvedValue(false)

    await forwardInboundMessage({
      url: URL,
      apiKey: API_KEY,
      phone: PHONE,
      message: buildTextMessage(),
      value: buildValue(),
      contact: buildContact(),
      logger: logger as never,
    })

    expect(isInboundForwardingEnabled).toHaveBeenCalledWith(PHONE, logger)
    expect(mockedAxiosPost).not.toHaveBeenCalled()
  })

  test('axios.post rejects: does not throw and logs the error once', async () => {
    const { logger, error } = buildLogger()
    mockedAxiosPost.mockRejectedValue(new Error('network down'))

    await expect(
      forwardInboundMessage({
        url: URL,
        apiKey: API_KEY,
        phone: PHONE,
        message: buildTextMessage(),
        value: buildValue(),
        contact: buildContact(),
        logger: logger as never,
      })
    ).resolves.toBeUndefined()

    expect(error).toHaveBeenCalledTimes(1)
  })

  test('called once per message yields one POST per call (fan-out at the loop level)', async () => {
    const { logger } = buildLogger()
    const value = buildValue()

    await forwardInboundMessage({
      url: URL,
      apiKey: API_KEY,
      phone: PHONE,
      message: buildTextMessage({ id: 'wamid.A' }),
      value,
      contact: buildContact(),
      logger: logger as never,
    })
    await forwardInboundMessage({
      url: URL,
      apiKey: API_KEY,
      phone: PHONE,
      message: buildImageMessage(),
      value,
      contact: buildContact(),
      logger: logger as never,
    })

    expect(mockedAxiosPost).toHaveBeenCalledTimes(2)
  })
})

// Handoff (FOU-1287): conversation delegated to Darwin — no gate, one retry, error logged with the wamid.
describe('forwardDelegatedInboundMessage', () => {
  const run = async (logger: unknown, overrides: Record<string, unknown> = {}) => {
    const { forwardDelegatedInboundMessage } = await import('./darwin-inbound-forwarding')
    await forwardDelegatedInboundMessage({
      url: URL,
      apiKey: API_KEY,
      message: buildTextMessage(),
      value: buildValue(),
      contact: buildContact(),
      logger: logger as never,
      ...overrides,
    })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    isInboundForwardingEnabled.mockResolvedValue(false)
    mockedAxiosPost.mockResolvedValue({ status: 200 } as never)
  })

  test('forwards without consulting the Statsig gate (even when the gate is OFF)', async () => {
    const { logger, error } = buildLogger()

    await run(logger)

    expect(isInboundForwardingEnabled).not.toHaveBeenCalled()
    expect(mockedAxiosPost).toHaveBeenCalledTimes(1)
    expect(mockedAxiosPost).toHaveBeenCalledWith(
      URL,
      buildInboundEnvelope(buildTextMessage(), buildValue(), buildContact(), logger as never),
      { headers: { 'X-API-KEY': API_KEY, 'Content-Type': 'application/json' }, timeout: 3000 }
    )
    expect(error).not.toHaveBeenCalled()
  })

  test('first POST fails, retry succeeds: 2 POSTs and no error logged', async () => {
    const { logger, error } = buildLogger()
    mockedAxiosPost.mockRejectedValueOnce(new Error('timeout'))

    await run(logger)

    expect(mockedAxiosPost).toHaveBeenCalledTimes(2)
    expect(error).not.toHaveBeenCalled()
  })

  test('failure persists after the retry: exactly 2 POSTs, error logged with the wamid, never throws', async () => {
    const { logger, error } = buildLogger()
    mockedAxiosPost.mockRejectedValue(new Error('ECONNREFUSED'))

    await expect(run(logger)).resolves.toBeUndefined()

    expect(mockedAxiosPost).toHaveBeenCalledTimes(2)
    expect(error).toHaveBeenCalledTimes(1)
    expect(error.mock.calls[0]?.[0]).toContain('wamid.TEXT')
    expect(error.mock.calls[0]?.[0]).toContain('ECONNREFUSED')
  })

  test('forwarding secrets missing: no POST, error logged with the wamid', async () => {
    const { logger, error } = buildLogger()

    await run(logger, { url: undefined })

    expect(mockedAxiosPost).not.toHaveBeenCalled()
    expect(error.mock.calls[0]?.[0]).toContain('wamid.TEXT')
  })
})

describeBothDestinations(
  [
    {
      name: 'forwardInboundMessage',
      gated: true,
      run: (logger, overrides) =>
        forwardInboundMessage({
          url: URL,
          apiKey: API_KEY,
          conversationCredential: CONVERSATION_CREDENTIAL,
          phone: PHONE,
          message: buildTextMessage(),
          value: buildValue(),
          contact: buildContact(),
          logger,
          ...overrides,
        }),
    },
    {
      name: 'forwardDelegatedInboundMessage',
      gated: false,
      run: (logger, overrides) =>
        forwardDelegatedInboundMessage({
          url: URL,
          apiKey: API_KEY,
          conversationCredential: CONVERSATION_CREDENTIAL,
          message: buildTextMessage(),
          value: buildValue(),
          contact: buildContact(),
          logger,
          ...overrides,
        }),
    },
    {
      name: 'forwardOutboundMessage',
      gated: true,
      run: (logger, overrides) =>
        forwardOutboundMessage({
          url: URL,
          apiKey: API_KEY,
          conversationCredential: CONVERSATION_CREDENTIAL,
          phone: PHONE,
          echo: buildTextEcho(),
          value: buildEchoValue(),
          logger,
          ...overrides,
        }),
    },
    {
      name: 'forwardStatus',
      gated: true,
      run: (logger, overrides) =>
        forwardStatus({
          url: URL,
          apiKey: API_KEY,
          conversationCredential: CONVERSATION_CREDENTIAL,
          phone: PHONE,
          status: buildStatus(),
          metadata: METADATA,
          logger,
          ...overrides,
        }),
    },
  ],
  { axiosPost: mockedAxiosPost, isInboundForwardingEnabled, isConversationForwardingEnabled }
)

describe('warmUpConversationPublish', () => {
  beforeEach(() => {
    isConversationForwardingEnabled.mockReset()
    vi.spyOn(https, 'get').mockReturnValue({ on: vi.fn(), setTimeout: vi.fn() } as never)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  test('opens the connection when the credential is set and the gate is on', async () => {
    isConversationForwardingEnabled.mockResolvedValue(true)
    const { logger } = buildLogger()

    await warmUpConversationPublish(PHONE, CONVERSATION_CREDENTIAL, logger as never)

    expect(https.get).toHaveBeenCalledTimes(1)
  })

  test('consults the gate with the given key', async () => {
    isConversationForwardingEnabled.mockResolvedValue(true)
    const { logger } = buildLogger()

    await warmUpConversationPublish(PHONE, CONVERSATION_CREDENTIAL, logger as never)

    expect(isConversationForwardingEnabled).toHaveBeenCalledWith(PHONE, logger)
  })

  test('does not open the connection when the gate is off', async () => {
    isConversationForwardingEnabled.mockResolvedValue(false)
    const { logger } = buildLogger()

    await warmUpConversationPublish(PHONE, CONVERSATION_CREDENTIAL, logger as never)

    expect(https.get).not.toHaveBeenCalled()
  })

  test('does not consult the gate without the credential', async () => {
    const { logger } = buildLogger()

    await warmUpConversationPublish(PHONE, undefined, logger as never)

    expect(isConversationForwardingEnabled).not.toHaveBeenCalled()
  })

  test('does not throw when the gate check rejects', async () => {
    isConversationForwardingEnabled.mockRejectedValue(new Error('statsig down'))
    const { logger } = buildLogger()

    await expect(warmUpConversationPublish(PHONE, CONVERSATION_CREDENTIAL, logger as never)).resolves.toBeUndefined()
  })
})
