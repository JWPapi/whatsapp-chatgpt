import process from 'process'
import dotenv from 'dotenv'
import type { Config } from './types.js'

dotenv.config({ override: true })

function getEnvBooleanWithDefault(key: string, defaultValue: boolean): boolean {
  const envValue = process.env[key]?.toLowerCase()
  if (envValue == undefined || envValue == '') {
    return defaultValue
  }
  return envValue == 'true'
}

const config: Config = {
  groupchatsEnabled: getEnvBooleanWithDefault('GROUPCHATS_ENABLED', false),

  // Any value other than 'disabled' enables Whisper transcription.
  transcriptionMode: process.env.TRANSCRIPTION_MODE,
}

export default config
