import type { Message, Client } from 'whatsapp-web.js'

export type { Message, Client }

export interface Config {
  groupchatsEnabled: boolean
  transcriptionMode: string | undefined
}

export interface TranscriptionResult {
  text: string
  language?: string
  error?: string
}
