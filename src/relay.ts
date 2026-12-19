import crypto from "node:crypto"
import fs from "node:fs"
import { Bot, GrammyError, HttpError, InlineKeyboard, type Context } from "grammy"
import type {
  AgentInfo,
  ModelInfo,
  OpenCodeClient,
  OpenCodeEvent,
  SessionCreateInput,
  SessionInfo,
} from "@opencode/client"
import type { Config } from "./config.ts"
import type { ChatStateStore, ModelPreference } from "./state.ts"
import {
  composePreview,
  escapeHtml,
  htmlToPlainText,
  markdownToTelegramHtml,
  splitHtml,
  splitText,
  TELEGRAM_LIMIT,
} from "./format.ts"
import { errorMessage } from "./opencode.ts"
import {
  DENIED_TEXT,
  TEXT_ONLY_TEXT,
  UNKNOWN_COMMAND_TEXT,
  formatDuration,
  queueFullText,
  queuedText,
  welcomeText,
} from "./texts.ts"

const PLACEHOLDER_TEXT = "⏳ جارٍ التفكير…"
const PREVIEW_THROTTLE_MS = 1100
const PREVIEW_LIMIT = 3900
const POLL_AFTER_MS = 5_000
const POLL_INTERVAL_MS = 2_200
const RUN_HARD_TIMEOUT_MS = 20 * 60_000
const PENDING_PERMISSION_TTL_MS = 30 * 60_000
const TYPING_INTERVAL_MS = 4_500
const PERMISSION_PREFIX = "perm"
const HTML_OPTS = {
  parse_mode: "HTML" as const,
  link_preview_options: { is_disabled: true as const },
}

/** Extracts the text following a command (`/model foo` -> `foo`). */
function commandArg(match: string | RegExpMatchArray | undefined): string {
  return (typeof match === "string" ? match : (match?.[0] ?? "")).trim()
}

function isDefaultQuery(query: string): boolean {
  const normalized = query.trim().toLowerCase()
  return normalized === "default" || normalized === "افتراضي" || normalized === "الافتراضي"
}

function modelKey(model: { providerID: string; id: string }): string {
  return `${model.providerID}/${model.id}`
}

/** Preferred free models, in order, used when no free preference is saved. */
const FREE_MODEL_PRIORITY = [
  "big-pickle",
  "deepseek-v4.1-flash-free",
  "muse-ember-1.1-free",
  "flint-v1.1-free",
  "hy4-flash-free",
  "mimo-v2.6-flash-free",
  "iceman-free",
  "nemotron-3.5-lightning-free",
  "nemotron-3.5-super-vl-free",
  "subq-savant-1.4-free",
]

function isFreeModelRef(ref: { id: string }): boolean {
  const id = ref.id.toLowerCase()
  return id.includes("free") || id === "big-pickle"
}

function isFreeModel(model: ModelInfo): boolean {
  if (isFreeModelRef(model)) return true
  const costs = Array.isArray(model.cost) ? model.cost : []
  return (
    costs.length > 0 &&
    costs.every(
      (c) =>
        Number(c.input) === 0 &&
        Number(c.output) === 0 &&
        Number(c.cache?.read ?? 0) === 0 &&
        Number(c.cache?.write ?? 0) === 0,
    )
  )
}

type TerminalOutcome = "succeeded" | "failed" | "interrupted"
type PermissionDecision = "once" | "always" | "reject"

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function shorten(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, Math.max(0, max - 1))}…` : flat
}

function isSessionNotFound(err: unknown): boolean {
  return /session not found|sessionnotfound|unknown session/i.test(errorMessage(err))
}

function isParseError(err: unknown): boolean {
  return (
    err instanceof GrammyError &&
    /can't parse entities|can't find end|unsupported start tag|entity/i.test(err.description)
  )
}

function isNotModified(err: unknown): boolean {
  return err instanceof GrammyError && /message is not modified/i.test(err.description)
}

function isMessageGone(err: unknown): boolean {
  return (
    err instanceof GrammyError &&
    /message to edit not found|message can't be edited|message_id_invalid|message not found|chat not found|bot was blocked|user is deactivated/i.test(
      err.description,
    )
  )
}

function friendlyError(err: unknown): string {
  const raw = errorMessage(err).trim()
  if (!raw) return "خطأ غير معروف"
  if (/fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|socket|network error|Unable to connect/i.test(raw)) {
    return `تعذّر الاتصال بخادم OpenCode (${shorten(raw, 160)})`
  }
  return shorten(raw, 500)
}

/** Infers a short Arabic activity hint from a tool call (the event carries input only). */
function toolHintFromInput(input: unknown): string {
  const record = input && typeof input === "object" ? (input as Record<string, unknown>) : {}
  const pick = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const value = record[key]
      if (typeof value === "string" && value.trim()) return value
    }
    return undefined
  }
  const command = pick("command", "cmd")
  if (command) return `🔧 تنفيذ أمر: ${shorten(command, 70)}`
  const file = pick("filePath", "file_path", "path", "pattern", "url", "query")
  if (file) return `🔧 استخدام أداة: ${shorten(file, 70)}`
  return "🔧 جارٍ تنفيذ أداة…"
}

function decisionStatus(decision: PermissionDecision): string {
  if (decision === "once") return "✅ تم السماح مرة واحدة."
  if (decision === "always") return "✅ تم السماح دائمًا."
  return "❌ تم الرفض."
}

function decisionLabel(decision: PermissionDecision): string {
  if (decision === "once") return "مسموح مرة واحدة"
  if (decision === "always") return "مسموح دائمًا"
  return "مرفوض"
}

interface RunSegment {
  key: string
  text: string
  ended: boolean
}

interface RunTerminal {
  outcome: TerminalOutcome
  error?: string
  reason?: string
  /** True for session.execution.* events, false when derived from session.idle or local state. */
  authoritative: boolean
  at: number
}

interface ActiveRun {
  chatId: number
  promptText: string
  sessionId?: string
  promptId?: string
  startedAt: number
  promptSentAt?: number
  lastEventAt: number
  lastCheckAt: number
  segments: RunSegment[]
  toolHint?: string
  statusHint?: string
  terminal?: RunTerminal
  terminalAt?: number
  forceTimer?: NodeJS.Timeout
  previewMessageId?: number
  previewText?: string
  lastPreviewAt: number
  previewTimer?: NodeJS.Timeout
  previewBusy: boolean
  typingTimer?: NodeJS.Timeout
  finalizing: boolean
  finalized: boolean
  stopRequested: boolean
  interruptedByUser: boolean
  idleChecks: number
  lastObservedText: string
}

interface QueuedPrompt {
  ticket: number
  chatId: number
  text: string
  noticeChatId?: number
  noticeMessageId?: number
}

interface ChatRuntime {
  chatId: number
  run: ActiveRun | null
  queue: QueuedPrompt[]
}

interface PendingPermission {
  key: string
  sessionID: string
  requestID: string
  chatId: number
  messageId?: number
  createdAt: number
  resolved: boolean
  resolvedBy?: "callback" | "external" | "expired"
  decision?: PermissionDecision
  baseText: string
}

interface RunSnapshot {
  anchored: boolean
  text: string
  idle?: { outcome: TerminalOutcome; error?: string }
  errors: string[]
}

interface FinalAnswer {
  text: string
  outcome: TerminalOutcome
  error?: string
  reason?: string
}

type SubmitResult =
  | { kind: "started"; ticket: number }
  | { kind: "queued"; ticket: number; position: number }
  | { kind: "full"; limit: number }

export interface RelayOptions {
  config: Config
  client: OpenCodeClient
  state: ChatStateStore
  baseUrl: string
  serverVersion?: string
}

export class TelegramRelay {
  readonly config: Config
  readonly client: OpenCodeClient
  readonly state: ChatStateStore
  readonly bot: Bot
  readonly baseUrl: string
  serverVersion?: string

  private readonly runtimes = new Map<number, ChatRuntime>()
  private readonly activeRuns = new Map<number, ActiveRun>()
  private readonly pendingByKey = new Map<string, PendingPermission>()
  private readonly pendingByRequest = new Map<string, PendingPermission>()
  private readonly tickets = new Map<number, QueuedPrompt>()
  private ticketSeq = 0
  private connection: "connecting" | "connected" | "disconnected" = "connecting"
  private watchdog?: NodeJS.Timeout
  private shuttingDown = false

  constructor(options: RelayOptions) {
    this.config = options.config
    this.client = options.client
    this.state = options.state
    this.baseUrl = options.baseUrl
    this.serverVersion = options.serverVersion
    this.bot = new Bot(
      options.config.botToken,
      options.config.telegramApiRoot
        ? { client: { apiRoot: options.config.telegramApiRoot } }
        : undefined,
    )
    this.registerHandlers()
    this.bot.catch((err) => {
      const cause = err.error
      if (cause instanceof GrammyError) {
        console.error(`[bot] Telegram API error in ${cause.method}: ${cause.description} (${cause.error_code})`)
      } else if (cause instanceof HttpError) {
        console.error(`[bot] Telegram network error: ${errorMessage(cause)}`)
      } else {
        console.error(`[bot] handler error: ${errorMessage(cause)}`)
      }
    })
  }

  // ---------------------------------------------------------------- lifecycle

  /** Initializes the bot, publishes the command menu and prepares the event stream. */
  async init(): Promise<void> {
    await this.bot.init()
    try {
      await this.bot.api.setMyCommands([
        { command: "start", description: "بدء الاستخدام" },
        { command: "help", description: "المساعدة والأوامر" },
        { command: "new", description: "محادثة جديدة" },
        { command: "stop", description: "إيقاف التنفيذ الحالي" },
        { command: "status", description: "حالة الاتصال والجلسة" },
        { command: "model", description: "عرض/تغيير النموذج" },
        { command: "agent", description: "عرض/تغيير الوكيل" },
      ])
    } catch (err) {
      console.warn(`[bot] setMyCommands failed: ${errorMessage(err)}`)
    }
  }

  /** Starts the polling loop; resolves when the bot stops polling. */
  async run(): Promise<void> {
    if (!this.watchdog) {
      this.watchdog = setInterval(() => this.watchdogTick(), 1500)
    }
    void this.restorePendingPermissions()
    await this.bot.start({
      allowed_updates: ["message", "callback_query"],
      onStart: (info) => {
        console.log(`[bot] يعمل الآن باسم @${info.username}`)
      },
    })
  }

  async stop(): Promise<void> {
    if (this.shuttingDown) return
    this.shuttingDown = true
    if (this.watchdog) {
      clearInterval(this.watchdog)
      this.watchdog = undefined
    }
    try {
      await this.bot.stop()
    } catch {
      // polling was not running
    }
    // Best-effort: release sessions that are still executing and clear timers.
    const interrupts = [...this.activeRuns.values()].map((run) =>
      run.sessionId && run.promptSentAt
        ? this.client.session.interrupt({ sessionID: run.sessionId }).catch(() => undefined)
        : Promise.resolve(undefined),
    )
    await Promise.allSettled(interrupts)
    for (const run of this.activeRuns.values()) {
      if (run.previewTimer) clearTimeout(run.previewTimer)
      if (run.typingTimer) clearInterval(run.typingTimer)
      if (run.forceTimer) clearTimeout(run.forceTimer)
      run.finalized = true
    }
    this.activeRuns.clear()
  }

  // ------------------------------------------------------------ event stream

  setConnectionState(connected: boolean, error?: string): void {
    const previous = this.connection
    this.connection = connected ? "connected" : "disconnected"
    if (connected && previous !== "connected") {
      console.log("[opencode] قناة الأحداث متصلة")
      const now = Date.now()
      for (const run of this.activeRuns.values()) {
        if (run.promptSentAt && now - run.lastEventAt >= 1500) {
          // Catch up on anything missed while the stream was down.
          run.lastEventAt = now - POLL_AFTER_MS
          run.lastCheckAt = 0
        }
      }
    } else if (!connected && previous === "connected") {
      console.warn(`[opencode] انقطعت قناة الأحداث${error ? `: ${error}` : ""}`)
    } else if (!connected && previous === "connecting") {
      console.warn(`[opencode] تعذّر الاتصال بقناة الأحداث${error ? `: ${error}` : ""}`)
    }
  }

  handleEvent(event: OpenCodeEvent): void {
    switch (event.type) {
      case "session.text.delta": {
        const data = event.data
        this.onTextDelta(data.sessionID, data.assistantMessageID, data.ordinal, data.delta)
        break
      }
      case "session.text.ended": {
        const data = event.data
        this.onTextEnded(data.sessionID, data.assistantMessageID, data.ordinal, data.text)
        break
      }
      case "session.tool.called": {
        const data = event.data
        const run = this.runForSession(data.sessionID)
        if (!run) break
        run.lastEventAt = Date.now()
        run.toolHint = toolHintFromInput(data.input)
        run.statusHint = undefined
        this.schedulePreview(run)
        break
      }
      case "session.tool.success":
      case "session.tool.failed": {
        const run = this.runForSession(event.data.sessionID)
        if (!run) break
        run.lastEventAt = Date.now()
        if (run.toolHint) {
          run.toolHint = undefined
          run.statusHint = "⏳ جارٍ متابعة العمل…"
          this.schedulePreview(run)
        }
        break
      }
      case "session.step.started": {
        const run = this.runForSession(event.data.sessionID)
        if (!run) break
        run.lastEventAt = Date.now()
        if (!run.toolHint && !run.statusHint) {
          run.statusHint = "⏳ جارٍ التفكير…"
          this.schedulePreview(run)
        }
        break
      }
      case "session.retry.scheduled": {
        const data = event.data
        const run = this.runForSession(data.sessionID)
        if (!run) break
        run.lastEventAt = Date.now()
        run.toolHint = undefined
        run.statusHint = `🔁 إعادة المحاولة تلقائيًا (المحاولة ${data.attempt})…`
        this.schedulePreview(run)
        break
      }
      case "session.execution.started": {
        const run = this.runForSession(event.data.sessionID)
        if (!run) break
        run.lastEventAt = Date.now()
        break
      }
      case "session.execution.succeeded": {
        const run = this.runForSession(event.data.sessionID)
        if (!run) break
        this.setTerminal(run, { outcome: "succeeded", authoritative: true })
        break
      }
      case "session.execution.failed": {
        const data = event.data
        const run = this.runForSession(data.sessionID)
        if (!run) break
        this.setTerminal(run, {
          outcome: "failed",
          error: shorten(data.error?.message ?? "فشل التنفيذ", 500),
          authoritative: true,
        })
        break
      }
      case "session.execution.interrupted": {
        const data = event.data
        const run = this.runForSession(data.sessionID)
        if (!run) break
        this.setTerminal(run, { outcome: "interrupted", reason: data.reason, authoritative: true })
        break
      }
      case "session.idle": {
        // Not always emitted, and carries no outcome; finalization reads the idle message.
        const run = this.runForSession(event.data.sessionID)
        if (!run) break
        if (!run.terminal) this.setTerminal(run, { outcome: "succeeded", authoritative: false })
        break
      }
      case "permission.asked": {
        const data = event.data
        this.onPermissionAsked({
          id: data.id,
          sessionID: data.sessionID,
          action: data.action,
          resources: data.resources,
          ...(data.save ? { save: data.save } : {}),
          ...(data.message ? { message: data.message } : {}),
        }).catch((err) => console.error(`[relay] permission prompt failed: ${errorMessage(err)}`))
        break
      }
      case "permission.replied": {
        const data = event.data
        this.onPermissionReplied(data.sessionID, data.requestID, data.reply).catch((err) =>
          console.error(`[relay] permission.replied handling failed: ${errorMessage(err)}`),
        )
        break
      }
      default:
        break
    }
  }

  private setTerminal(run: ActiveRun, terminal: Omit<RunTerminal, "at">): void {
    const now = Date.now()
    run.lastEventAt = now
    if (run.terminal) {
      // Prefer authoritative execution events over a non-authoritative session.idle.
      if (run.terminal.authoritative || !terminal.authoritative) return
    }
    run.terminal = { ...terminal, at: now }
    run.terminalAt = now
    void this.finalizeRun(run)
  }

  // --------------------------------------------------------------- run events

  private runForSession(sessionId: string): ActiveRun | undefined {
    for (const run of this.activeRuns.values()) {
      if (run.sessionId === sessionId && run.promptSentAt && !run.finalized) return run
    }
    return undefined
  }

  private segmentKey(messageId: string, ordinal: number | undefined): string {
    return `${messageId}:${ordinal ?? 0}`
  }

  private findSegment(run: ActiveRun, key: string): RunSegment | undefined {
    return run.segments.find((segment) => segment.key === key)
  }

  private onTextDelta(
    sessionId: string,
    messageId: string,
    ordinal: number | undefined,
    delta: string,
  ): void {
    const run = this.runForSession(sessionId)
    if (!run || typeof delta !== "string" || delta.length === 0) return
    run.lastEventAt = Date.now()
    run.toolHint = undefined
    run.statusHint = undefined
    const key = this.segmentKey(messageId, ordinal)
    let segment = this.findSegment(run, key)
    if (!segment) {
      segment = { key, text: "", ended: false }
      run.segments.push(segment)
    }
    if (segment.ended) return
    segment.text += delta
    this.schedulePreview(run)
  }

  private onTextEnded(
    sessionId: string,
    messageId: string,
    ordinal: number | undefined,
    text: string,
  ): void {
    const run = this.runForSession(sessionId)
    if (!run || typeof text !== "string") return
    run.lastEventAt = Date.now()
    run.toolHint = undefined
    run.statusHint = undefined
    const key = this.segmentKey(messageId, ordinal)
    let segment = this.findSegment(run, key)
    if (!segment) {
      segment = { key, text, ended: true }
      run.segments.push(segment)
    } else {
      segment.text = text
      segment.ended = true
    }
    this.schedulePreview(run)
  }

  private segmentsText(run: ActiveRun): string {
    const parts: string[] = []
    for (const segment of run.segments) {
      const text = segment.text.trim()
      if (text) parts.push(text)
    }
    return parts.join("\n\n")
  }

  private schedulePreview(run: ActiveRun): void {
    if (!this.config.streamPreviews || run.finalized || run.finalizing || !run.previewMessageId) return
    const wait = Math.max(0, PREVIEW_THROTTLE_MS - (Date.now() - run.lastPreviewAt))
    if (wait === 0) {
      void this.flushPreview(run)
      return
    }
    if (!run.previewTimer) {
      run.previewTimer = setTimeout(() => {
        run.previewTimer = undefined
        void this.flushPreview(run)
      }, wait)
    }
  }

  private async flushPreview(run: ActiveRun): Promise<void> {
    if (!this.config.streamPreviews || run.finalized || run.finalizing || run.previewBusy) return
    const messageId = run.previewMessageId
    if (!messageId) return
    const text = composePreview(this.segmentsText(run), run.toolHint ?? run.statusHint, PREVIEW_LIMIT)
    if (text === run.previewText) return
    run.previewBusy = true
    run.lastPreviewAt = Date.now()
    try {
      await this.apiCall(
        () => this.bot.api.editMessageText(run.chatId, messageId, text),
        "editMessageText preview",
      )
      run.previewText = text
    } catch (err) {
      if (isNotModified(err)) {
        run.previewText = text
      } else if (isMessageGone(err)) {
        if (run.previewMessageId === messageId) run.previewMessageId = undefined
      } else {
        console.warn(`[relay] preview edit failed: ${errorMessage(err)}`)
      }
    } finally {
      run.previewBusy = false
    }
  }

  private startTyping(run: ActiveRun): void {
    const tick = (): void => {
      if (run.finalized || run.finalizing) return
      this.bot.api.sendChatAction(run.chatId, "typing").catch(() => undefined)
    }
    tick()
    run.typingTimer = setInterval(tick, TYPING_INTERVAL_MS)
  }

  // ------------------------------------------------------------- queue & runs

  private runtimeFor(chatId: number): ChatRuntime {
    let runtime = this.runtimes.get(chatId)
    if (!runtime) {
      runtime = { chatId, run: null, queue: [] }
      this.runtimes.set(chatId, runtime)
    }
    return runtime
  }

  submitPrompt(chatId: number, text: string): SubmitResult {
    const runtime = this.runtimeFor(chatId)
    if (runtime.run) {
      if (runtime.queue.length >= this.config.maxQueue) {
        return { kind: "full", limit: this.config.maxQueue }
      }
    }
    this.ticketSeq += 1
    const ticket = this.ticketSeq
    const item: QueuedPrompt = { ticket, chatId, text }
    runtime.queue.push(item)
    this.tickets.set(ticket, item)
    if (!runtime.run) {
      this.startNext(runtime)
      return { kind: "started", ticket }
    }
    return { kind: "queued", ticket, position: runtime.queue.length }
  }

  /** Attaches the "queued" notice message id so it can be removed once the prompt starts. */
  attachNotice(ticket: number, chatId: number, messageId: number): void {
    const item = this.tickets.get(ticket)
    if (!item) {
      // The prompt already started/finished before the notice was sent.
      void this.deleteMessageQuietly(chatId, messageId)
      return
    }
    item.noticeChatId = chatId
    item.noticeMessageId = messageId
  }

  private startNext(runtime: ChatRuntime): void {
    if (this.shuttingDown || runtime.run || runtime.queue.length === 0) return
    const item = runtime.queue.shift()
    if (!item) return
    this.tickets.delete(item.ticket)
    if (item.noticeChatId !== undefined && item.noticeMessageId !== undefined) {
      void this.deleteMessageQuietly(item.noticeChatId, item.noticeMessageId)
    }
    const now = Date.now()
    const run: ActiveRun = {
      chatId: runtime.chatId,
      promptText: item.text,
      startedAt: now,
      lastEventAt: now,
      lastCheckAt: 0,
      segments: [],
      lastPreviewAt: 0,
      previewBusy: false,
      finalizing: false,
      finalized: false,
      stopRequested: false,
      interruptedByUser: false,
      idleChecks: 0,
      lastObservedText: "",
    }
    runtime.run = run
    this.activeRuns.set(runtime.chatId, run)
    void this.executeRun(run)
  }

  private cancelQueue(runtime: ChatRuntime): number {
    const items = runtime.queue.splice(0, runtime.queue.length)
    for (const item of items) {
      this.tickets.delete(item.ticket)
      if (item.noticeChatId !== undefined && item.noticeMessageId !== undefined) {
        void this.deleteMessageQuietly(item.noticeChatId, item.noticeMessageId)
      }
    }
    return items.length
  }

  private async executeRun(run: ActiveRun): Promise<void> {
    // 1. Placeholder message (best-effort; final delivery sends a new message if it fails).
    try {
      const sent = await this.apiCall(
        () => this.bot.api.sendMessage(run.chatId, PLACEHOLDER_TEXT),
        "sendMessage placeholder",
      )
      run.previewMessageId = sent.message_id
      run.previewText = PLACEHOLDER_TEXT
      run.lastPreviewAt = Date.now()
      if (run.finalized || this.shuttingDown) return
    } catch (err) {
      console.warn(`[relay] could not send placeholder to chat ${run.chatId}: ${errorMessage(err)}`)
    }
    this.startTyping(run)

    // 2. Ensure an OpenCode session exists and submit the prompt.
    try {
      if (run.finalized || this.shuttingDown) return
      const sessionId = await this.ensureSessionId(run.chatId, run.promptText)
      run.sessionId = sessionId
      if (run.finalized || this.shuttingDown) return
      if (run.stopRequested) {
        // /stop arrived while the session was still being prepared.
        if (!run.terminal) {
          run.terminal = { outcome: "interrupted", reason: "user", authoritative: false, at: Date.now() }
        }
        this.finalizeRun(run).catch((err) => console.error(`[relay] stop finalize failed: ${errorMessage(err)}`))
        return
      }
      await this.sendPrompt(run)
      if (run.finalized || this.shuttingDown) {
        // Shutdown happened while the prompt was in flight: release the session.
        if (run.sessionId) {
          await this.client.session.interrupt({ sessionID: run.sessionId }).catch(() => undefined)
        }
        return
      }
    } catch (err) {
      const detail = friendlyError(err)
      console.error(`[relay] failed to submit prompt for chat ${run.chatId}: ${detail}`)
      if (run.finalized || run.finalizing) return
      run.finalizing = true
      if (run.previewTimer) {
        clearTimeout(run.previewTimer)
        run.previewTimer = undefined
      }
      try {
        if (run.terminal) {
          run.finalizing = false
          await this.finalizeRun(run)
        } else {
          const html = `<b>⚠️ تعذّر إرسال طلبك إلى OpenCode.</b>\n<code>${escapeHtml(detail)}</code>`
          await this.deliverPlainOrHtml(run, html, `⚠️ تعذّر إرسال طلبك إلى OpenCode.\n${detail}`)
        }
      } catch (deliverErr) {
        console.error(`[relay] could not report submission error: ${errorMessage(deliverErr)}`)
      } finally {
        this.finishRun(run)
      }
    }
  }

  private async ensureSessionId(chatId: number, promptText: string): Promise<string> {
    const existing = this.state.getSession(chatId)
    if (existing) return existing
    try {
      fs.mkdirSync(this.config.directory, { recursive: true })
    } catch (err) {
      console.warn(`[relay] could not create directory ${this.config.directory}: ${errorMessage(err)}`)
    }
    const prefs = this.state.getPrefs(chatId)
    const title = shorten(promptText.split("\n")[0] ?? promptText, 60) || "محادثة تيليجرام"
    const base: SessionCreateInput = {
      location: { directory: this.config.directory },
      title,
    }
    let modelPref = prefs.model && isFreeModelRef(prefs.model) ? prefs.model : undefined
    if (prefs.model && !modelPref) {
      console.warn(`[relay] ignoring non-free saved model preference for chat ${chatId}`)
      this.state.setModelPref(chatId, undefined)
    }
    if (!modelPref) modelPref = await this.resolveFreeModel()
    const hasPrefs = Boolean(modelPref || prefs.agent)
    const withPrefs: SessionCreateInput = {
      ...base,
      ...(prefs.agent ? { agent: prefs.agent } : {}),
      ...(modelPref ? { model: { id: modelPref.id, providerID: modelPref.providerID } } : {}),
    }
    try {
      const created = await this.client.session.create(hasPrefs ? withPrefs : base)
      this.state.setSession(chatId, created.id)
      return created.id
    } catch (err) {
      if (!hasPrefs) throw err
      console.warn(`[relay] session.create with preferences failed (${errorMessage(err)}); retrying with defaults`)
      const created = await this.client.session.create(base)
      this.state.setSession(chatId, created.id)
      this.state.clearPrefs(chatId)
      void this.sendPlain(
        chatId,
        "⚠️ تعذّر تطبيق النموذج أو الوكيل المحفوظ، لذلك استُخدمت الإعدادات الافتراضية. يمكنك اختيارهما مجددًا عبر /model و/agent.",
      )
      return created.id
    }
  }

  private async sendPrompt(run: ActiveRun): Promise<void> {
    if (!run.sessionId) throw new Error("لا توجد جلسة")
    // Mark the prompt as in flight before the HTTP call so SSE events emitted
    // while the response is still travelling are matched to this run.
    run.promptSentAt = Date.now()
    run.lastEventAt = run.promptSentAt
    run.lastCheckAt = 0
    try {
      const inbox = await this.client.session.prompt({ sessionID: run.sessionId, text: run.promptText })
      run.promptId = inbox.id
    } catch (err) {
      if (!isSessionNotFound(err)) {
        run.promptSentAt = undefined
        throw err
      }
      // Stored session was deleted on the server: start a fresh one transparently.
      console.warn(`[relay] session ${run.sessionId} missing on server; creating a new one`)
      this.state.clearSession(run.chatId)
      try {
        run.sessionId = await this.ensureSessionId(run.chatId, run.promptText)
        const inbox = await this.client.session.prompt({ sessionID: run.sessionId, text: run.promptText })
        run.promptId = inbox.id
      } catch (retryErr) {
        run.promptSentAt = undefined
        throw retryErr
      }
    }
  }

  // --------------------------------------------------------- finalization

  private async readRunMessages(run: ActiveRun): Promise<RunSnapshot> {
    const empty: RunSnapshot = { anchored: false, text: "", errors: [] }
    if (!run.sessionId) return empty
    const res = await this.client.message.list({ sessionID: run.sessionId, limit: 100 })
    // API returns newest-first; reverse first so ties keep chronological order after the stable sort.
    const asc = [...res.data].reverse().sort((a, b) => a.time.created - b.time.created)
    let anchor = -1
    if (run.promptId) {
      for (let i = asc.length - 1; i >= 0; i -= 1) {
        const message = asc[i]
        if (message && message.type === "user" && message.id === run.promptId) {
          anchor = i
          break
        }
      }
    }
    if (anchor < 0) {
      const wanted = run.promptText.trim()
      for (let i = asc.length - 1; i >= 0; i -= 1) {
        const message = asc[i]
        if (message && message.type === "user" && message.text.trim() === wanted) {
          anchor = i
          break
        }
      }
    }
    if (anchor < 0) return empty

    const after = asc.slice(anchor + 1)
    const texts: string[] = []
    const errors: string[] = []
    let idle: RunSnapshot["idle"]
    for (const message of after) {
      if (message.type === "assistant") {
        const parts: string[] = []
        for (const part of message.content) {
          if (part.type === "text" && typeof part.text === "string") {
            const trimmed = part.text.trim()
            if (trimmed) parts.push(trimmed)
          }
        }
        if (parts.length > 0) texts.push(parts.join("\n\n"))
        if (message.error?.message) errors.push(message.error.message)
      } else if (message.type === "idle") {
        idle = {
          outcome: message.outcome,
          ...(message.error?.message ? { error: message.error.message } : {}),
        }
      }
    }
    const snapshot: RunSnapshot = { anchored: true, text: texts.join("\n\n"), errors }
    if (idle) snapshot.idle = idle
    return snapshot
  }

  private async collectFinalAnswer(run: ActiveRun): Promise<FinalAnswer> {
    let snapshot: RunSnapshot = { anchored: false, text: "", errors: [] }
    const hasTerminal = Boolean(run.terminal)
    // A terminal event just arrived: the idle message may be persisted a moment later.
    const attempts = hasTerminal ? 4 : 2
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        snapshot = await this.readRunMessages(run)
      } catch (err) {
        console.warn(`[relay] message.list failed: ${errorMessage(err)}`)
      }
      const complete = snapshot.anchored && (snapshot.idle !== undefined || snapshot.text !== "")
      if (complete) break
      if (attempt < attempts - 1) await sleep(attempt === 0 ? 300 : 500 * attempt)
    }

    const streamText = this.segmentsText(run)
    const text = snapshot.text || streamText
    const terminal = run.terminal
    const outcome: TerminalOutcome =
      snapshot.idle?.outcome ?? terminal?.outcome ?? (run.stopRequested ? "interrupted" : "succeeded")
    const error = snapshot.idle?.error ?? terminal?.error ?? snapshot.errors[0]
    const reason = terminal?.reason
    return {
      text,
      outcome,
      ...(error ? { error } : {}),
      ...(reason ? { reason } : {}),
    }
  }

  private async finalizeRun(run: ActiveRun): Promise<void> {
    if (run.finalized || run.finalizing) return
    run.finalizing = true
    if (run.previewTimer) {
      clearTimeout(run.previewTimer)
      run.previewTimer = undefined
    }
    try {
      const answer = await this.collectFinalAnswer(run)
      if (run.finalized) return
      await this.deliverFinal(run, answer)
      console.log(
        `[relay] chat=${run.chatId} session=${run.sessionId ?? "-"} outcome=${answer.outcome} chars=${answer.text.length}`,
      )
    } catch (err) {
      console.error(`[relay] finalize failed for chat ${run.chatId}: ${errorMessage(err)}`)
      if (!run.finalized) {
        const detail = friendlyError(err)
        await this.deliverPlainOrHtml(
          run,
          `⚠️ حدث خطأ أثناء إتمام الطلب.\n<code>${escapeHtml(detail)}</code>`,
          `⚠️ حدث خطأ أثناء إتمام الطلب.\n${detail}`,
        ).catch(() => undefined)
      }
    } finally {
      this.finishRun(run)
    }
  }

  private finishRun(run: ActiveRun): void {
    if (run.finalized) return
    run.finalized = true
    run.finalizing = false
    if (run.previewTimer) {
      clearTimeout(run.previewTimer)
      run.previewTimer = undefined
    }
    if (run.typingTimer) {
      clearInterval(run.typingTimer)
      run.typingTimer = undefined
    }
    if (run.forceTimer) {
      clearTimeout(run.forceTimer)
      run.forceTimer = undefined
    }
    if (this.activeRuns.get(run.chatId) === run) this.activeRuns.delete(run.chatId)
    const runtime = this.runtimes.get(run.chatId)
    if (runtime?.run === run) {
      runtime.run = null
      setTimeout(() => {
        if (!this.shuttingDown) this.startNext(runtime)
      }, 0)
    }
  }

  private notesFor(run: ActiveRun, answer: FinalAnswer): string[] {
    const notes: string[] = []
    if (answer.outcome === "failed") {
      const detail = answer.error?.trim()
      notes.push(detail ? `⚠️ فشل التنفيذ: ${detail}` : "⚠️ فشل التنفيذ.")
    } else if (answer.outcome === "interrupted") {
      let line = "⏹️ تم إيقاف التنفيذ."
      if (!run.interruptedByUser && answer.reason === "shutdown") line = "⏹️ توقف التنفيذ بسبب إيقاف الخادم."
      else if (!run.interruptedByUser && answer.reason === "inactivity") line = "⏹️ توقف التنفيذ بسبب عدم النشاط."
      else if (!run.interruptedByUser && answer.reason === "superseded") line = "⏹️ استُبدل التنفيذ بطلب أحدث."
      notes.push(line)
    }
    if (notes.length === 0 && !answer.text.trim()) notes.push("✅ تم التنفيذ.")
    return notes
  }

  private async settlePreview(run: ActiveRun): Promise<void> {
    const started = Date.now()
    while (run.previewBusy && Date.now() - started < 1500) {
      await sleep(25)
    }
  }

  private async deliverFinal(run: ActiveRun, answer: FinalAnswer): Promise<void> {
    // Let an in-flight preview edit finish so it cannot overwrite the final answer.
    await this.settlePreview(run)
    const bodyText = answer.text.trim()
    const notes = this.notesFor(run, answer)
    const plain = [bodyText, notes.join("\n")].filter(Boolean).join("\n\n")
    const plainChunks = splitText(plain, TELEGRAM_LIMIT)

    if (!this.config.markdown) {
      await this.deliverChunks(run, plainChunks, "plain")
      return
    }
    const bodyHtml = bodyText ? markdownToTelegramHtml(bodyText) : ""
    const notesHtml = notes.map(escapeHtml).join("\n")
    const html = [bodyHtml, notesHtml].filter(Boolean).join("\n\n")
    const htmlChunks = splitHtml(html, TELEGRAM_LIMIT)
    await this.deliverChunks(run, htmlChunks, "HTML", plainChunks)
  }

  private async deliverChunks(
    run: ActiveRun,
    chunks: string[],
    mode: "HTML" | "plain",
    fallbackPlain?: string[],
  ): Promise<void> {
    if (chunks.length === 0) return
    const parseMode = mode === "HTML" ? ({ parse_mode: "HTML" as const }) : {}
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index] ?? ""
      try {
        if (index === 0) {
          await this.editOrSendFirst(run, chunk, parseMode)
        } else {
          await this.apiCall(
            () => this.bot.api.sendMessage(run.chatId, chunk, parseMode),
            "sendMessage final chunk",
          )
        }
      } catch (err) {
        if (mode === "HTML" && isParseError(err)) {
          console.warn(`[relay] HTML rejected by Telegram (${errorMessage(err)}); falling back to plain text`)
          if (index === 0) {
            const plain = fallbackPlain ?? chunks.map(htmlToPlainText)
            for (let j = 0; j < plain.length; j += 1) {
              const piece = plain[j] ?? ""
              if (j === 0) await this.editOrSendFirst(run, piece, {})
              else await this.apiCall(() => this.bot.api.sendMessage(run.chatId, piece), "sendMessage plain chunk")
            }
            return
          }
          for (const piece of chunks.slice(index).map(htmlToPlainText)) {
            await this.apiCall(() => this.bot.api.sendMessage(run.chatId, piece), "sendMessage plain chunk")
          }
          return
        }
        throw err
      }
    }
  }

  private async editOrSendFirst(
    run: ActiveRun,
    text: string,
    options: { parse_mode?: "HTML" },
  ): Promise<void> {
    const messageId = run.previewMessageId
    if (messageId !== undefined) {
      try {
        await this.apiCall(
          () => this.bot.api.editMessageText(run.chatId, messageId, text, options),
          "editMessageText final",
        )
        return
      } catch (err) {
        if (isParseError(err)) throw err
        if (isNotModified(err)) return
        if (!isMessageGone(err)) throw err
        run.previewMessageId = undefined
      }
    }
    await this.apiCall(() => this.bot.api.sendMessage(run.chatId, text, options), "sendMessage final")
  }

  private async deliverPlainOrHtml(run: ActiveRun, html: string, plain: string): Promise<void> {
    if (!this.config.markdown) {
      await this.deliverChunks(run, splitText(plain, TELEGRAM_LIMIT), "plain")
      return
    }
    await this.deliverChunks(run, splitHtml(html, TELEGRAM_LIMIT), "HTML", splitText(plain, TELEGRAM_LIMIT))
  }

  // -------------------------------------------------------------- watchdog

  private watchdogTick(): void {
    if (this.shuttingDown) return
    const now = Date.now()
    for (const run of [...this.activeRuns.values()]) {
      if (run.finalized) continue
      if (run.finalizing) continue
      if (run.terminal) {
        if (run.terminalAt !== undefined && now - run.terminalAt >= 2500) {
          void this.finalizeRun(run)
        }
        continue
      }
      if (now - run.startedAt > RUN_HARD_TIMEOUT_MS) {
        void this.handleRunTimeout(run)
        continue
      }
      if (!run.promptSentAt) continue
      if (now - run.lastEventAt < POLL_AFTER_MS) continue
      if (now - run.lastCheckAt < POLL_INTERVAL_MS) continue
      run.lastCheckAt = now
      void this.pollRun(run)
    }
    for (const pending of [...this.pendingByKey.values()]) {
      if (now - pending.createdAt > PENDING_PERMISSION_TTL_MS) {
        void this.expirePermission(pending)
      }
    }
  }

  private async handleRunTimeout(run: ActiveRun): Promise<void> {
    if (run.finalized || run.finalizing || run.terminal) return
    console.warn(`[relay] run for chat ${run.chatId} exceeded the hard timeout`)
    run.terminal = {
      outcome: "failed",
      error: "انتهت المهلة المحددة للتنفيذ (20 دقيقة) وتم إيقاف الطلب.",
      authoritative: true,
      at: Date.now(),
    }
    run.terminalAt = Date.now()
    if (run.sessionId) {
      await this.client.session.interrupt({ sessionID: run.sessionId }).catch(() => undefined)
    }
    await this.finalizeRun(run)
  }

  /**
   * Safety net used when SSE events are missed: when the session is no longer
   * running on the server, read its messages and finalize if the run finished.
   */
  private async pollRun(run: ActiveRun): Promise<void> {
    if (run.finalized || run.finalizing || run.terminal || !run.sessionId) return
    try {
      const active = await this.client.session.active()
      if (run.finalized || run.finalizing || run.terminal) return
      if (active && typeof active === "object" && run.sessionId in active) {
        run.idleChecks = 0
        return
      }
      const snapshot = await this.readRunMessages(run)
      if (run.finalized || run.finalizing || run.terminal) return
      if (snapshot.anchored && snapshot.idle) {
        run.terminal = {
          outcome: snapshot.idle.outcome,
          ...(snapshot.idle.error ? { error: snapshot.idle.error } : {}),
          authoritative: false,
          at: Date.now(),
        }
        run.terminalAt = Date.now()
        await this.finalizeRun(run)
        return
      }
      if (snapshot.anchored && snapshot.text) {
        if (snapshot.text === run.lastObservedText) run.idleChecks += 1
        else {
          run.lastObservedText = snapshot.text
          run.idleChecks = 0
        }
        if (run.idleChecks >= 1) {
          await this.finalizeRun(run)
        }
        return
      }
      run.idleChecks += 1
      if (run.idleChecks >= 3) await this.finalizeRun(run)
    } catch (err) {
      console.warn(`[relay] poll failed: ${errorMessage(err)}`)
    }
  }

  // --------------------------------------------------------------- helpers

  private async apiCall<T>(fn: () => Promise<T>, label: string, retries = 2): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await fn()
      } catch (err) {
        if (
          err instanceof GrammyError &&
          err.error_code === 429 &&
          attempt < retries
        ) {
          const waitMs = (err.parameters.retry_after ?? 1) * 1000 + 250
          console.warn(`[telegram] ${label}: 429، إعادة المحاولة بعد ${waitMs}ms`)
          await sleep(waitMs)
          continue
        }
        throw err
      }
    }
  }

  private async deleteMessageQuietly(chatId: number, messageId: number): Promise<void> {
    try {
      await this.bot.api.deleteMessage(chatId, messageId)
    } catch {
      // message may be too old or already deleted
    }
  }

  private async sendPlain(chatId: number, text: string): Promise<void> {
    try {
      await this.apiCall(() => this.bot.api.sendMessage(chatId, text), "sendMessage notice")
    } catch (err) {
      console.warn(`[relay] notice to chat ${chatId} failed: ${errorMessage(err)}`)
    }
  }

  private isAllowedUser(userId: number | undefined): boolean {
    if (this.config.allowedUserIds.size === 0) return true
    return userId !== undefined && this.config.allowedUserIds.has(userId)
  }

  // -------------------------------------------------------------- handlers
  private registerHandlers(): void {
    const bot = this.bot
    bot.command("start", (ctx) => this.withGuard(ctx, () => this.cmdHelp(ctx, true)))
    bot.command(["help", "commands"], (ctx) => this.withGuard(ctx, () => this.cmdHelp(ctx, false)))
    bot.command("new", (ctx) => this.withGuard(ctx, () => this.cmdNew(ctx)))
    bot.command(["stop", "cancel"], (ctx) => this.withGuard(ctx, () => this.cmdStop(ctx)))
    bot.command("status", (ctx) => this.withGuard(ctx, () => this.cmdStatus(ctx)))
    bot.command("model", (ctx) => this.withGuard(ctx, () => this.cmdModel(ctx)))
    bot.command("agent", (ctx) => this.withGuard(ctx, () => this.cmdAgent(ctx)))
    bot.on("callback_query:data", (ctx) => this.onCallbackQuery(ctx))
    bot.on("message:text", (ctx) => this.onTextMessage(ctx))
    bot.on("message", (ctx) => this.onOtherMessage(ctx))
  }

  private async withGuard(ctx: Context, fn: () => Promise<unknown>): Promise<void> {
    try {
      if (!this.isAllowedUser(ctx.from?.id)) {
        if (ctx.chat) await ctx.reply(DENIED_TEXT).catch(() => undefined)
        return
      }
      await fn()
    } catch (err) {
      console.error(`[bot] handler error: ${errorMessage(err)}`)
      try {
        await ctx.reply(`⚠️ حدث خطأ غير متوقع: ${shorten(friendlyError(err), 250)}`)
      } catch {
        // chat may be unavailable
      }
    }
  }

  private async onTextMessage(ctx: Context): Promise<void> {
    try {
      if (!this.isAllowedUser(ctx.from?.id)) {
        if (ctx.chat) await ctx.reply(DENIED_TEXT).catch(() => undefined)
        return
      }
      const message = ctx.message
      const chat = ctx.chat
      const text = message?.text
      if (!message || !chat || typeof text !== "string" || !text.trim()) return
      // Known commands are handled by bot.command above; anything else starting with "/" is unknown.
      const command = /^\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?(?:\s|$)/.exec(text)
      if (command) {
        const target = command[2]
        const me = this.bot.botInfo?.username
        if (target && me && target.toLowerCase() !== me.toLowerCase()) return
        await ctx.reply(UNKNOWN_COMMAND_TEXT)
        return
      }
      const result = this.submitPrompt(chat.id, text)
      if (result.kind === "full") {
        await ctx.reply(queueFullText(result.limit))
        return
      }
      if (result.kind === "queued") {
        try {
          const notice = await ctx.reply(queuedText(result.position))
          this.attachNotice(result.ticket, chat.id, notice.message_id)
        } catch (err) {
          console.warn(`[relay] could not send queue notice: ${errorMessage(err)}`)
        }
      }
    } catch (err) {
      console.error(`[bot] message handler error: ${errorMessage(err)}`)
    }
  }

  private async onOtherMessage(ctx: Context): Promise<void> {
    try {
      if (!this.isAllowedUser(ctx.from?.id)) {
        if (ctx.chat) await ctx.reply(DENIED_TEXT).catch(() => undefined)
        return
      }
      const message = ctx.message
      if (!message || typeof message.text === "string") return
      if (
        message.photo ||
        message.document ||
        message.voice ||
        message.audio ||
        message.video ||
        message.video_note ||
        message.sticker ||
        message.animation ||
        message.location ||
        message.contact ||
        message.poll
      ) {
        await ctx.reply(TEXT_ONLY_TEXT)
      }
    } catch (err) {
      console.error(`[bot] non-text handler error: ${errorMessage(err)}`)
    }
  }

  // -------------------------------------------------------------- commands

  private async cmdHelp(ctx: Context, welcome: boolean): Promise<void> {
    await ctx.reply(welcomeText(this.config.maxQueue), {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    })
  }

  private async cmdNew(ctx: Context): Promise<void> {
    const chatId = ctx.chat?.id
    if (chatId === undefined) return
    const runtime = this.runtimeFor(chatId)
    if (runtime.run) {
      await ctx.reply("⚠️ لا يمكن بدء محادثة جديدة أثناء تنفيذ طلب حالي. أوقفه أولًا عبر /stop.")
      return
    }
    this.cancelQueue(runtime)
    const old = this.state.getSession(chatId)
    if (!old) {
      await ctx.reply(
        "🆕 لا توجد جلسة قائمة بعد. أرسل رسالتك الأولى لبدء محادثة جديدة، ويمكنك اختيار النموذج والوكيل عبر /model و/agent.",
      )
      return
    }
    this.state.clearSession(chatId)
    await ctx.reply(
      "🆕 تم بدء محادثة جديدة؛ أرسل رسالتك الأولى الآن.\n(الجلسة السابقة تبقى محفوظة على خادم OpenCode لكنها لم تعد مرتبطة بهذه المحادثة.)",
    )
  }

  private async cmdStop(ctx: Context): Promise<void> {
    const chatId = ctx.chat?.id
    if (chatId === undefined) return
    const runtime = this.runtimeFor(chatId)
    const run = runtime.run
    const cancelled = this.cancelQueue(runtime)
    if (!run) {
      await ctx.reply(
        cancelled > 0
          ? `⏹️ تم إلغاء ${cancelled} من الطلبات المنتظرة.`
          : "ℹ️ لا يوجد طلب قيد التنفيذ حاليًا.",
      )
      return
    }
    if (run.stopRequested) {
      await ctx.reply("⏹️ جارٍ إيقاف التنفيذ بالفعل…")
      return
    }
    run.stopRequested = true
    run.interruptedByUser = true
    const suffix = cancelled > 0 ? ` وإلغاء ${cancelled} من الطلبات المنتظرة` : ""
    await ctx.reply(`⏹️ جارٍ إيقاف التنفيذ${suffix}…`)
    if (!run.sessionId) {
      // Session is still being prepared; executeRun will notice stopRequested and finalize.
      return
    }
    try {
      await this.client.session.interrupt({ sessionID: run.sessionId })
    } catch (err) {
      console.warn(`[relay] interrupt failed: ${errorMessage(err)}`)
      await this.sendPlain(
        chatId,
        `⚠️ تعذّر إرسال أمر الإيقاف إلى OpenCode: ${shorten(friendlyError(err), 200)}`,
      )
    }
    this.scheduleForcedFinalize(run, 1500)
  }

  private async cmdStatus(ctx: Context): Promise<void> {
    const chatId = ctx.chat?.id
    if (chatId === undefined) return
    const runtime = this.runtimeFor(chatId)
    const run = runtime.run
    const now = Date.now()
    const lines: string[] = ["📊 <b>حالة البوت</b>", ""]

    let connectionText: string
    if (this.connection === "connected") connectionText = "✅ متصل"
    else if (this.connection === "connecting") connectionText = "⏳ جارٍ الاتصال…"
    else connectionText = "⚠️ غير متصل — تتم إعادة المحاولة تلقائيًا"
    lines.push(`• اتصال OpenCode: ${connectionText}`)
    lines.push(`• عنوان الخادم: <code>${escapeHtml(this.baseUrl)}</code>`)
    if (this.serverVersion) lines.push(`• إصدار الخادم: <code>${escapeHtml(this.serverVersion)}</code>`)
    lines.push(`• مجلد العمل: <code>${escapeHtml(this.config.directory)}</code>`)
    if (run) {
      lines.push(`• الحالة: ▶️ قيد التنفيذ منذ ${formatDuration(now - run.startedAt)}${run.stopRequested ? " (جارٍ الإيقاف)" : ""}`)
    } else {
      lines.push("• الحالة: ⏸️ خامل")
    }
    if (runtime.queue.length > 0) lines.push(`• في الانتظار: ${runtime.queue.length} من ${this.config.maxQueue}`)

    const sessionId = this.state.getSession(chatId)
    const prefs = this.state.getPrefs(chatId)
    if (sessionId) {
      lines.push(`• الجلسة: <code>${escapeHtml(sessionId)}</code>`)
      try {
        const info: SessionInfo = await this.client.session.get({ sessionID: sessionId })
        const modelKey = info.model ? `${info.model.providerID}/${info.model.id}` : undefined
        lines.push(`• النموذج: ${modelKey ? `<code>${escapeHtml(modelKey)}</code>` : prefs.model ? `<code>${escapeHtml(`${prefs.model.providerID}/${prefs.model.id}`)}</code>` : "الافتراضي"}`)
        lines.push(`• الوكيل: ${info.agent ? `<code>${escapeHtml(info.agent)}</code>` : prefs.agent ? `<code>${escapeHtml(prefs.agent)}</code>` : "الافتراضي"}`)
        if (info.title) lines.push(`• العنوان: ${escapeHtml(shorten(info.title, 80))}`)
      } catch (err) {
        if (isSessionNotFound(err)) {
          lines.push("• ملاحظة: الجلسة لم تعد موجودة على الخادم وستُنشأ جلسة جديدة عند الرسالة القادمة.")
          if (!run) this.state.clearSession(chatId)
        } else {
          lines.push(`• تعذّر قراءة تفاصيل الجلسة: ${escapeHtml(shorten(friendlyError(err), 160))}`)
        }
      }
    } else {
      lines.push("• الجلسة: لا توجد بعد (ستُنشأ عند أول رسالة)")
      if (prefs.model) lines.push(`• النموذج المفضل: <code>${escapeHtml(`${prefs.model.providerID}/${prefs.model.id}`)}</code>`)
      if (prefs.agent) lines.push(`• الوكيل المفضل: <code>${escapeHtml(prefs.agent)}</code>`)
    }
    await ctx.reply(lines.join("\n"), HTML_OPTS)
  }

  private async cmdModel(ctx: Context): Promise<void> {
    const chatId = ctx.chat?.id
    if (chatId === undefined) return
    if (this.runtimeFor(chatId).run) {
      await ctx.reply("⏹️ لا يمكن تغيير النموذج أثناء تنفيذ طلب. أوقفه أولًا عبر /stop.")
      return
    }
    const query = commandArg(ctx.match)
    const sessionId = this.state.getSession(chatId)
    const prefs = this.state.getPrefs(chatId)

    let currentKey: string | undefined
    if (sessionId) {
      try {
        const info = await this.client.session.get({ sessionID: sessionId })
        if (info.model) currentKey = `${info.model.providerID}/${info.model.id}`
      } catch {
        // session may be gone; preferences remain a useful hint
      }
    }
    if (!currentKey && prefs.model) currentKey = `${prefs.model.providerID}/${prefs.model.id}`

    if (query && isDefaultQuery(query)) {
      await this.resetModelPreference(ctx, chatId, sessionId)
      return
    }

    let models: ModelInfo[]
    try {
      models = await this.getEnabledModels()
    } catch (err) {
      await ctx.reply(`⚠️ تعذّر جلب قائمة النماذج من OpenCode: ${shorten(friendlyError(err), 250)}`)
      return
    }

    if (!query) {
      if (models.length === 0) {
        await ctx.reply("⚠️ لا توجد نماذج دردشة مفعّلة على خادم OpenCode حاليًا.")
        return
      }
      const shown = models.slice(0, 30)
      const lines = [
        `🧠 <b>النموذج الحالي:</b> ${currentKey ? `<code>${escapeHtml(currentKey)}</code>` : "الافتراضي (غير محدد)"}`,
        "",
        "<b>النماذج المتاحة:</b>",
      ]
      for (const model of shown) {
        lines.push(`• <code>${escapeHtml(modelKey(model))}</code> — ${escapeHtml(model.name)}`)
      }
      if (models.length > shown.length) {
        lines.push(`… و${models.length - shown.length} نموذجًا آخر. استخدم <code>/model جزء من الاسم</code> للبحث.`)
      }
      lines.push(
        "",
        "للتبديل: <code>/model providerID/id</code> أو <code>/model جزء من الاسم</code>",
        "للعودة إلى الافتراضي: <code>/model default</code>",
      )
      await ctx.reply(lines.join("\n"), HTML_OPTS)
      return
    }

    if (models.length === 0) {
      await ctx.reply("⚠️ لا توجد نماذج مفعّلة للاختيار من بينها.")
      return
    }
    const q = query.toLowerCase()
    const exact = models.filter((model) => {
      const key = modelKey(model).toLowerCase()
      return (
        key === q ||
        `${model.providerID}:${model.id}`.toLowerCase() === q ||
        model.id.toLowerCase() === q
      )
    })
    let matches = exact
    if (matches.length === 0) {
      matches = models.filter(
        (model) =>
          modelKey(model).toLowerCase().includes(q) ||
          model.name.toLowerCase().includes(q) ||
          model.id.toLowerCase().includes(q),
      )
    }
    if (matches.length === 0) {
      await ctx.reply(
        `🔎 لم أجد نموذجًا يطابق «${escapeHtml(shorten(query, 60))}». اكتب /model لعرض القائمة أو استخدم جزءًا من اسم النموذج.`,
        HTML_OPTS,
      )
      return
    }
    if (matches.length > 1) {
      const lines = [`🔎 وُجدت ${matches.length} نماذج مطابقة؛ اكتب المعرّف الكامل لأحدها:`]
      for (const model of matches.slice(0, 12)) {
        lines.push(`• <code>${escapeHtml(modelKey(model))}</code> — ${escapeHtml(model.name)}`)
      }
      if (matches.length > 12) lines.push(`… و${matches.length - 12} أخرى.`)
      await ctx.reply(lines.join("\n"), HTML_OPTS)
      return
    }
    await this.applyModelPreference(ctx, chatId, matches[0] as ModelInfo)
  }

  private async resetModelPreference(
    ctx: Context,
    chatId: number,
    sessionId: string | undefined,
  ): Promise<void> {
    this.state.setModelPref(chatId, undefined)
    if (!sessionId) {
      await ctx.reply("✅ تم مسح تفضيل النموذج؛ ستعود المحادثات الجديدة إلى النموذج الافتراضي.")
      return
    }
    try {
      const res = await this.client.model.default({ location: { directory: this.config.directory } })
      const def = res.data
      if (!def) {
        await ctx.reply(
          "✅ تم مسح تفضيل النموذج. لم يتمكن الخادم من تحديد نموذج افتراضي، لذا بقيت الجلسة الحالية على نموذجها.",
        )
        return
      }
      let targetId = def.id
      let targetProviderID = def.providerID
      let targetName = def.name
      if (!isFreeModel(def)) {
        const freeRef = await this.resolveFreeModel()
        if (freeRef) {
          targetId = freeRef.id
          targetProviderID = freeRef.providerID
          targetName = freeRef.id
        }
      }
      await this.client.session.switchModel({
        sessionID: sessionId,
        model: { id: targetId, providerID: targetProviderID },
      })
      await ctx.reply(
        `✅ تمت العودة إلى النموذج الافتراضي: <code>${escapeHtml(`${targetProviderID}/${targetId}`)}</code> — ${escapeHtml(targetName)}.`,
        HTML_OPTS,
      )
    } catch (err) {
      if (isSessionNotFound(err)) {
        this.state.clearSession(chatId)
        await ctx.reply("ℹ️ الجلسة السابقة لم تعد موجودة؛ تم مسح تفضيل النموذج وستُنشأ جلسة جديدة عند الرسالة القادمة.")
        return
      }
      await ctx.reply(
        `⚠️ تم مسح تفضيل النموذج، لكن تعذّر تطبيق النموذج الافتراضي على الجلسة الحالية: ${escapeHtml(shorten(friendlyError(err), 250))}`,
        HTML_OPTS,
      )
    }
  }

  private async applyModelPreference(ctx: Context, chatId: number, model: ModelInfo): Promise<void> {
    const pref: ModelPreference = { id: model.id, providerID: model.providerID }
    const label = `<code>${escapeHtml(modelKey(model))}</code> — ${escapeHtml(model.name)}`
    const sessionId = this.state.getSession(chatId)
    if (!sessionId) {
      this.state.setModelPref(chatId, pref)
      await ctx.reply(`✅ تم حفظ النموذج ${label}؛ سيُستخدم عند إنشاء المحادثة الجديدة.`, HTML_OPTS)
      return
    }
    try {
      await this.client.session.switchModel({
        sessionID: sessionId,
        model: { id: pref.id, providerID: pref.providerID },
      })
      this.state.setModelPref(chatId, pref)
      await ctx.reply(`✅ تم تغيير النموذج إلى ${label}.`, HTML_OPTS)
    } catch (err) {
      if (isSessionNotFound(err)) {
        this.state.clearSession(chatId)
        this.state.setModelPref(chatId, pref)
        await ctx.reply(`ℹ️ الجلسة السابقة لم تعد موجودة؛ تم حفظ النموذج ${label} للمحادثة الجديدة.`, HTML_OPTS)
        return
      }
      await ctx.reply(`⚠️ تعذّر تغيير النموذج: ${escapeHtml(shorten(friendlyError(err), 250))}`, HTML_OPTS)
    }
  }

  private async cmdAgent(ctx: Context): Promise<void> {
    const chatId = ctx.chat?.id
    if (chatId === undefined) return
    if (this.runtimeFor(chatId).run) {
      await ctx.reply("⏹️ لا يمكن تغيير الوكيل أثناء تنفيذ طلب. أوقفه أولًا عبر /stop.")
      return
    }
    const query = commandArg(ctx.match)
    const sessionId = this.state.getSession(chatId)
    const prefs = this.state.getPrefs(chatId)

    let current: string | undefined
    if (sessionId) {
      try {
        const info = await this.client.session.get({ sessionID: sessionId })
        if (info.agent) current = info.agent
      } catch {
        // ignore; fall back to saved preference
      }
    }
    if (!current && prefs.agent) current = prefs.agent

    if (query && isDefaultQuery(query)) {
      this.state.setAgentPref(chatId, undefined)
      await ctx.reply(
        "✅ تم مسح تفضيل الوكيل؛ ستنشأ المحادثات الجديدة بالوكيل الافتراضي. (الجلسة الحالية تحتفظ بوكيلها الحالي.)",
      )
      return
    }

    let agents: AgentInfo[]
    try {
      agents = await this.getVisibleAgents()
    } catch (err) {
      await ctx.reply(`⚠️ تعذّر جلب قائمة الوكلاء من OpenCode: ${shorten(friendlyError(err), 250)}`)
      return
    }

    if (!query) {
      if (agents.length === 0) {
        await ctx.reply("⚠️ لا توجد وكلاء متاحون على خادم OpenCode حاليًا.")
        return
      }
      const lines = [
        `🤖 <b>الوكيل الحالي:</b> ${current ? `<code>${escapeHtml(current)}</code>` : "الافتراضي (غير محدد)"}`,
        "",
        "<b>الوكلاء المتاحون:</b>",
      ]
      for (const agent of agents) {
        const description = agent.description ? ` — ${escapeHtml(shorten(agent.description, 90))}` : ""
        lines.push(`• <code>${escapeHtml(agent.id)}</code> (${escapeHtml(agent.name)})${description}`)
      }
      lines.push(
        "",
        "للتبديل: <code>/agent id</code> أو <code>/agent جزء من الاسم</code>",
        "لمسح التفضيل: <code>/agent default</code>",
      )
      await ctx.reply(lines.join("\n"), HTML_OPTS)
      return
    }

    const q = query.toLowerCase()
    let matches = agents.filter(
      (agent) => agent.id.toLowerCase() === q || agent.name.toLowerCase() === q,
    )
    if (matches.length === 0) {
      matches = agents.filter(
        (agent) =>
          agent.id.toLowerCase().includes(q) ||
          agent.name.toLowerCase().includes(q) ||
          (agent.description ?? "").toLowerCase().includes(q),
      )
    }
    if (matches.length === 0) {
      await ctx.reply(
        `🔎 لم أجد وكيلًا يطابق «${escapeHtml(shorten(query, 60))}». اكتب /agent لعرض القائمة.`,
        HTML_OPTS,
      )
      return
    }
    if (matches.length > 1) {
      const lines = ["🔎 وُجد أكثر من وكيل مطابق؛ اختر أحد المعرّفات التالية:"]
      for (const agent of matches.slice(0, 12)) {
        lines.push(`• <code>${escapeHtml(agent.id)}</code> (${escapeHtml(agent.name)})`)
      }
      await ctx.reply(lines.join("\n"), HTML_OPTS)
      return
    }
    await this.applyAgentPreference(ctx, chatId, matches[0] as AgentInfo)
  }

  private async applyAgentPreference(ctx: Context, chatId: number, agent: AgentInfo): Promise<void> {
    const label = `<code>${escapeHtml(agent.id)}</code>`
    const sessionId = this.state.getSession(chatId)
    if (!sessionId) {
      this.state.setAgentPref(chatId, agent.id)
      await ctx.reply(`✅ تم حفظ الوكيل ${label}؛ سيُستخدم عند إنشاء المحادثة الجديدة.`, HTML_OPTS)
      return
    }
    try {
      await this.client.session.switchAgent({ sessionID: sessionId, agent: agent.id })
      this.state.setAgentPref(chatId, agent.id)
      await ctx.reply(`✅ تم تغيير الوكيل إلى ${label}.`, HTML_OPTS)
    } catch (err) {
      if (isSessionNotFound(err)) {
        this.state.clearSession(chatId)
        this.state.setAgentPref(chatId, agent.id)
        await ctx.reply(`ℹ️ الجلسة السابقة لم تعد موجودة؛ تم حفظ الوكيل ${label} للمحادثة الجديدة.`, HTML_OPTS)
        return
      }
      await ctx.reply(`⚠️ تعذّر تغيير الوكيل: ${escapeHtml(shorten(friendlyError(err), 250))}`, HTML_OPTS)
    }
  }

  private async getEnabledModels(): Promise<ModelInfo[]> {
    const location = { directory: this.config.directory }
    let data: ModelInfo[] = []
    try {
      const res = await this.client.model.list({ location, types: ["chat"] })
      data = Array.isArray(res.data) ? res.data : []
    } catch (err) {
      console.warn(`[relay] model.list(chat) failed: ${errorMessage(err)}`)
    }
    if (data.length === 0) {
      const res = await this.client.model.list({ location })
      data = Array.isArray(res.data) ? res.data : []
    }
    const seen = new Set<string>()
    const models: ModelInfo[] = []
    for (const model of data) {
      if (model.enabled === false) continue
      const key = modelKey(model)
      if (seen.has(key)) continue
      seen.add(key)
      models.push(model)
    }
    const freeModels = models.filter(isFreeModel)
    if (freeModels.length === 0) {
      console.warn("[relay] no free models reported by server; falling back to all enabled models")
    }
    const usable = freeModels.length > 0 ? freeModels : models
    return usable.sort((a, b) => modelKey(a).localeCompare(modelKey(b)))
  }

  private async resolveFreeModel(): Promise<ModelPreference | undefined> {
    try {
      const models = (await this.getEnabledModels()).filter(isFreeModel)
      if (models.length === 0) return undefined
      for (const id of FREE_MODEL_PRIORITY) {
        const match = models.find((m) => m.id.toLowerCase() === id)
        if (match) return { id: match.id, providerID: match.providerID }
      }
      const first = models[0]
      return first ? { id: first.id, providerID: first.providerID } : undefined
    } catch {
      return undefined
    }
  }

  private async getVisibleAgents(): Promise<AgentInfo[]> {
    const res = await this.client.agent.list({ location: { directory: this.config.directory } })
    const all = Array.isArray(res.data) ? res.data : []
    let agents = all.filter((agent) => !agent.hidden && agent.mode !== "subagent")
    if (agents.length === 0) agents = all.filter((agent) => !agent.hidden)
    return agents.sort((a, b) => a.id.localeCompare(b.id))
  }

  // ------------------------------------------------------------ permissions

  private permissionPromptText(request: PermissionRequestLike): string {
    const lines = [
      "🔐 <b>طلب صلاحية من OpenCode</b>",
      "",
      `الإجراء: <code>${escapeHtml(request.action)}</code>`,
    ]
    const resources = Array.isArray(request.resources) ? request.resources : []
    if (resources.length > 0) {
      lines.push(resources.length === 1 ? "المورد المطلوب:" : "الموارد المطلوبة:")
      for (const resource of resources.slice(0, 8)) {
        lines.push(`• <code>${escapeHtml(shorten(resource, 300))}</code>`)
      }
      if (resources.length > 8) lines.push(`• … و${resources.length - 8} موارد أخرى`)
    }
    if (request.save && request.save.length > 0) {
      lines.push(
        "",
        `قواعد قابلة للحفظ الدائم: <code>${escapeHtml(shorten(request.save.join("، "), 200))}</code>`,
      )
    }
    if (request.message) lines.push("", escapeHtml(shorten(request.message, 400)))
    return lines.join("\n")
  }

  private async onPermissionAsked(request: PermissionRequestLike): Promise<void> {
    const chatId = this.state.chatForSession(request.sessionID)
    if (chatId === undefined) return
    const requestKey = `${request.sessionID}\u0000${request.id}`
    if (this.pendingByRequest.has(requestKey)) return
    let key = ""
    do {
      key = crypto.randomBytes(4).toString("hex")
    } while (this.pendingByKey.has(key))
    const baseText = this.permissionPromptText(request)
    const pending: PendingPermission = {
      key,
      sessionID: request.sessionID,
      requestID: request.id,
      chatId,
      createdAt: Date.now(),
      resolved: false,
      baseText,
    }
    // Register before awaiting so a duplicate event cannot send a second prompt.
    this.pendingByKey.set(key, pending)
    this.pendingByRequest.set(requestKey, pending)
    const keyboard = new InlineKeyboard()
      .text("✅ السماح مرة واحدة", `${PERMISSION_PREFIX}:${key}:once`)
      .text("✅ السماح دائمًا", `${PERMISSION_PREFIX}:${key}:always`)
      .row()
      .text("❌ رفض", `${PERMISSION_PREFIX}:${key}:reject`)
    try {
      const sent = await this.apiCall(
        () =>
          this.bot.api.sendMessage(chatId, baseText, {
            parse_mode: "HTML",
            link_preview_options: { is_disabled: true },
            reply_markup: keyboard,
          }),
        "sendMessage permission",
      )
      pending.messageId = sent.message_id
    } catch (err) {
      console.warn(`[relay] could not send permission prompt to chat ${chatId}: ${errorMessage(err)}`)
      this.pendingByKey.delete(key)
      this.pendingByRequest.delete(requestKey)
    }
  }

  private async restorePendingPermissions(): Promise<void> {
    try {
      const res = await this.client.permission.request.list({
        location: { directory: this.config.directory },
      })
      const requests = Array.isArray(res.data) ? res.data : []
      for (const request of requests) {
        if (this.state.chatForSession(request.sessionID) === undefined) continue
        await this.onPermissionAsked({
          id: request.id,
          sessionID: request.sessionID,
          action: request.action,
          resources: request.resources,
          ...(request.save ? { save: request.save } : {}),
          ...(request.message ? { message: request.message } : {}),
        })
      }
    } catch (err) {
      console.warn(`[relay] could not restore pending permissions: ${errorMessage(err)}`)
    }
  }

  private async onPermissionReplied(
    sessionID: string,
    requestID: string,
    reply: string,
  ): Promise<void> {
    const pending = this.pendingByRequest.get(`${sessionID}\u0000${requestID}`)
    if (!pending || pending.resolved) return
    pending.resolved = true
    pending.resolvedBy = "external"
    const decision: PermissionDecision | undefined =
      reply === "once" || reply === "always" || reply === "reject" ? reply : undefined
    if (decision) pending.decision = decision
    const label = decision ? `: ${decisionLabel(decision)}` : ""
    await this.finishPermissionMessage(pending, `ℹ️ تم الرد على هذا الطلب من خارج تيليجرام${label}.`)
  }

  private async finishPermissionMessage(pending: PendingPermission, statusLine: string): Promise<void> {
    const messageId = pending.messageId
    if (messageId === undefined) return
    const text = `${pending.baseText}\n\n${escapeHtml(statusLine)}`
    try {
      await this.apiCall(
        () =>
          this.bot.api.editMessageText(pending.chatId, messageId, text, {
            parse_mode: "HTML",
            link_preview_options: { is_disabled: true },
            reply_markup: { inline_keyboard: [] },
          }),
        "editMessageText permission",
      )
    } catch (err) {
      if (isNotModified(err) || isMessageGone(err)) return
      console.warn(`[relay] permission message edit failed: ${errorMessage(err)}`)
      try {
        await this.bot.api.editMessageReplyMarkup(pending.chatId, messageId, {
          reply_markup: { inline_keyboard: [] },
        })
      } catch {
        // message is gone or too old
      }
    }
  }

  private async expirePermission(pending: PendingPermission): Promise<void> {
    const requestKey = `${pending.sessionID}\u0000${pending.requestID}`
    if (pending.resolved) {
      this.pendingByKey.delete(pending.key)
      this.pendingByRequest.delete(requestKey)
      return
    }
    pending.resolved = true
    pending.resolvedBy = "expired"
    await this.finishPermissionMessage(pending, "⌛ انتهت صلاحية هذا الطلب.").catch(() => undefined)
  }

  private async onCallbackQuery(ctx: Context): Promise<void> {
    try {
      const data = ctx.callbackQuery?.data
      if (typeof data !== "string" || !data.startsWith(`${PERMISSION_PREFIX}:`)) {
        await this.answerCallback(ctx, "إجراء غير معروف.")
        return
      }
      const parts = data.split(":")
      const key = parts[1] ?? ""
      const decisionRaw = parts[2] ?? ""
      const decision: PermissionDecision | undefined =
        decisionRaw === "once" || decisionRaw === "always" || decisionRaw === "reject"
          ? decisionRaw
          : undefined
      if (!key || !decision) {
        await this.answerCallback(ctx, "زر غير صالح.")
        return
      }
      if (!this.isAllowedUser(ctx.from?.id)) {
        await this.answerCallback(ctx, DENIED_TEXT, true)
        return
      }
      const pending = this.pendingByKey.get(key)
      if (!pending) {
        await this.answerCallback(ctx, "انتهت صلاحية هذا الطلب أو تم الرد عليه.", true)
        return
      }
      if (pending.resolved) {
        const expired = pending.resolvedBy === "expired"
        await this.answerCallback(
          ctx,
          expired ? "انتهت صلاحية هذا الطلب." : "تم الرد على هذا الطلب مسبقًا.",
        )
        await this.finishPermissionMessage(
          pending,
          expired ? "⌛ انتهت صلاحية هذا الطلب." : "ℹ️ تم الرد على هذا الطلب مسبقًا.",
        ).catch(() => undefined)
        return
      }
      pending.resolved = true
      pending.resolvedBy = "callback"
      pending.decision = decision
      await this.answerCallback(ctx, decision === "reject" ? "جارٍ رفض الطلب…" : "جارٍ السماح…")
      try {
        await this.client.permission.reply({
          sessionID: pending.sessionID,
          requestID: pending.requestID,
          decision,
        })
      } catch (err) {
        console.warn(`[relay] permission.reply failed: ${errorMessage(err)}`)
        await this.finishPermissionMessage(
          pending,
          `⚠️ تعذّر تنفيذ الرد: ${shorten(friendlyError(err), 250)}`,
        ).catch(() => undefined)
        return
      }
      await this.finishPermissionMessage(pending, decisionStatus(decision)).catch(() => undefined)
    } catch (err) {
      console.error(`[bot] callback handler error: ${errorMessage(err)}`)
    }
  }

  private async answerCallback(ctx: Context, text: string, showAlert = false): Promise<void> {
    const id = ctx.callbackQuery?.id
    if (!id) return
    try {
      await this.bot.api.answerCallbackQuery(id, { text, show_alert: showAlert })
    } catch {
      // callback query may be too old
    }
  }

  // ----------------------------------------------------- forced finalization

  private scheduleForcedFinalize(run: ActiveRun, delayMs: number): void {
    if (run.forceTimer) clearTimeout(run.forceTimer)
    const started = Date.now()
    const check = async (): Promise<void> => {
      run.forceTimer = undefined
      if (run.finalized || run.finalizing) return
      if (!run.terminal) {
        run.terminal = {
          outcome: "interrupted",
          reason: "user",
          authoritative: false,
          at: Date.now(),
        }
      }
      if (run.sessionId) {
        try {
          const active = await this.client.session.active()
          if (
            active &&
            typeof active === "object" &&
            run.sessionId in active &&
            Date.now() - started < 10_000
          ) {
            run.forceTimer = setTimeout(() => {
              void check()
            }, 1200)
            return
          }
        } catch {
          // fall through and finalize from persisted messages
        }
      }
      if (!run.finalized && !run.finalizing) void this.finalizeRun(run)
    }
    run.forceTimer = setTimeout(() => {
      void check()
    }, delayMs)
  }

  // ---------------------------------------------------- launch glue helpers

  /** Runs after channel init: kick off the event loop and wire its callbacks. */
  startEventLoop(loop: (relay: TelegramRelay) => Promise<void>): void {
    void loop(this).catch((err) => console.error(`[opencode] event loop stopped: ${errorMessage(err)}`))
  }
}

interface PermissionRequestLike {
  id: string
  sessionID: string
  action: string
  resources: string[]
  save?: string[]
  message?: string
}
