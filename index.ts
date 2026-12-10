import { Plugin } from "@opencode/plugin/effect"
import { Effect, Option, type Tracer } from "effect"
import { projectAttributes } from "./git.ts"

// Only annotate session operations, never an enclosing server/request span that
// might be shared by unrelated work. OpenCode 2.4.x puts usage on the attempt.
const modelSpans = new Set(["SessionStep.attempt", "LLM.stream", "SessionModelRequest.prepare"])
const toolSpans = new Set(["Tool.execute", "Tool.durable.start", "Tool.durable.wait", "Tool.durable.cancel"])

export default Plugin.define({
  id: "opencode-otel-trace-augmenter",
  effect: (ctx) => Effect.gen(function* () {
    const snapshots = new WeakMap<Tracer.Span, Record<string, string>>()
    const augment = (names: Set<string>) => Effect.gen(function* () {
      const current = yield* Effect.option(Effect.currentSpan)
      let span: Tracer.AnySpan | undefined = Option.getOrUndefined(current)
      const targets: Tracer.Span[] = []
      let inherited: Record<string, string> | undefined
      while (span?._tag === "Span") {
        if (span.sampled && names.has(span.name) && !snapshots.has(span)) targets.push(span)
        // Attribute tools to the model step that requested them, even if a tool checks out another commit.
        if (span.name === "SessionStep.attempt") inherited = snapshots.get(span)
        span = Option.getOrUndefined(span.parent)
      }
      if (!targets.length) return
      const directory = ctx.location.directory
      const attributes = inherited ?? (yield* Effect.promise(() => projectAttributes(directory)))
      for (const target of targets) {
        target.attribute("location.directory", directory)
        for (const [key, value] of Object.entries(attributes)) target.attribute(key, value)
        snapshots.set(target, attributes)
      }
    })
    yield* ctx.session.hook("model.request", () => augment(modelSpans))
    yield* ctx.session.hook("http.request", () => augment(modelSpans))
    yield* ctx.session.hook("experimental.ws.handshake", () => augment(modelSpans))
    yield* ctx.tool.hook("execute.before", () => augment(toolSpans))
    yield* ctx.tool.hook("execute.after", () => augment(toolSpans))
  }),
})
