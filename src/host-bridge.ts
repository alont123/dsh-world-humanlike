/**
 * DSH 宿主桥接层：把 Cortico WorldHost（emit / log / store.range）无缝映射到 DSH Cordis 运行时。
 */

function makeDshUserMessage(identity: string, text: string): Record<string, unknown> {
  return {
    role: 'user',
    source: { kind: 'humanlike', identity },
    content: [{ type: 'text', text }],
  }
}

export interface DshLogger {
  info?: (...args: unknown[]) => void
  warn?: (...args: unknown[]) => void
  error?: (...args: unknown[]) => void
  debug?: (...args: unknown[]) => void
}

export interface DshSessionEventLike {
  seq?: number
  ts?: string | number
  type?: string
  role?: string
  message?: {
    role?: string
    content?: string | Array<{ type?: string; text?: string }>
    source?: { kind?: string; identity?: string }
  }
  content?: string | Array<{ type?: string; text?: string }>
  text?: string
}

export interface DshAgentLike {
  id: string
  session: {
    id?: string
    header?: { origin?: string; delegationDepth?: number }
    events?: readonly DshSessionEventLike[]
    listEvents?: () => readonly DshSessionEventLike[]
  }
  ctx: {
    fiber: { uid: number }
    plugin: (plugin: unknown) => { dispose: () => Promise<void> } & PromiseLike<unknown>
  }
  steer: (message: unknown) => void
  inject: (message: unknown) => void
}

export interface DshContextLike {
  logger?: DshLogger
  agents: {
    get: (id: string) => DshAgentLike | undefined
    list: () => DshAgentLike[]
    turnBoundaryOf?: (session: unknown) => { openTurnStartSeq: number | null; lastStepStartSeq: number | null }
  }
  sessions: {
    flush: (session: unknown) => Promise<boolean>
  }
  tools: {
    register: (def: unknown, opts?: unknown) => unknown
  }
  systemPrompt: {
    section: (def: {
      name: string
      order: number
      interpolate?: boolean
      text: string | ((ctx: { agent?: { id?: string } }) => string)
    }) => unknown
  }
  on: (event: string, listener: (...args: any[]) => void) => () => void
  effect: (fn: () => () => void | Promise<void>) => void
}

export interface EmittedWorldEvent {
  source?: string
  type: string
  text: string
  ts?: string
  origin?: 'internal' | 'external'
  delivery?: 'flush' | 'piggyback' | 'debounce'
  senderKey?: string
  meta?: Record<string, unknown>
}

/** 负责把人味子模块发出的主动事件（搭话/到点提醒/空闲/每日回顾）安全投递到 DSH 会话。 */
export class DshWakeQueue {
  private pending: Array<{ event: EmittedWorldEvent; resolve: () => void; reject: (err: unknown) => void }> = []
  private timer: ReturnType<typeof setTimeout> | undefined
  private stopped = false
  private chain: Promise<void> = Promise.resolve()

  constructor(
    private readonly ctx: DshContextLike,
    private readonly currentAgent: () => DshAgentLike | undefined,
    private readonly identity: string,
    private readonly debounceMs: number,
    private readonly isQuiet: () => boolean,
  ) {}

  push(event: EmittedWorldEvent, mode: 'flush' | 'piggyback' | 'debounce' = 'flush'): Promise<void> {
    if (this.stopped) return Promise.resolve()
    if (mode !== 'debounce' || this.isQuiet()) {
      return this.deliver([event], mode !== 'piggyback')
    }
    return new Promise<void>((resolve, reject) => {
      this.pending.push({ event, resolve, reject })
      if (!this.timer) {
        this.timer = setTimeout(() => {
          this.timer = undefined
          const batch = this.pending.splice(0)
          this.deliver(batch.map((b) => b.event), true)
            .then(() => batch.forEach((b) => b.resolve()))
            .catch((err) => batch.forEach((b) => b.reject(err)))
        }, this.debounceMs)
        this.timer.unref?.()
      }
    })
  }

  private deliver(events: EmittedWorldEvent[], wake: boolean): Promise<void> {
    const next = this.chain.then(async () => {
      if (this.stopped || !events.length) return
      const agent = this.currentAgent()
      if (!agent) return
      const body = events
        .map((e) => {
          const tag = e.origin === 'external' ? '外部线索' : '内在触发'
          return `[人味 · ${tag} · ${e.type}]\n${e.text}`
        })
        .join('\n\n')
      const msg = makeDshUserMessage(this.identity, body)
      if (wake && !this.isQuiet()) agent.steer(msg)
      else agent.inject(msg)
      try {
        await this.ctx.sessions.flush(agent.session)
      } catch (err) {
        this.ctx.logger?.warn?.(`[dsh-humanlike:${this.identity}] 会话刷盘失败：${String(err)}`)
      }
    })
    this.chain = next.catch(() => {})
    return next
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    for (const item of this.pending.splice(0)) item.resolve()
    await this.chain
  }
}

/** 从 DSH Session 事件提取纯文本，供 mind.digest / life.reach / crossWorld 读取。 */
export function extractTextFromSessionEvent(ev: DshSessionEventLike): string {
  if (typeof ev.text === 'string' && ev.text.trim()) return ev.text.trim()
  const content = ev.message?.content ?? ev.content
  if (typeof content === 'string') return content.trim()
  if (Array.isArray(content)) {
    return content
      .map((c) => (c && typeof c.text === 'string' ? c.text : ''))
      .filter(Boolean)
      .join('\n')
      .trim()
  }
  return ''
}

/** 构造与 Cortico WorldHost 兼容的 DSH 宿主适配对象。 */
export function createDshWorldHost(opts: {
  ctx: DshContextLike
  currentAgent: () => DshAgentLike | undefined
  wakeQueue: DshWakeQueue
  identity: string
  sessionId: string
  onRefreshPrompt: () => void
}): Record<string, unknown> {
  const { ctx, currentAgent, wakeQueue, identity, sessionId, onRefreshPrompt } = opts
  const makeLogger = (prefix: string) => {
    const l: Record<string, unknown> = {
      info: (msg: string) => ctx.logger?.info?.(`${prefix} ${msg}`),
      warn: (msg: string) => ctx.logger?.warn?.(`${prefix} ${msg}`),
      error: (msg: string) => ctx.logger?.error?.(`${prefix} ${msg}`),
      debug: (msg: string) => ctx.logger?.debug?.(`${prefix} ${msg}`),
      child: (scope: string) => makeLogger(`${prefix}:${scope}`),
    }
    return l
  }
  const logger = makeLogger(`[humanlike:${identity}]`) as {
    info: (msg: string) => void
    warn: (msg: string) => void
    error: (msg: string) => void
    debug: (msg: string) => void
    child: (scope: string) => unknown
  }

  return {
    log: logger,
    emit: (event: EmittedWorldEvent) => {
      const delivery = event.delivery ?? (event.origin === 'internal' && event.type.endsWith('.started') ? 'piggyback' : 'flush')
      void wakeQueue.push(event, delivery).catch((err) => {
        logger.warn(`投递事件 ${event.type} 失败：${String(err)}`)
      })
      onRefreshPrompt()
    },
    store: {
      range: async (query?: { origin?: string; fromTs?: string; toTs?: string; limit?: number }) => {
        const agent = currentAgent()
        if (!agent) return []
        const raw = typeof agent.session.listEvents === 'function'
          ? agent.session.listEvents()
          : (agent.session.events ?? [])
        const fromMs = query?.fromTs ? Date.parse(query.fromTs) : 0
        const toMs = query?.toTs ? Date.parse(query.toTs) : Number.POSITIVE_INFINITY
        const out: Array<Record<string, unknown>> = []
        for (const ev of raw) {
          const text = extractTextFromSessionEvent(ev)
          if (!text) continue
          const role = ev.message?.role ?? ev.role
          const isExternal = role === 'user' && ev.message?.source?.kind !== 'humanlike'
          if (query?.origin === 'external' && !isExternal) continue
          if (query?.origin === 'internal' && isExternal) continue
          const tsIso = typeof ev.ts === 'number'
            ? new Date(ev.ts).toISOString()
            : typeof ev.ts === 'string' && ev.ts
              ? ev.ts
              : new Date().toISOString()
          const tsMs = Date.parse(tsIso)
          if (Number.isFinite(fromMs) && tsMs < fromMs) continue
          if (Number.isFinite(toMs) && tsMs > toMs) continue
          out.push({
            id: String(ev.seq ?? out.length),
            ts: tsIso,
            origin: isExternal ? 'external' : 'internal',
            source: ev.message?.source?.kind ?? 'dsh',
            type: isExternal ? 'message' : 'dsh.event',
            senderKey: `dsh:c2c:${sessionId}`,
            text,
            meta: { sessionId },
          })
        }
        return query?.limit && query.limit > 0 ? out.slice(-query.limit) : out
      },
    },
  }
}
