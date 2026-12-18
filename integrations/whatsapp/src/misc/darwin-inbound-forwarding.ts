import axios from 'axios'
import { extractContactIdentifiers } from './bsuid-extraction'
import { openConversationConnection, publishToConversation } from './conversation-forwarding'
import { isConversationForwardingEnabled, isInboundForwardingEnabled } from './feature-toggle'
import { WhatsAppEchoMessage, WhatsAppMessageEchoValue, WhatsAppMessageValue, WhatsAppStatusValue } from './types'
import * as bp from '.botpress'

type InboundMessage = NonNullable<WhatsAppMessageValue['messages']>[number]
type InboundContact = NonNullable<WhatsAppMessageValue['contacts']>[number]

type BotMetadata = {
  phoneNumberId: string
  // Optional in Darwin's DTO; unavailable at the send path (only webhook metadata carries it).
  displayPhoneNumber?: string
}

type MessageEvent = {
  wamid: string
  occurredAt: string
  type: string
  direction?: 'INBOUND' | 'OUTBOUND'
  content: unknown
  text?: string
  sender: {
    phone: string | null
    bsuid: string | null
    name: string | null
  }
  replyToWamid: string | null
}

type StatusEvent = {
  kind: 'status'
  wamid: string
  occurredAt: string
  status: 'sent' | 'delivered' | 'read' | 'failed'
  errors?: DeliveryFailureError[]
}

type DeliveryFailureError = {
  code: number
  title: string
}

// Darwin answers 400 to the whole envelope on any extra field of an error item, losing the failed status.
function toDeliveryFailureErrors(errors: WhatsAppStatusValue['errors']): DeliveryFailureError[] | undefined {
  return errors?.map(({ code, title }) => ({ code, title }))
}

export type DarwinEnvelope<TEvent extends MessageEvent | StatusEvent = MessageEvent | StatusEvent> = {
  source: 'whatsapp'
  bot: BotMetadata
  events: TEvent[]
}

// Kept as an alias for backwards compatibility with existing inbound call sites/tests.
export type InboundEnvelope = DarwinEnvelope

const POST_TIMEOUT_MS = 3000

/**
 * Normalizes a phone identifier to the bare wa_id digits format used by the inbound
 * webhook (e.g. '5511999999999'). The send path holds E.164 with a leading '+'
 * (conversation tags / formatted input), while inbound/echo/status use Meta's wa_id —
 * the Statsig gate rules and Darwin's contact matching must see ONE consistent format.
 */
function normalizePhone(phone: string | undefined): string | undefined {
  if (!phone) {
    return undefined
  }
  const normalized = phone.replace(/^\+/, '')
  return normalized === '' ? undefined : normalized
}

/**
 * Converts a WhatsApp epoch-seconds timestamp string into an ISO-8601 UTC string.
 * Falls back to the current time (logged) when the timestamp is not a valid number,
 * so forwarding stays best-effort and never crashes the hot path.
 */
function toIsoOccurredAt(timestamp: string, logger: bp.Logger): string {
  const epochSeconds = Number(timestamp)
  if (timestamp.trim() === '' || !Number.isFinite(epochSeconds)) {
    logger
      .forBot()
      .error(`Invalid WhatsApp message timestamp "${timestamp}" while forwarding to Darwin, using current time`)
    return new Date().toISOString()
  }
  return new Date(epochSeconds * 1000).toISOString()
}

/**
 * Best-effort POST of a Darwin envelope. Any failure is logged (with the given label)
 * and swallowed — it must never break the bot's hot path.
 */
async function postEnvelope(
  url: string,
  apiKey: string,
  envelope: DarwinEnvelope,
  logger: bp.Logger,
  label: string
): Promise<void> {
  try {
    await sendEnvelope(url, apiKey, envelope)
  } catch (thrown: unknown) {
    const errMsg = thrown instanceof Error ? thrown.message : 'Unknown error thrown'
    logger.forBot().error(`Failed to forward ${label} to Darwin: ${errMsg}`)
  }
}

/** Raw POST of a Darwin envelope. Throws on failure — callers decide what to do with it. */
async function sendEnvelope(url: string, apiKey: string, envelope: DarwinEnvelope): Promise<void> {
  await axios.post(url, envelope, {
    headers: {
      'X-API-KEY': apiKey,
      'Content-Type': 'application/json',
    },
    timeout: POST_TIMEOUT_MS,
  })
}

/** Publishes to darwin-conversation only with its credential and its own gate on; never throws. */
async function publishIfEnabled(
  gateKey: string,
  credential: string | undefined,
  envelope: DarwinEnvelope,
  logger: bp.Logger
): Promise<void> {
  if (!credential || !(await isConversationForwardingEnabled(gateKey, logger))) {
    return
  }
  await publishToConversation({ credential, envelope, logger })
}

/**
 * Opens the darwin-conversation connection while the bot handles an inbound message, under the same
 * credential and gate as the publish. Callers do not await it. Never throws.
 */
export async function warmUpConversationPublish(
  gateKey: string,
  credential: string | undefined,
  logger: bp.Logger
): Promise<void> {
  try {
    if (credential && (await isConversationForwardingEnabled(gateKey, logger))) {
      openConversationConnection()
    }
  } catch {
    // Best-effort: without the warm-up the publish just opens its own connection.
  }
}

/**
 * Pure builder: turns a single inbound WhatsApp message into the Darwin inbound contract envelope.
 * Media is NOT downloaded — `content` is the raw per-type sub-object exactly as received from Meta.
 */
export function buildInboundEnvelope(
  message: InboundMessage,
  value: WhatsAppMessageValue,
  contact: InboundContact | undefined,
  logger: bp.Logger
): DarwinEnvelope<MessageEvent> {
  const { bsuid, phone } = contact ? extractContactIdentifiers(contact) : { bsuid: undefined, phone: undefined }

  const content = (message as Record<string, unknown>)[message.type]
  const text = message.type === 'text' ? message.text.body : undefined

  return {
    source: 'whatsapp',
    bot: {
      phoneNumberId: value.metadata.phone_number_id,
      displayPhoneNumber: value.metadata.display_phone_number,
    },
    events: [
      {
        wamid: message.id,
        occurredAt: toIsoOccurredAt(message.timestamp, logger),
        type: message.type,
        direction: 'INBOUND',
        content,
        ...(text !== undefined && { text }),
        sender: {
          phone: phone ?? null,
          bsuid: bsuid ?? null,
          name: contact?.profile?.name ?? null,
        },
        replyToWamid: message.context?.id ?? null,
      },
    ],
  }
}

/**
 * Pure builder: turns a single outbound WhatsApp echo into the Darwin contract envelope.
 * `sender` carries the RECIPIENT for outbound (echoes carry no recipient bsuid).
 * Media is NOT downloaded — `content` is the raw per-type sub-object exactly as received from Meta.
 */
export function buildOutboundEnvelope(
  echo: WhatsAppEchoMessage,
  value: WhatsAppMessageEchoValue,
  logger: bp.Logger
): DarwinEnvelope<MessageEvent> {
  const content = (echo as Record<string, unknown>)[echo.type]
  const text = echo.type === 'text' ? echo.text.body : undefined

  return {
    source: 'whatsapp',
    bot: {
      phoneNumberId: value.metadata.phone_number_id,
      displayPhoneNumber: value.metadata.display_phone_number,
    },
    events: [
      {
        wamid: echo.id,
        occurredAt: toIsoOccurredAt(echo.timestamp, logger),
        type: echo.type,
        direction: 'OUTBOUND',
        content,
        ...(text !== undefined && { text }),
        sender: {
          phone: echo.to ?? null,
          bsuid: null,
          name: null,
        },
        replyToWamid: echo.context?.id ?? null,
      },
    ],
  }
}

export type SentMessageParams = {
  wamid: string
  /** Meta message type as exposed by whatsapp-api-js (`message._type`), e.g. 'text', 'image', 'template'. */
  messageType: string
  /** The whatsapp-api-js ClientMessage instance passed to `whatsapp.sendMessage`. */
  message: unknown
  recipientPhone: string | undefined
  recipientBsuid: string | undefined
  botPhoneNumberId: string
  logger: bp.Logger
}

/**
 * Pure builder: turns a just-sent Cloud API message into the Darwin contract envelope.
 * whatsapp-api-js message classes JSON-serialize to the exact per-type sub-object the
 * Meta API receives, matching the `content` shape of the inbound/echo builders.
 * `sender` carries the RECIPIENT for outbound. Never throws.
 */
export function buildSentMessageEnvelope(params: SentMessageParams): DarwinEnvelope<MessageEvent> {
  const { wamid, messageType, message, recipientPhone, recipientBsuid, botPhoneNumberId, logger } = params

  let content: unknown = null
  try {
    content = JSON.parse(JSON.stringify(message))
  } catch (thrown: unknown) {
    const errMsg = thrown instanceof Error ? thrown.message : 'Unknown error thrown'
    logger.forBot().error(`Failed to serialize sent ${messageType} message while forwarding to Darwin: ${errMsg}`)
  }

  const body = (content as Record<string, unknown> | null)?.body
  const text = messageType === 'text' && typeof body === 'string' ? body : undefined

  return {
    source: 'whatsapp',
    bot: {
      phoneNumberId: botPhoneNumberId,
    },
    events: [
      {
        wamid,
        occurredAt: new Date().toISOString(),
        type: messageType,
        direction: 'OUTBOUND',
        content,
        ...(text !== undefined && { text }),
        sender: {
          phone: normalizePhone(recipientPhone) ?? null,
          bsuid: recipientBsuid ?? null,
          name: null,
        },
        replyToWamid: null,
      },
    ],
  }
}

/**
 * Pure builder: turns a single WhatsApp delivery status into the Darwin contract envelope.
 */
export function buildStatusEnvelope(
  status: WhatsAppStatusValue,
  metadata: { phone_number_id: string; display_phone_number: string },
  logger: bp.Logger
): DarwinEnvelope<StatusEvent> {
  return {
    source: 'whatsapp',
    bot: {
      phoneNumberId: metadata.phone_number_id,
      displayPhoneNumber: metadata.display_phone_number,
    },
    events: [
      {
        kind: 'status',
        wamid: status.id,
        occurredAt: toIsoOccurredAt(status.timestamp, logger),
        status: status.status,
        errors: toDeliveryFailureErrors(status.errors),
      },
    ],
  }
}

/** darwin-conversation publisher key; the event is published there first, then delivered to Darwin. */
type ConversationForwardingParams = {
  conversationCredential?: string | undefined
}

export type ForwardInboundMessageParams = ConversationForwardingParams & {
  url: string | undefined
  apiKey: string | undefined
  phone: string
  message: InboundMessage
  value: WhatsAppMessageValue
  contact: InboundContact | undefined
  logger: bp.Logger
}

/**
 * Best-effort forwarder. Gated by (both secrets present) AND (Statsig gate on).
 * Any failure is logged and swallowed — it must never break the bot's hot path.
 */
export async function forwardInboundMessage(params: ForwardInboundMessageParams): Promise<void> {
  const { url, apiKey, conversationCredential, phone, message, value, contact, logger } = params

  // Off-by-default case: missing secrets is normal, do not emit noisy per-message warnings
  // and do not even consult the gate.
  if (!url || !apiKey) {
    return
  }

  if (!(await isInboundForwardingEnabled(phone, logger))) {
    return
  }

  const envelope = buildInboundEnvelope(message, value, contact, logger)
  await publishIfEnabled(phone, conversationCredential, envelope, logger)
  await postEnvelope(url, apiKey, envelope, logger, 'inbound WhatsApp message')
}

export type ForwardDelegatedInboundMessageParams = Omit<ForwardInboundMessageParams, 'phone'>

const DELEGATED_FORWARD_ATTEMPTS = 2

/**
 * Forwarder for a conversation delegated to Darwin (`handoffOwner = darwin`, FOU-1287).
 * Here Darwin (with darwin-conversation) is the ONLY recipient of the message (the bot never sees it), so unlike the
 * best-effort forwarders it does not consult the Statsig gate and retries once. A message
 * that still cannot be delivered is logged with its wamid. Never throws.
 */
export async function forwardDelegatedInboundMessage(params: ForwardDelegatedInboundMessageParams): Promise<void> {
  const { url, apiKey, conversationCredential, message, value, contact, logger } = params

  if (!url || !apiKey) {
    logger
      .forBot()
      .error(`Delegated inbound WhatsApp message ${message.id} was NOT forwarded to Darwin: forwarding secrets missing`)
    return
  }

  let errMsg = 'Unknown error thrown'
  try {
    const envelope = buildInboundEnvelope(message, value, contact, logger)
    await publishIfEnabled(message.from, conversationCredential, envelope, logger)
    for (let attempt = 1; attempt <= DELEGATED_FORWARD_ATTEMPTS; attempt++) {
      try {
        await sendEnvelope(url, apiKey, envelope)
        return
      } catch (thrown: unknown) {
        errMsg = thrown instanceof Error ? thrown.message : errMsg
      }
    }
  } catch (thrown: unknown) {
    errMsg = thrown instanceof Error ? thrown.message : errMsg
  }
  logger
    .forBot()
    .error(`Delegated inbound WhatsApp message ${message.id} was NOT forwarded to Darwin after retry: ${errMsg}`)
}

export type ForwardOutboundMessageParams = ConversationForwardingParams & {
  url: string | undefined
  apiKey: string | undefined
  phone: string
  echo: WhatsAppEchoMessage
  value: WhatsAppMessageEchoValue
  logger: bp.Logger
}

/**
 * Best-effort forwarder for outbound (echo) messages. Same gating as the inbound forwarder.
 */
export async function forwardOutboundMessage(params: ForwardOutboundMessageParams): Promise<void> {
  const { url, apiKey, conversationCredential, phone, echo, value, logger } = params

  if (!url || !apiKey) {
    return
  }

  if (!(await isInboundForwardingEnabled(phone, logger))) {
    return
  }

  const envelope = buildOutboundEnvelope(echo, value, logger)
  await publishIfEnabled(phone, conversationCredential, envelope, logger)
  await postEnvelope(url, apiKey, envelope, logger, 'outbound WhatsApp message')
}

export type ForwardSentMessageParams = SentMessageParams &
  ConversationForwardingParams & {
    url: string | undefined
    apiKey: string | undefined
  }

/**
 * Best-effort forwarder for messages just sent through the Cloud API. Same gating as the
 * other forwarders. Cloud API sends never generate `smb_message_echoes` webhooks (echoes
 * only cover WhatsApp Business App coexistence), so this is the only path that gets
 * bot-sent messages to Darwin.
 *
 * This runs inside the message SEND path (channel + proactive actions) — unlike the
 * webhook forwarders there is no upstream try/catch protecting user-facing delivery,
 * so the whole body is wrapped: it must never throw and never reject.
 */
export async function forwardSentMessage(params: ForwardSentMessageParams): Promise<void> {
  const { url, apiKey, conversationCredential, recipientPhone, recipientBsuid, logger } = params

  try {
    if (!url || !apiKey) {
      return
    }

    // The gate rules are keyed by the bare wa_id format the inbound path has always
    // used ('5511999999999'); the send path holds '+'-prefixed E.164 — normalize so
    // the same user matches the same gate rule on both directions.
    const gateKey = normalizePhone(recipientPhone) ?? recipientBsuid
    if (!gateKey) {
      return
    }

    if (!(await isInboundForwardingEnabled(gateKey, logger))) {
      return
    }

    const envelope = buildSentMessageEnvelope(params)
    await publishIfEnabled(gateKey, conversationCredential, envelope, logger)
    await postEnvelope(url, apiKey, envelope, logger, 'sent WhatsApp message')
  } catch (thrown: unknown) {
    const errMsg = thrown instanceof Error ? thrown.message : 'Unknown error thrown'
    logger.forBot().error(`Failed to forward sent WhatsApp message to Darwin: ${errMsg}`)
  }
}

export type ForwardStatusParams = ConversationForwardingParams & {
  url: string | undefined
  apiKey: string | undefined
  phone: string
  status: WhatsAppStatusValue
  metadata: { phone_number_id: string; display_phone_number: string }
  logger: bp.Logger
}

/**
 * Best-effort forwarder for delivery status events. Same gating as the inbound forwarder.
 */
export async function forwardStatus(params: ForwardStatusParams): Promise<void> {
  const { url, apiKey, conversationCredential, phone, status, metadata, logger } = params

  if (!url || !apiKey) {
    return
  }

  if (!(await isInboundForwardingEnabled(phone, logger))) {
    return
  }

  const envelope = buildStatusEnvelope(status, metadata, logger)
  await publishIfEnabled(phone, conversationCredential, envelope, logger)
  await postEnvelope(url, apiKey, envelope, logger, 'WhatsApp delivery status')
}
