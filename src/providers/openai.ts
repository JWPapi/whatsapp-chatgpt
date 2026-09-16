import fs from 'fs'
import os from 'os'
import path from 'path'
import { randomUUID } from 'crypto'
import OpenAI from 'openai'
import { APICallError, RetryError, transcribe } from 'ai'
import { createGateway } from '@ai-sdk/gateway'
import * as cli from '../cli/ui.js'
import type { TranscriptionResult } from '../types.js'

// Lazy-initialized OpenAI client
let openaiClient: OpenAI | null = null
const CONNECTION_FAILURE_LIMIT = 3
const RESTART_DELAY_MS = 10_000
let consecutiveConnectionFailures = 0
let restartTimer: ReturnType<typeof setTimeout> | null = null

function isConnectionFailure(error: unknown): boolean {
  if (error instanceof OpenAI.APIConnectionError) return true
  if (RetryError.isInstance(error)) return isConnectionFailure(error.lastError)
  if (APICallError.isInstance(error)) return error.statusCode == null
  return error instanceof Error && error.name === 'TimeoutError'
}

function trackTranscriptionFailure(error: unknown): void {
  // Count failed requests after the SDK has exhausted its own retries.
  // APIConnectionTimeoutError also inherits from APIConnectionError.
  if (!isConnectionFailure(error)) {
    consecutiveConnectionFailures = 0
    return
  }

  consecutiveConnectionFailures += 1
  cli.print(
    `[OpenAI] Consecutive connection failures: ${consecutiveConnectionFailures}/${CONNECTION_FAILURE_LIMIT}`,
  )

  if (consecutiveConnectionFailures >= CONNECTION_FAILURE_LIMIT && !restartTimer) {
    cli.print('[OpenAI] Repeated connection failures; exiting in 10 seconds for supervisor restart')
    // Bound the wait even if sending the failure reply hangs. Once scheduled,
    // a concurrent request cannot cancel recovery of this unhealthy process.
    restartTimer = setTimeout(() => process.exit(1), RESTART_DELAY_MS)
  }
}

function getClient(): OpenAI {
  if (!openaiClient) {
    openaiClient = new OpenAI()
    cli.print('[OpenAI] Client initialized')
  }
  return openaiClient
}

/**
 * Use Vercel AI Gateway when configured, otherwise direct OpenAI Whisper.
 */
export async function transcribeOpenAI(audioBuffer: Buffer): Promise<TranscriptionResult> {
  const tempdir = os.tmpdir()
  const oggPath = path.join(tempdir, randomUUID() + '.ogg')

  try {
    if (process.env.AI_GATEWAY_API_KEY) {
      const gateway = createGateway({ apiKey: process.env.AI_GATEWAY_API_KEY })
      const result = await transcribe({
        model: gateway.transcriptionModel('openai/whisper-1'),
        audio: audioBuffer,
        maxRetries: 2,
        abortSignal: AbortSignal.timeout(120_000),
      })
      consecutiveConnectionFailures = 0
      return { text: result.text }
    }

    fs.writeFileSync(oggPath, audioBuffer)
    const client = getClient()
    const transcription = await client.audio.transcriptions.create({
      file: fs.createReadStream(oggPath),
      model: 'whisper-1',
    })

    consecutiveConnectionFailures = 0
    return {
      text: transcription.text,
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    const provider = process.env.AI_GATEWAY_API_KEY ? 'Vercel AI Gateway' : 'OpenAI'
    cli.print(`[${provider}] Whisper transcription failed: ${errorMessage}`)
    trackTranscriptionFailure(error)
    return {
      text: '',
      error: errorMessage || 'Unknown transcription error',
    }
  } finally {
    try {
      fs.rmSync(oggPath, { force: true })
    } catch (error) {
      console.error('[OpenAI] Failed to remove temporary audio:', error)
    }
  }
}
