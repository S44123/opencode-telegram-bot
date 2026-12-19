import fs from "node:fs"
import path from "node:path"

export interface ModelPreference {
  id: string
  providerID: string
}

export interface ChatPreferences {
  model?: ModelPreference
  agent?: string
}

interface StateFile {
  version: 1
  chats: Record<string, string>
  prefs: Record<string, ChatPreferences>
}

function sanitizePrefs(raw: unknown): Record<string, ChatPreferences> {
  const result: Record<string, ChatPreferences> = {}
  if (!raw || typeof raw !== "object") return result
  for (const [chatId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue
    const source = value as { model?: unknown; agent?: unknown }
    const prefs: ChatPreferences = {}
    if (source.model && typeof source.model === "object") {
      const model = source.model as { id?: unknown; providerID?: unknown }
      if (typeof model.id === "string" && model.id && typeof model.providerID === "string" && model.providerID) {
        prefs.model = { id: model.id, providerID: model.providerID }
      }
    }
    if (typeof source.agent === "string" && source.agent) prefs.agent = source.agent
    if (prefs.model || prefs.agent) result[chatId] = prefs
  }
  return result
}

export class ChatStateStore {
  private readonly file: string
  private data: StateFile

  constructor(file: string) {
    this.file = file
    this.data = this.load()
  }

  private load(): StateFile {
    const empty: StateFile = { version: 1, chats: {}, prefs: {} }
    try {
      if (!fs.existsSync(this.file)) return empty
      const parsed: unknown = JSON.parse(fs.readFileSync(this.file, "utf8"))
      if (
        parsed &&
        typeof parsed === "object" &&
        (parsed as { version?: unknown }).version === 1 &&
        (parsed as { chats?: unknown }).chats &&
        typeof (parsed as { chats?: unknown }).chats === "object"
      ) {
        const chats: Record<string, string> = {}
        for (const [chatId, sessionId] of Object.entries(
          (parsed as { chats: Record<string, unknown> }).chats,
        )) {
          if (typeof sessionId === "string" && sessionId.length > 0) chats[chatId] = sessionId
        }
        return {
          version: 1,
          chats,
          prefs: sanitizePrefs((parsed as { prefs?: unknown }).prefs),
        }
      }
      console.warn(`[state] Unrecognized state file format: ${this.file}; starting empty`)
    } catch (err) {
      console.warn(`[state] Could not read ${this.file}: ${(err as Error).message}`)
    }
    return empty
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      const tmp = `${this.file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 })
      fs.renameSync(tmp, this.file)
    } catch (err) {
      console.error(`[state] Failed to save ${this.file}: ${(err as Error).message}`)
    }
  }

  getSession(chatId: number): string | undefined {
    return this.data.chats[String(chatId)]
  }

  setSession(chatId: number, sessionId: string): void {
    this.data.chats[String(chatId)] = sessionId
    this.save()
  }

  /** Remove the chat -> session mapping; preferences are kept. */
  clearSession(chatId: number): void {
    const key = String(chatId)
    if (!(key in this.data.chats)) return
    delete this.data.chats[key]
    this.save()
  }

  getPrefs(chatId: number): ChatPreferences {
    const prefs = this.data.prefs[String(chatId)]
    if (!prefs) return {}
    return {
      ...(prefs.model ? { model: { ...prefs.model } } : {}),
      ...(prefs.agent ? { agent: prefs.agent } : {}),
    }
  }

  setModelPref(chatId: number, model: ModelPreference | undefined): void {
    const key = String(chatId)
    const current = this.data.prefs[key] ?? {}
    if (model) current.model = { ...model }
    else delete current.model
    this.writePrefs(key, current)
  }

  setAgentPref(chatId: number, agent: string | undefined): void {
    const key = String(chatId)
    const current = this.data.prefs[key] ?? {}
    if (agent) current.agent = agent
    else delete current.agent
    this.writePrefs(key, current)
  }

  clearPrefs(chatId: number): void {
    const key = String(chatId)
    if (!(key in this.data.prefs)) return
    delete this.data.prefs[key]
    this.save()
  }

  private writePrefs(key: string, prefs: ChatPreferences): void {
    if (prefs.model || prefs.agent) this.data.prefs[key] = prefs
    else delete this.data.prefs[key]
    this.save()
  }

  chatForSession(sessionId: string): number | undefined {
    for (const [chatId, sid] of Object.entries(this.data.chats)) {
      if (sid === sessionId) {
        const numeric = Number(chatId)
        return Number.isSafeInteger(numeric) ? numeric : undefined
      }
    }
    return undefined
  }

  entries(): Array<[number, string]> {
    return Object.entries(this.data.chats)
      .map(([chatId, sessionId]) => [Number(chatId), sessionId] as [number, string])
      .filter(([chatId]) => Number.isSafeInteger(chatId))
  }
}
