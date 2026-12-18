import axios from 'axios'
import { createSign } from 'node:crypto'
import https from 'node:https'
import { repeat } from '../repeat'
import type { DarwinEnvelope } from './darwin-inbound-forwarding'
import * as bp from '.botpress'

// Regional endpoint kept from when messages were published with an ordering key.
const PUBSUB_REGION = 'us-central1'
const PUBSUB_BASE_URL = `https://${PUBSUB_REGION}-pubsub.googleapis.com/v1`
const PUBSUB_AUDIENCE = 'https://pubsub.googleapis.com/'
const MESSAGES_TOPIC = 'conversation-whatsapp-inbound-event'
const STATUS_TOPIC = 'conversation-whatsapp-delivery-status'
const EXECUTION_TENANT = 'PROD'
const TOKEN_LIFETIME_SECONDS = 3600
const MAX_ATTEMPTS = 3
// 3 attempts × 800 ms + 200 ms + 400 ms of backoff = the 3 s total publishing deadline.
const ATTEMPT_TIMEOUT_MS = 800
const FIRST_BACKOFF_MS = 200
// The default Node agent drops an idle connection after 5 s; Google closes it at 240 s.
const IDLE_CONNECTION_MS = 60_000
const pubSubAgent = new https.Agent({ keepAlive: true, timeout: IDLE_CONNECTION_MS })

type ForwardedEvent = DarwinEnvelope['events'][number]

type PublisherKey = {
  project_id: string
  client_email: string
  private_key: string
  private_key_id: string
}

type AttemptFailure = {
  reason: string
  retryable: boolean
}

type PubSubMessage = {
  data: string
  attributes: Record<string, string>
}

const REQUIRED_KEY_FIELDS = ['project_id', 'client_email', 'private_key', 'private_key_id'] as const

export type PublishToConversationParams = {
  credential: string | undefined
  envelope: DarwinEnvelope
  logger: bp.Logger
}

/**
 * Best-effort publish of a Darwin envelope to the darwin-conversation topics: messages to the
 * messages topic, statuses to the status topic. Never throws. Without the
 * credential publishing is turned off silently; an unusable credential or a publish that still
 * fails after the retries is logged with the wamids and the reason.
 */
export async function publishToConversation(params: PublishToConversationParams): Promise<void> {
  const { credential, envelope, logger } = params
  if (!credential) {
    return
  }

  try {
    await publishEnvelope(credential, envelope, logger)
  } catch (thrown: unknown) {
    logFailure(logger, envelope.events, thrown instanceof Error ? thrown.message : 'Unknown error thrown')
  }
}

async function publishEnvelope(credential: string, envelope: DarwinEnvelope, logger: bp.Logger): Promise<void> {
  const parsed = parsePublisherKey(credential)
  if (typeof parsed === 'string') {
    logFailure(logger, envelope.events, parsed)
    return
  }

  const receivedAt = new Date().toISOString()
  const messages = envelope.events.filter((event) => !isStatus(event))
  const statuses = envelope.events.filter(isStatus)
  await Promise.all([
    publishToTopic(parsed, MESSAGES_TOPIC, messages, envelope.bot, receivedAt, logger),
    publishToTopic(parsed, STATUS_TOPIC, statuses, envelope.bot, receivedAt, logger),
  ])
}

function isStatus(event: ForwardedEvent): boolean {
  return 'kind' in event && event.kind === 'status'
}

function parsePublisherKey(credential: string): PublisherKey | string {
  let raw: unknown
  try {
    raw = JSON.parse(credential)
  } catch {
    return 'darwin-conversation publisher credential is not valid JSON'
  }
  if (typeof raw !== 'object' || raw === null) {
    return 'darwin-conversation publisher credential is not valid JSON'
  }
  const fields = raw as Record<string, unknown>
  const missing = REQUIRED_KEY_FIELDS.find((field) => typeof fields[field] !== 'string' || fields[field] === '')
  if (missing) {
    return `darwin-conversation publisher credential has no ${missing}`
  }
  return fields as PublisherKey
}

async function publishToTopic(
  key: PublisherKey,
  topic: string,
  events: ForwardedEvent[],
  bot: DarwinEnvelope['bot'],
  receivedAt: string,
  logger: bp.Logger
): Promise<void> {
  if (events.length === 0) {
    return
  }

  const url = `${PUBSUB_BASE_URL}/projects/${key.project_id}/topics/${topic}:publish`
  const body = { messages: events.map((event) => toPubSubMessage(event, bot, receivedAt)) }

  const failure = await repeat<AttemptFailure | undefined>(
    async () => {
      const attemptFailure = await attemptPublish(url, body, key)
      return { repeat: attemptFailure?.retryable ?? false, result: attemptFailure }
    },
    { maxIterations: MAX_ATTEMPTS, backoff: (iteration) => FIRST_BACKOFF_MS * 2 ** (iteration - 1) }
  )

  if (failure !== undefined) {
    logFailure(logger, events, `${failure.reason} (topic ${topic})`)
  }
}

function toPubSubMessage(event: ForwardedEvent, bot: DarwinEnvelope['bot'], receivedAt: string): PubSubMessage {
  // No ordering key: the subscription no longer orders, and a key idle for minutes slows the publish.
  return {
    data: Buffer.from(JSON.stringify({ event, bot })).toString('base64'),
    attributes: {
      executionTenantId: EXECUTION_TENANT,
      kind: isStatus(event) ? 'status' : 'message',
      wamid: event.wamid,
      receivedAt,
    },
  }
}

/**
 * Opens the Pub/Sub connection ahead of a publish, which then skips the ~150 ms handshake.
 * Unauthenticated request (Google answers 404); nothing is published. Never throws.
 */
export function openConversationConnection(): void {
  const request = https.get(PUBSUB_BASE_URL, { agent: pubSubAgent }, (response) => response.resume())
  request.on('error', () => {})
  request.setTimeout(ATTEMPT_TIMEOUT_MS, () => request.destroy())
}

/**
 * One publish attempt, signing included, bounded by ATTEMPT_TIMEOUT_MS. Returns the failure, if any.
 * A kept connection the server already closed is retried at once on a new one, inside the same time
 * bound: waiting does not help there, and the request never reached Pub/Sub.
 */
async function attemptPublish(url: string, body: unknown, key: PublisherKey): Promise<AttemptFailure | undefined> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ATTEMPT_TIMEOUT_MS)
  const send = () =>
    axios.post(url, body, {
      headers: {
        Authorization: `Bearer ${signAccessToken(key)}`,
        'Content-Type': 'application/json',
      },
      signal: controller.signal,
      httpsAgent: pubSubAgent,
      // Without redirects axios exposes Node's own request, whose `reusedSocket` isDeadKeptConnection reads.
      maxRedirects: 0,
    })
  try {
    await send().catch((thrown: unknown) => {
      if (!isDeadKeptConnection(thrown)) {
        throw thrown
      }
      return send()
    })
    return undefined
  } catch (thrown: unknown) {
    if (controller.signal.aborted) {
      return { reason: `timed out after ${ATTEMPT_TIMEOUT_MS} ms`, retryable: true }
    }
    const status = httpStatusOf(thrown)
    const reason = thrown instanceof Error ? thrown.message : 'Unknown error thrown'
    // A rejected key, audience or topic fails the same way on every attempt.
    const permanent = status !== undefined && status >= 400 && status < 500 && status !== 429
    return { reason, retryable: !permanent }
  } finally {
    clearTimeout(timer)
  }
}

/** Self-signed service account JWT, accepted by Google APIs as a bearer token without an OAuth exchange. */
function signAccessToken(key: PublisherKey): string {
  const issuedAt = Math.floor(Date.now() / 1000)
  const header = { alg: 'RS256', typ: 'JWT', kid: key.private_key_id }
  const claims = {
    iss: key.client_email,
    sub: key.client_email,
    aud: PUBSUB_AUDIENCE,
    iat: issuedAt,
    exp: issuedAt + TOKEN_LIFETIME_SECONDS,
  }
  const unsigned = `${toBase64Url(header)}.${toBase64Url(claims)}`
  const signature = createSign('RSA-SHA256').update(unsigned).sign(key.private_key, 'base64url')
  return `${unsigned}.${signature}`
}

/** Node's keep-alive race: the agent handed out a pooled connection that the server had already closed. */
function isDeadKeptConnection(thrown: unknown): boolean {
  if (typeof thrown !== 'object' || thrown === null) {
    return false
  }
  const { code, request } = thrown as { code?: unknown; request?: { reusedSocket?: unknown } }
  return request?.reusedSocket === true && (code === 'ECONNRESET' || code === 'EPIPE')
}

function httpStatusOf(thrown: unknown): number | undefined {
  if (typeof thrown !== 'object' || thrown === null || !('response' in thrown)) {
    return undefined
  }
  const { response } = thrown as { response?: { status?: unknown } }
  return typeof response?.status === 'number' ? response.status : undefined
}

function toBase64Url(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

function logFailure(logger: bp.Logger, events: ForwardedEvent[], reason: string): void {
  const wamids = events.map((event) => event.wamid).join(', ')
  logger.forBot().error(`Failed to publish WhatsApp event(s) ${wamids} to darwin-conversation: ${reason}`)
}
