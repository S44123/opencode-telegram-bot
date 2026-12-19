import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

export interface Config {
  /** Telegram bot token (BOT_TOKEN, or legacy TELEGRAM_BOT_TOKEN). */
  botToken: string
  /** When set, connect to this OpenCode server instead of the local service. */
  opencodeUrl?: string
  opencodeUsername: string
  opencodePassword?: string
  /** Directory used as the OpenCode session location. */
  directory: string
  /** Telegram user IDs allowed to use the bot. Empty means everyone (with a startup warning). */
  allowedUserIds: Set<number>
  /** JSON file where chat -> OpenCode session mappings are persisted. */
  stateFile: string
  /** Maximum number of messages waiting behind the active request in one chat. */
  maxQueue: number
  /** Send final answers as Telegram-flavoured HTML converted from Markdown. */
  markdown: boolean
  /** Live-edit a preview message while the answer streams in. */
  streamPreviews: boolean
  /** Optional custom Telegram Bot API root (self-hosted Bot API server or test mock). */
  telegramApiRoot?: string
}

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function firstNonEmpty(env: NodeJS.ProcessEnv, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = env[name]?.trim()
    if (value) return value
  }
  return undefined
}

function parseIds(raw: string | undefined): Set<number> {
  const ids = new Set<number>()
  for (const part of (raw ?? "").split(/[,\s]+/)) {
    if (!part) continue
    const value = Number(part)
    if (Number.isSafeInteger(value) && value !== 0) ids.add(value)
    else console.warn(`[config] Ignoring invalid Telegram user id: ${part}`)
  }
  return ids
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback
  return !["0", "false", "off", "no", "disabled", "plain"].includes(raw.trim().toLowerCase())
}

function expandHome(value: string): string {
  if (value === "~") return os.homedir()
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2))
  return value
}

function normalizeUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`
  return withScheme.replace(/\/+$/, "")
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const botToken = firstNonEmpty(env, "BOT_TOKEN", "TELEGRAM_BOT_TOKEN")
  if (!botToken) {
    throw new Error(
      "BOT_TOKEN is missing. Copy .env.example to .env and put your @BotFather token in BOT_TOKEN.",
    )
  }

  const directoryRaw =
    firstNonEmpty(env, "OPENCODE_DIRECTORY", "OPENCODE_WORKDIR") ?? os.homedir()
  const directory = path.resolve(expandHome(directoryRaw))

  const stateRaw = firstNonEmpty(env, "STATE_FILE")
  const dataDirRaw = firstNonEmpty(env, "DATA_DIR")
  const dataDir = dataDirRaw
    ? path.resolve(expandHome(dataDirRaw))
    : path.join(projectRoot, "data")
  const stateFile = stateRaw ? path.resolve(expandHome(stateRaw)) : path.join(dataDir, "state.json")

  const opencodeUrl = normalizeUrl(firstNonEmpty(env, "OPENCODE_URL"))
  const telegramApiRoot = normalizeUrl(firstNonEmpty(env, "TELEGRAM_API_ROOT"))
  const opencodeUsername = firstNonEmpty(env, "OPENCODE_SERVER_USERNAME") ?? "opencode"
  const opencodePassword = firstNonEmpty(env, "OPENCODE_SERVER_PASSWORD", "OPENCODE_PASSWORD")
  const allowedRaw = firstNonEmpty(env, "ALLOWED_TELEGRAM_IDS", "ALLOWED_TELEGRAM_USERS")

  return {
    botToken,
    ...(opencodeUrl ? { opencodeUrl } : {}),
    opencodeUsername,
    ...(opencodePassword ? { opencodePassword } : {}),
    directory,
    allowedUserIds: parseIds(allowedRaw),
    stateFile,
    maxQueue: parsePositiveInt(firstNonEmpty(env, "MAX_QUEUE"), 10),
    markdown: parseBool(firstNonEmpty(env, "TELEGRAM_MARKDOWN"), true),
    streamPreviews: parseBool(firstNonEmpty(env, "STREAM_PREVIEWS"), true),
    ...(telegramApiRoot ? { telegramApiRoot } : {}),
  }
}
