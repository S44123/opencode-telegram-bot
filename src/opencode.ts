import { OpenCode, type OpenCodeClient } from "@opencode/client"
import type { OpenCodeEvent } from "@opencode/client"
import { Service, type Endpoint } from "@opencode/client/service"
import type { Config } from "./config.ts"

export interface OpenCodeConnection {
  client: OpenCodeClient
  baseUrl: string
  /** "configured" when OPENCODE_URL was supplied, "service" for the auto-discovered local service. */
  source: "configured" | "service"
}

/** Events the relay cares about; everything else is filtered out server-side. */
export const EVENT_TYPES = [
  "server.connected",
  "session.text.delta",
  "session.text.ended",
  "session.tool.called",
  "session.tool.success",
  "session.tool.failed",
  "session.step.started",
  "session.step.failed",
  "session.retry.scheduled",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.idle",
  "permission.asked",
  "permission.replied",
] as const

export function basicAuthHeader(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string") return err
  try {
    return JSON.stringify(err)
  } catch {
    return String(err)
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done(): void {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }
    signal.addEventListener("abort", done, { once: true })
  })
}

/**
 * Resolves which OpenCode server to talk to:
 * - OPENCODE_URL (with optional Basic auth) when configured;
 * - otherwise the local OpenCode service, started on demand if needed.
 */
export async function connectOpenCode(config: Config): Promise<OpenCodeConnection> {
  if (config.opencodeUrl) {
    const headers: Record<string, string> = {}
    if (config.opencodePassword) {
      headers.Authorization = basicAuthHeader(config.opencodeUsername, config.opencodePassword)
    }
    const client = OpenCode.make({ baseUrl: config.opencodeUrl, headers })
    return { client, baseUrl: config.opencodeUrl, source: "configured" }
  }

  let endpoint: Endpoint | undefined = await Service.discover()
  if (!endpoint) {
    console.log("[opencode] local service not running; starting it...")
    endpoint = await Service.ensure({
      onStart: (reason, previousVersion) =>
        console.log(
          `[opencode] starting local service (${reason}${previousVersion ? `, previous ${previousVersion}` : ""})`,
        ),
    })
  }
  const headers = Service.headers(endpoint)
  const client = OpenCode.make({ baseUrl: endpoint.url, headers })
  return { client, baseUrl: endpoint.url, source: "service" }
}

/** Verifies the server answers and returns its version string. */
export async function checkServer(client: OpenCodeClient): Promise<string> {
  const info = await client.server.info({ signal: AbortSignal.timeout(10_000) })
  return info.version
}

export interface EventLoopOptions {
  onEvent: (event: OpenCodeEvent) => void
  /** Called when the event stream connects or drops. */
  onStatus?: (connected: boolean) => void
  signal: AbortSignal
}

type SubscribeFn = (options: {
  types?: ReadonlyArray<string>
  signal?: AbortSignal
}) => AsyncIterable<OpenCodeEvent>

/**
 * Keeps a single SSE subscription open and reconnects with exponential backoff.
 * The promise resolves once `signal` is aborted.
 */
export async function runEventLoop(client: OpenCodeClient, options: EventLoopOptions): Promise<void> {
  const { signal } = options
  const subscribe = client.event.subscribe as unknown as SubscribeFn
  let connected = false
  const setConnected = (value: boolean): void => {
    if (connected === value) return
    connected = value
    options.onStatus?.(value)
  }

  let backoff = 1000
  while (!signal.aborted) {
    let received = false
    try {
      const stream = subscribe({ types: [...EVENT_TYPES], signal })
      for await (const event of stream) {
        if (signal.aborted) break
        received = true
        backoff = 1000
        setConnected(true)
        if (event.type === "server.connected") continue
        try {
          options.onEvent(event)
        } catch (err) {
          console.error(`[opencode] event handler failed (${event.type}): ${errorMessage(err)}`)
        }
      }
    } catch (err) {
      if (signal.aborted) break
      console.warn(`[opencode] event stream error: ${errorMessage(err)}`)
    } finally {
      setConnected(false)
    }
    if (signal.aborted) break
    if (received) backoff = 1000
    console.warn(`[opencode] event stream closed; reconnecting in ${backoff}ms`)
    await sleep(backoff, signal)
    backoff = Math.min(backoff * 2, 15_000)
  }
  setConnected(false)
}
