import type { Message } from './types.js'

// WhatsApp message size limit
export const WHATSAPP_MAX_LENGTH = 4000

/**
 * Split long messages into chunks that fit WhatsApp's size limit.
 * Tries to split on paragraph breaks, line breaks, or spaces for readability.
 */
export function chunkMessage(text: string, maxLength: number = WHATSAPP_MAX_LENGTH): string[] {
  if (text.length <= maxLength) {
    return [text]
  }

  const chunks: string[] = []
  let remaining = text

  while (remaining.length > 0) {
    if (remaining.length <= maxLength) {
      chunks.push(remaining)
      break
    }

    // Try to split at paragraph break, then line break, then space
    let splitIndex = remaining.lastIndexOf('\n\n', maxLength)
    if (splitIndex === -1 || splitIndex < maxLength / 2) {
      splitIndex = remaining.lastIndexOf('\n', maxLength)
    }
    if (splitIndex === -1 || splitIndex < maxLength / 2) {
      splitIndex = remaining.lastIndexOf(' ', maxLength)
    }
    if (splitIndex === -1 || splitIndex < maxLength / 2) {
      splitIndex = maxLength
    }

    chunks.push(remaining.substring(0, splitIndex).trim())
    remaining = remaining.substring(splitIndex).trim()
  }

  return chunks
}

interface ReplyOptions {
  sendSeen?: boolean
}

export const safeReply = async (
  message: Message,
  content: string,
  chatId?: string,
  options: ReplyOptions = { sendSeen: false },
): Promise<Message | undefined> => {
  try {
    return await message.reply(content, chatId, options)
  } catch (error) {
    const err = error as Error
    if (err.message?.includes('markedUnread') || err.message?.includes('undefined')) {
      console.error('[SafeReply] WhatsApp internal error, attempting fallback send:', err.message)
      try {
        const chat = await message.getChat()
        return await chat.sendMessage(content)
      } catch (fallbackError) {
        const fallbackErr = fallbackError as Error
        console.error('[SafeReply] Fallback send also failed:', fallbackErr.message)
        throw fallbackError
      }
    }
    throw error
  }
}
