import { Plugin } from "@opencode/plugin"

type Ctx = Plugin.Context
type SessionInfo = Awaited<ReturnType<Ctx["session"]["get"]>>
type SessionID = SessionInfo["id"]

const MAX_DEPTH = 32
const MAX_SESSIONS = 100

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function safeStringify(value: unknown): string {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

function trunc(text: string, max: number): string {
  const clean = text.replace(/\r\n/g, "\n").trim()
  return clean.length > max ? `${clean.slice(0, max)}… [truncated ${clean.length - max} chars]` : clean
}

function timeMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (value instanceof Date) return value.getTime()
  if (typeof value === "string") {
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? undefined : parsed
  }
  return undefined
}

function fmtTime(value: unknown): string {
  const ms = timeMs(value)
  return ms === undefined ? "?" : new Date(ms).toISOString()
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.floor(value)))
}

type SessionStatus = "running" | "idle" | "unknown" | `finished:${string}`

function statusOf(info: SessionInfo): SessionStatus {
  if (info.outcome) return `finished:${info.outcome}`
  const time = asRecord(info.time) ?? {}
  const busy = timeMs(time.busy)
  const idle = timeMs(time.idle)
  if (busy !== undefined && (idle === undefined || busy >= idle)) return "running"
  if (idle !== undefined) return "idle"
  return "unknown"
}

function summarizeSession(info: SessionInfo, depth = 0): string {
  const time = asRecord(info.time) ?? {}
  const model = info.model ? `${info.model.providerID}/${info.model.id}` : "?"
  const tokens = asRecord(info.tokens)
  const tokenText =
    tokens === undefined
      ? "?"
      : `in=${String(tokens.input ?? "?")} out=${String(tokens.output ?? "?")} reasoning=${String(tokens.reasoning ?? "?")}`
  const parts = [
    `${"  ".repeat(depth)}- ${info.id}`,
    info.title ? `"${info.title}"` : "(untitled)",
    `agent=${info.agent ?? "?"}`,
    `model=${model}`,
    `status=${statusOf(info)}`,
    `updated=${fmtTime(time.updated)}`,
    `tokens[${tokenText}]`,
    `cost=${String(info.cost)}`,
  ]
  return parts.join(" ")
}

function summarizeMessage(raw: unknown): string {
  const msg = asRecord(raw)
  if (!msg) return "- (non-object message)"
  const type = typeof msg.type === "string" ? msg.type : "message"
  const shortID = typeof msg.id === "string" ? msg.id.slice(-8) : "?"
  const time = asRecord(msg.time)
  const stamp = time?.created !== undefined ? `${fmtTime(time.created)} ` : ""
  const head = `- [${stamp}${type} ${shortID}]`

  const textLine = (value: unknown, max = 600): string | undefined => {
    return typeof value === "string" && value.trim() ? trunc(value, max) : undefined
  }

  switch (type) {
    case "user":
    case "synthetic":
    case "system":
    case "skill": {
      return `${head} ${textLine(msg.text) ?? trunc(safeStringify(msg), 400)}`
    }
    case "assistant": {
      const lines: string[] = []
      const content = Array.isArray(msg.content) ? msg.content : []
      for (const partRaw of content) {
        const part = asRecord(partRaw)
        if (!part) continue
        if (part.type === "text") {
          const line = textLine(part.text)
          if (line) lines.push(line)
        } else if (part.type === "tool") {
          const state = asRecord(part.state) ?? {}
          const name = typeof part.name === "string" ? part.name : "tool"
          let line = `tool:${name} (${String(state.status ?? "unknown")})`
          const error = asRecord(state.error)
          if (error?.message !== undefined) {
            line += ` ERROR ${trunc(safeStringify(error.message), 300)}`
          } else if (state.status === "running" || state.status === "streaming") {
            if (state.input !== undefined) line += ` input=${trunc(safeStringify(state.input), 200)}`
          }
          lines.push(line)
        }
        // Reasoning content is intentionally omitted: progress summaries should
        // stay compact and should not pull chain-of-thought into the parent.
      }
      const error = asRecord(msg.error)
      if (error?.message !== undefined) lines.push(`ERROR ${trunc(safeStringify(error.message), 300)}`)
      return lines.length > 0 ? `${head}\n${lines.map((line) => `  ${line}`).join("\n")}` : `${head} (no text or tool content)`
    }
    case "shell": {
      const status = typeof msg.status === "string" ? msg.status : "unknown"
      const command = textLine(msg.command, 200) ?? "(command unavailable)"
      const output = textLine(msg.output, 400)
      return `${head} shell:${status} ${command}${output ? `\n  output: ${output}` : ""}`
    }
    default: {
      const topic =
        textLine(msg.text, 300) ??
        (typeof msg.description === "string" ? trunc(msg.description, 300) : undefined)
      return topic ? `${head} ${topic}` : `${head} (${type})`
    }
  }
}

/**
 * Resolve a target session and prove it descends from the calling session.
 * Every tool goes through this so a session can only inspect or steer its own
 * subagent subtree — never siblings, ancestors, or unrelated sessions.
 */
async function requireDescendant(ctx: Ctx, caller: SessionID, targetID: unknown): Promise<SessionInfo> {
  if (typeof targetID !== "string" || targetID.length === 0) {
    throw new Error("sessionID (non-empty string) is required")
  }
  const target = targetID as SessionID
  if (target === caller) {
    throw new Error("sessionID must identify a descendant subagent session, not the calling session itself")
  }
  const targetInfo = await ctx.session.get({ sessionID: target })
  let current: SessionInfo = targetInfo
  const seen = new Set<string>([target])
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const parent = current.parentID
    if (!parent) break
    if (parent === caller) return targetInfo
    if (seen.has(parent)) break
    seen.add(parent)
    try {
      current = await ctx.session.get({ sessionID: parent })
    } catch {
      break
    }
  }
  throw new Error(
    `Session ${targetID} is not a descendant of the calling session ${caller}; refusing to access it.`,
  )
}

async function listSessionsOf(ctx: Ctx, parentID: SessionID, signal?: AbortSignal): Promise<SessionInfo[]> {
  const page = await ctx.session.list({ parentID, limit: MAX_SESSIONS, order: "asc" }, signal ? { signal } : undefined)
  return [...page.data]
}

export default Plugin.define({
  id: "esuyo-opencode-subagent-control",
  async setup(ctx) {
    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "subagent_control",
        description:
          "Inspect and steer descendant subagent sessions of the calling session: list the subagent tree, check status and recent activity, and send steer/queue messages.",
      })

      editor.add({
        name: "list_children",
        description:
          "List subagent sessions spawned by the calling session (direct children, or the whole descendant tree when recursive is true), with agent, model, status, and token/cost summaries.",
        input: {
          type: "object",
          properties: {
            recursive: { type: "boolean", description: "Include descendants beyond direct children (default false)." },
            limit: { type: "number", description: "Maximum sessions to return, 1-100 (default 50)." },
          },
          required: [],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (input, context) => {
          const args = (input ?? {}) as { recursive?: unknown; limit?: unknown }
          const recursive = args.recursive === true
          const limit = clampInt(args.limit, 50, 1, MAX_SESSIONS)
          const caller = context.sessionID

          const direct = await listSessionsOf(ctx, caller, context.signal)
          if (!recursive) {
            const rows = direct.slice(0, limit).map((info) => summarizeSession(info))
            return {
              content: [
                `Direct subagent children of ${caller} (${rows.length}${direct.length > limit ? ` of ${direct.length}` : ""}):`,
                ...rows,
                ...(rows.length === 0 ? ["(none)"] : []),
              ].join("\n"),
            }
          }

          const lines: string[] = [`Subagent tree under ${caller}:`]
          const queue: Array<{ info: SessionInfo; depth: number }> = direct.map((info) => ({ info, depth: 0 }))
          let shown = 0
          while (queue.length > 0 && shown < limit) {
            const { info, depth } = queue.shift()!
            lines.push(summarizeSession(info, depth))
            shown++
            const children = await listSessionsOf(ctx, info.id, context.signal)
            for (const child of children) queue.push({ info: child, depth: depth + 1 })
          }
          if (shown === 0) lines.push("(none)")
          if (shown >= limit) lines.push(`(stopped at limit=${limit})`)
          return { content: lines.join("\n") }
        },
      })

      editor.add({
        name: "child_status",
        description:
          "Status of one descendant subagent session: agent/model, running/idle/finished state, tokens/cost, pending permission requests (surfaced only, never answered), and the most recent message summaries.",
        input: {
          type: "object",
          properties: {
            sessionID: { type: "string", description: "ID of a descendant subagent session (see list_children)." },
            recent: { type: "number", description: "Number of recent messages to summarize, 0-20 (default 5)." },
          },
          required: ["sessionID"],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (input, context) => {
          const args = (input ?? {}) as { sessionID?: unknown; recent?: unknown }
          const recent = clampInt(args.recent, 5, 0, 20)
          const info = await requireDescendant(ctx, context.sessionID, args.sessionID)

          const pending = await ctx.permission.list({ sessionID: info.id }, { signal: context.signal })
          const pendingLines =
            pending.length === 0
              ? ["Pending permission requests: none"]
              : [
                  `Pending permission requests (${pending.length}) — surface these to the user; this plugin never answers them:`,
                  ...pending.map((request) => {
                    const resources = request.resources.length > 0 ? ` resources=${request.resources.join(",")}` : ""
                    const message = request.message ? ` message=${trunc(request.message, 200)}` : ""
                    return `- ${request.id} ${request.action}${resources}${message}`
                  }),
                ]

          let activity = "(no recent messages requested)"
          if (recent > 0) {
            const messages: unknown[] = await ctx.session.context(
              { sessionID: info.id },
              { signal: context.signal },
            )
            const tail = messages.slice(-recent)
            activity =
              tail.length === 0
                ? "Recent messages: (none)"
                : `Recent messages (last ${tail.length} of ${messages.length}):\n${tail.map(summarizeMessage).join("\n")}`
          }

          return { content: [summarizeSession(info), ...pendingLines, "", activity].join("\n") }
        },
      })

      editor.add({
        name: "child_activity",
        description:
          "Messages from a descendant subagent session since this plugin last reported on it (per calling-session + target cursor stored by the plugin). On the first call for a pair, returns the latest `limit` messages. Advances the cursor past the messages shown.",
        input: {
          type: "object",
          properties: {
            sessionID: { type: "string", description: "ID of a descendant subagent session (see list_children)." },
            limit: { type: "number", description: "Maximum messages to return, 1-50 (default 20)." },
          },
          required: ["sessionID"],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (input, context) => {
          const args = (input ?? {}) as { sessionID?: unknown; limit?: unknown }
          const limit = clampInt(args.limit, 20, 1, 50)
          const info = await requireDescendant(ctx, context.sessionID, args.sessionID)

          const messages: unknown[] = await ctx.session.context(
            { sessionID: info.id },
            { signal: context.signal },
          )

          const cursorKey = `cursor:${context.sessionID}:${info.id}`
          const stored = await ctx.storage.get(cursorKey)
          const storedRecord = asRecord(stored)
          const storedID =
            typeof stored === "string" ? stored : typeof storedRecord?.messageID === "string" ? storedRecord.messageID : undefined

          const notes: string[] = []
          let start: number
          let end: number
          let storedIndex = -1
          if (storedID !== undefined) {
            for (let i = 0; i < messages.length; i++) {
              if (asRecord(messages[i])?.id === storedID) storedIndex = i
            }
          }

          if (storedIndex >= 0) {
            start = storedIndex + 1
            end = Math.min(messages.length, start + limit)
            if (end < messages.length) notes.push(`More messages remain after this batch; call again to continue.`)
          } else {
            if (storedID !== undefined) {
              notes.push("Stored cursor no longer matches history (rewrite/compaction?); showing the latest messages instead.")
            }
            end = messages.length
            start = Math.max(0, end - limit)
          }

          const shown = messages.slice(start, end)
          const last = shown.length > 0 ? asRecord(shown[shown.length - 1]) : undefined
          const lastID = last && typeof last.id === "string" ? last.id : undefined
          if (lastID) await ctx.storage.set(cursorKey, { messageID: lastID, updatedAt: Date.now() })

          return {
            content: [
              `Activity for ${info.id} (${info.agent ?? "?"}): ${shown.length} message(s) shown of ${messages.length} total.`,
              ...notes.map((note) => `Note: ${note}`),
              ...(shown.length > 0 ? shown.map(summarizeMessage) : ["(nothing new since last report)"]),
              `Cursor: ${lastID ?? (storedID ?? "none")}`,
            ].join("\n"),
          }
        },
      })

      editor.add({
        name: "child_send",
        description:
          "Send a message to a descendant subagent session. delivery=steer (default) is delivered before its next model call, even mid-work; delivery=queue waits until its current work finishes, then delivers one queued item at a time. Gated by the subagent_control.send permission action for the calling session.",
        input: {
          type: "object",
          properties: {
            sessionID: { type: "string", description: "ID of a descendant subagent session (see list_children)." },
            text: { type: "string", description: "Message text to send." },
            delivery: {
              type: "string",
              enum: ["steer", "queue"],
              description: "steer = before next model call (default); queue = after current work finishes.",
            },
            id: {
              type: "string",
              description: "Optional client message ID; resending the same ID returns the original item instead of duplicating.",
            },
          },
          required: ["sessionID", "text"],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (input, context) => {
          const args = (input ?? {}) as {
            sessionID?: unknown
            text?: unknown
            delivery?: unknown
            id?: unknown
          }
          if (typeof args.text !== "string" || args.text.trim().length === 0) {
            throw new Error("text (non-empty string) is required")
          }
          const delivery = args.delivery === "queue" ? "queue" : "steer"
          const info = await requireDescendant(ctx, context.sessionID, args.sessionID)
          const targetStatus = statusOf(info)

          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            action: "subagent_control.send",
            resources: [info.id],
            source: { type: "tool", messageID: context.messageID, id: context.id },
            metadata: { targetSessionID: info.id, delivery },
          })

          const sent = await ctx.session.prompt(
            {
              sessionID: info.id,
              text: args.text,
              delivery,
              ...(typeof args.id === "string" && args.id.length > 0 ? { id: args.id } : {}),
              metadata: {
                source: "esuyo-opencode-subagent-control",
                fromSessionID: context.sessionID,
                delivery,
              },
            },
            { signal: context.signal },
          )
          const sentRecord = asRecord(sent)
          const inboxID = typeof sentRecord?.id === "string" ? sentRecord.id : "(unknown)"
          const finishedNote = targetStatus.startsWith("finished:")
            ? ` Note: target status was ${targetStatus}; this message starts a new round of work.`
            : ""
          return {
            content: `Sent (${delivery}) to ${info.id} (${info.agent ?? "?"}${info.title ? `, "${info.title}"` : ""}); inbox item ${inboxID}.${finishedNote}`,
          }
        },
      })

      editor.add({
        name: "children_send",
        description:
          "Send the same message to multiple descendant subagent sessions at once — e.g. telling all active agents to switch to a different server or endpoint. With no sessionIDs, targets every direct child of the calling session that has not finished; finished children are skipped and reported. Explicit sessionIDs are always sent, even to a finished session (which starts a new round). One permission assert (subagent_control.send) covers the whole batch with all target IDs as resources. delivery=steer (default) lands before each agent's next model call; delivery=queue waits for current work to finish.",
        input: {
          type: "object",
          properties: {
            text: { type: "string", description: "Message text to send to every target." },
            delivery: {
              type: "string",
              enum: ["steer", "queue"],
              description: "steer = before next model call (default); queue = after current work finishes.",
            },
            sessionIDs: {
              type: "array",
              items: { type: "string" },
              description: "Optional explicit descendant session IDs. Omit to broadcast to all active (unfinished) direct children.",
            },
          },
          required: ["text"],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (input, context) => {
          const args = (input ?? {}) as { text?: unknown; delivery?: unknown; sessionIDs?: unknown }
          if (typeof args.text !== "string" || args.text.trim().length === 0) {
            throw new Error("text (non-empty string) is required")
          }
          const delivery = args.delivery === "queue" ? "queue" : "steer"
          const caller = context.sessionID

          const explicit = [...new Set(
            Array.isArray(args.sessionIDs)
              ? args.sessionIDs.filter((value): value is string => typeof value === "string" && value.length > 0)
              : [],
          )]
          const targets: SessionInfo[] = []
          const skipped: string[] = []
          if (explicit.length > 0) {
            for (const id of explicit) targets.push(await requireDescendant(ctx, caller, id))
          } else {
            for (const info of await listSessionsOf(ctx, caller, context.signal)) {
              if (statusOf(info).startsWith("finished:")) skipped.push(info.id)
              else targets.push(info)
            }
          }

          if (targets.length === 0) {
            return {
              content: [
                "No active direct subagent children to message.",
                ...(skipped.length > 0 ? [`Skipped finished: ${skipped.join(", ")}`] : []),
              ].join("\n"),
            }
          }

          await ctx.permission.assert({
            sessionID: caller,
            agent: context.agent,
            action: "subagent_control.send",
            resources: targets.map((info) => info.id),
            source: { type: "tool", messageID: context.messageID, id: context.id },
            metadata: { targetSessionIDs: targets.map((info) => info.id), delivery, broadcast: true },
          })

          const lines: string[] = []
          for (const info of targets) {
            try {
              const sent = await ctx.session.prompt(
                {
                  sessionID: info.id,
                  text: args.text,
                  delivery,
                  metadata: {
                    source: "esuyo-opencode-subagent-control",
                    fromSessionID: caller,
                    delivery,
                    broadcast: true,
                  },
                },
                { signal: context.signal },
              )
              const sentRecord = asRecord(sent)
              const inboxID = typeof sentRecord?.id === "string" ? sentRecord.id : "(unknown)"
              const finishedNote = statusOf(info).startsWith("finished:")
                ? " (target had finished; this starts a new round)"
                : ""
              lines.push(`sent (${delivery}) ${info.id} (${info.agent ?? "?"}); inbox item ${inboxID}.${finishedNote}`)
            } catch (error) {
              lines.push(`FAILED ${info.id}: ${trunc(error instanceof Error ? error.message : safeStringify(error), 200)}`)
            }
          }
          for (const id of skipped) lines.push(`skipped finished ${id}`)

          return { content: lines.join("\n") }
        },
      })
    })
  },
})
