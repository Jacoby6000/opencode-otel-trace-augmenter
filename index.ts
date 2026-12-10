import { Plugin } from "@opencode/plugin/effect"
import { Effect, Exit, Option, type Tracer } from "effect"
import { projectAttributes } from "./git.ts"
import { estimateContext, shellStatements } from "./context.ts"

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
          for (const [index, statement] of shellStatements(shell.input).entries()) {
            span.event("opencode.shell.statement.submitted", span.status.startTime, {
              "opencode.shell.command": statement.name,
              "opencode.shell.index": index + 1,
              "opencode.shell.estimated_tokens.command": statement.commandTokens,
            })
          }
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
      const attributes = inherited ?? (yield* Effect.promise(() => projectAttributes(directory)))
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
            target.event("opencode.context.tool_usage", target.status.startTime, {
              "gen_ai.tool.name": name,
              [`${prefix}.tool_calls`]: usage.calls,
              [`${prefix}.tool_results`]: usage.results,
            })
          }
          for (const [bucket, tokens] of Object.entries(estimate.buckets)) {
            target.attribute(`${prefix}.bucket.${bucket}`, tokens)
          }
        }
        snapshots.set(target, attributes)
      }
    })
    yield* ctx.session.hook("model.request", (event) => augment(modelSpans, event.sessionID))
    yield* ctx.session.hook("http.request", (event) => augment(modelSpans, event.sessionID))
    yield* ctx.session.hook("experimental.ws.handshake", (event) => augment(modelSpans, event.sessionID))
    yield* ctx.tool.hook("execute.before", () => augment(toolSpans))
    yield* ctx.tool.hook("execute.after", (event) =>
      augment(toolSpans, undefined, event.tool === "shell" || event.tool === "bash" ? event : undefined))
  }),
})
