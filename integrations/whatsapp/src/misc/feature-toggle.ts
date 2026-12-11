import * as bp from '.botpress'
import { isGateEnabled } from './statsig'

export const INBOUND_FORWARDING_GATE = 'botpress-whatsapp-events-forwarding'
export const CONVERSATION_FORWARDING_GATE = 'botpress-whatsapp-conversation-forwarding'

export async function isInboundForwardingEnabled(phone: string, logger: bp.Logger): Promise<boolean> {
  return isGateEnabled(INBOUND_FORWARDING_GATE, phone, logger)
}

/** Narrows darwin-conversation publishing within what the Darwin forwarding gate already lets through. */
export async function isConversationForwardingEnabled(identifier: string, logger: bp.Logger): Promise<boolean> {
  return isGateEnabled(CONVERSATION_FORWARDING_GATE, identifier, logger)
}
