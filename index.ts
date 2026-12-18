import { Plugin } from "@opencode/plugin/effect"
import { Effect, Exit, Option, type Tracer } from "effect"
import { projectAttributes } from "./git.ts"
import { estimateContext, shellBucket } from "./context.ts"
import { weeklyFromFrame, weeklyFromHeaders } from "./quota.ts"

// Only annotate session operations, never an enclosing server/request span that
// might be shared by unrelated work. OpenCode 2.4.x puts usage on the attempt.
const modelSpans = new Set(["SessionStep.attempt", "LLM.stream", "SessionModelRequest.prepare"])
const toolSpans = new Set(["Tool.execute", "Tool.durable.start", "Tool.durable.wait", "Tool.durable.cancel"])

export default Plugin.define({
  id: "opencode-otel-trace-augmenter",
  effect: (ctx) => Effect.gen(function* () {
    const snapshots = new WeakMap<Tracer.Span, Record<string, string>>()
    const estimates = new WeakMap<Tracer.Span, ReturnType<typeof estimateContext>>()
    type SessionID = Parameters<typeof ctx.session.get>[0]["sessionID"]
    const titles = new Map<SessionID, { title: string; expires: number }>()
    const lookupTitle = (sessionID: SessionID) => Effect.gen(function* () {
      const now = Date.now()
      const cached = titles.get(sessionID)
      if (cached && cached.expires > now) return cached.title
      const result = yield* Effect.exit(ctx.session.get({ sessionID }).pipe(Effect.timeout("500 millis")))
      const session: unknown = Exit.isSuccess(result) ? result.value : undefined
      let title: string = sessionID
      if (session && typeof session === "object") {
        const value = "data" in session ? session.data : session
        if (value && typeof value === "object" && "title" in value && typeof value.title === "string") {
          title = value.title.replace(/\s+/g, " ").trim() || sessionID
        }
      }
      titles.delete(sessionID)
      titles.set(sessionID, { title, expires: now + 30_000 })
      if (titles.size > 256) {
        const oldest = titles.keys().next()
        if (!oldest.done) titles.delete(oldest.value)
      }
      return title
    })
    // Preparation and attempt are siblings. Their logical step is unique even
    // across concurrent sessions; retries replace its snapshot during preparation.
    yield* ctx.session.hook("context", (prompt) => Effect.gen(function* () {
      let span: Tracer.AnySpan | undefined = Option.getOrUndefined(yield* Effect.option(Effect.currentSpan))
      while (span?._tag === "Span") {
        if (span.name === "SessionRunner.runStep") {
          if (span.sampled) {
            estimates.delete(span)
            // An unserializable extension value must not block the model request.
            const estimate = yield* Effect.option(Effect.try(() => estimateContext(prompt)))
            if (Option.isSome(estimate)) estimates.set(span, estimate.value)
          }
          break
        }
        span = Option.getOrUndefined(span.parent)
      }
    }))
    const augment = (names: Set<string>, sessionID?: SessionID, shell?: { id: string; input: unknown }) => Effect.gen(function* () {
      const current = yield* Effect.option(Effect.currentSpan)
      let span: Tracer.AnySpan | undefined = Option.getOrUndefined(current)
      const targets: Tracer.Span[] = []
      let inherited: Record<string, string> | undefined
      let estimate: ReturnType<typeof estimateContext> | undefined
      while (span?._tag === "Span") {
        if (shell && span.sampled && span.name === "Tool.execute" && span.attributes.get("gen_ai.tool.call.id") === shell.id) {
          const { input } = shell
          const command = typeof input === "object" && input !== null && "command" in input ? input.command : undefined
          span.attribute("opencode.tool.command", shellBucket(command).slice("shell.".length))
          shell = undefined
        }
        if (span.sampled && names.has(span.name) && !snapshots.has(span)) targets.push(span)
        // Attribute tools to the model step that requested them, even if a tool checks out another commit.
        if (span.name === "SessionStep.attempt") inherited = snapshots.get(span)
        if (span.name === "SessionRunner.runStep") estimate = estimates.get(span)
        span = Option.getOrUndefined(span.parent)
      }
      if (!targets.length) return
      const directory = ctx.location.directory
      const attributes = inherited ?? (yield* Effect.promise(() => projectAttributes(directory, ctx.location.project.canonical)))
      for (const target of targets) {
        target.attribute("location.directory", directory)
        for (const [key, value] of Object.entries(attributes)) target.attribute(key, value)
        if (target.name === "SessionStep.attempt" && estimate) {
          if (sessionID) {
            const title = yield* lookupTitle(sessionID)
            target.attribute("session.title", title)
            target.attribute("opencode.session.selector", `${title} [${sessionID}]`)
          }
          const prefix = "opencode.context.estimated_tokens"
          target.attribute(`${prefix}.standing`, estimate.standing)
          target.attribute(`${prefix}.total`, estimate.total)
          target.attribute(`${prefix}.tool_calls`, estimate.toolCalls)
          target.attribute(`${prefix}.tool_results`, estimate.toolResults)
          target.attribute("opencode.context.text_encoding", "o200k_base")
          for (const [name, usage] of estimate.byTool) {
            if (name === "shell") continue
            target.event("opencode.context.tool_usage", target.status.startTime, {
              "gen_ai.tool.name": name,
              [`${prefix}.tool_calls`]: usage.calls,
              [`${prefix}.tool_results`]: usage.results,
            })
          }
          for (const [bucket, usage] of estimate.byShell) {
            target.event("opencode.context.tool_usage", target.status.startTime, {
              "gen_ai.tool.name": "shell",
              "opencode.tool.command": bucket.slice("shell.".length),
              [`${prefix}.tool_calls`]: usage.calls,
              [`${prefix}.tool_results`]: usage.results,
            })
          }
          for (const [bucket, tokens] of Object.entries(estimate.buckets)) {
            target.attribute(`${prefix}.bucket.${bucket}`, tokens)
          }
          for (const [scope, tokens] of Object.entries(estimate.instructions)) {
            target.attribute(`${prefix}.instructions.${scope}`, tokens)
          }
        }
        snapshots.set(target, attributes)
      }
    })
    yield* ctx.session.hook("model.request", (event) => augment(modelSpans, event.sessionID))
    yield* ctx.session.hook("http.request", (event) => augment(modelSpans, event.sessionID))
    yield* ctx.session.hook("experimental.ws.handshake", (event) => augment(modelSpans, event.sessionID))
    const recordQuota = (quota: ReturnType<typeof weeklyFromHeaders>) => {
      if (!quota) return Effect.void
      return Effect.gen(function* () {
        let span: Tracer.AnySpan | undefined = Option.getOrUndefined(yield* Effect.option(Effect.currentSpan))
        while (span?._tag === "Span") {
          if (span.name === "SessionStep.attempt") {
            if (span.sampled) span.event("opencode.openai.weekly_quota", BigInt(Date.now()) * 1_000_000n, {
              "opencode.openai.weekly.remaining_percent": quota.remaining,
              ...(quota.resetAt !== undefined && { "opencode.openai.weekly.reset_unix_seconds": quota.resetAt }),
            })
            break
          }
          span = Option.getOrUndefined(span.parent)
        }
      })
    }
    yield* ctx.session.hook("http.response", event =>
      event.model.providerID === "openai" ? recordQuota(weeklyFromHeaders(event.response.headers)) : Effect.void)
    yield* ctx.session.hook("experimental.ws.receive", event =>
      event.model.providerID === "openai" ? recordQuota(weeklyFromFrame(event.frame)) : Effect.void)
    yield* ctx.tool.hook("execute.before", () => augment(toolSpans))
    yield* ctx.tool.hook("execute.after", (event) =>
      augment(toolSpans, undefined, event.tool === "shell" ? event : undefined))
  }),
})
