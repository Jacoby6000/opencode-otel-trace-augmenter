import type { SessionContext } from "@opencode/plugin/effect/session"

type Prompt = Pick<SessionContext, "system" | "messages" | "tools">
const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null
const jsonLength = (v: unknown) => JSON.stringify(v)?.length ?? 0

function instructionBucket(key: string) {
  switch (key) {
    case "core/skill-guidance": return "skills"
    case "core/mcp-guidance": return "mcp"
    case "core/codemode":
    case "core/codemode-agents": return "cm_catalog"
    default: return "instructions"
  }
}

function toolBucket(name: string) {
  if (name === "skill") return "skills"
  if (name === "subagent" || name === "task") return "agents"
  if (name === "shell" || name === "bash") return "shell"
  if (["read", "edit", "write", "patch", "grep", "glob", "ls", "list"].includes(name)) return "files"
  if (name === "execute") return "codemode"
  return "tool_io"
}

function mediaTokens(mime: string, base64Length: number) {
  if (mime.startsWith("image/")) return 1500
  if (mime === "application/pdf") return 2000
  if (mime.startsWith("audio/")) return Math.ceil(base64Length / 650)
  if (mime.startsWith("video/")) return Math.max(1500, Math.ceil(base64Length / 500))
  return 0
}

function inlineSize(data: unknown) {
  if (typeof data === "string") return data.length
  if (data instanceof Uint8Array) return Math.ceil(data.byteLength / 3) * 4
  return 0
}

function mediaPartTokens(part: Record<string, unknown>) {
  const asset = record(part.media) ? part.media : part
  if (typeof asset.mediaType !== "string") return 0
  const source = record(asset.source) ? asset.source : asset
  return mediaTokens(asset.mediaType, inlineSize(source.data))
}

export function estimateContext(prompt: Prompt) {
  const buckets: Record<string, number> = {}
  function add(bucket: string, tokens: number) {
    if (tokens > 0) buckets[bucket] = (buckets[bucket] ?? 0) + tokens
  }
  function text(bucket: string, length: number, charsPerToken = 4) {
    add(bucket, Math.round(length / charsPerToken))
  }

  for (const part of prompt.system) {
    const experimental = part.metadata?.experimental
    const sources = record(experimental) ? experimental.instructions : undefined
    let cursor = 0
    if (Array.isArray(sources)) {
      for (const source of sources) {
        if (!record(source) || typeof source.key !== "string" || typeof source.text !== "string" || !source.text) continue
        // Earlier hooks may have rewritten this part. Count only text still present.
        const at = part.text.indexOf(source.text, cursor)
        if (at < 0) continue
        text("instructions", at - cursor)
        const bucket = instructionBucket(source.key)
        text(bucket, source.text.length, bucket === "cm_catalog" ? 3.5 : 4)
        cursor = at + source.text.length
      }
    }
    text("instructions", part.text.length - cursor)
  }

  for (const [name, tool] of Object.entries(prompt.tools)) {
    text("tools", jsonLength({ name, description: tool.description, inputSchema: tool.input }), 3.5)
  }
  const standing = Object.values(buckets).reduce((sum, n) => sum + n, 0)
  for (const message of prompt.messages) {
    const metadata = "metadata" in message && record(message.metadata) ? message.metadata : {}
    for (const part of message.content) {
      switch (part.type) {
        case "text": {
          let bucket = "chat"
          if (message.role === "system") {
            const keys = metadata.instructionSources
            bucket = Array.isArray(keys) && typeof keys[0] === "string" ? instructionBucket(keys[0]) : "instructions"
          } else if (part.text.startsWith("<skill_content ")) bucket = "skills"
          else if (part.text.startsWith("<conversation-checkpoint>")) bucket = "compaction"
          else if (part.text.startsWith("\n\nAttached ")) bucket = "files"
          else if (metadata.source === "shell" || part.text.startsWith("The following shell command was executed by the user:")) bucket = "shell"
          else if (metadata.source === "subagent") bucket = "agents"
          else if (metadata.source === "codemode") bucket = "codemode"
          else if (metadata.instruction) bucket = "instructions"
          else if (metadata.notice || part.text.startsWith("<system-update>")) bucket = "notices"
          text(bucket, part.text.length)
          break
        }
        case "reasoning": text("reasoning", part.text.length); break
        case "tool-call": text(toolBucket(part.name), part.name.length + jsonLength(part.input), 3.5); break
        case "tool-result": {
          const bucket = toolBucket(part.name)
          if (part.result.type === "content") {
            for (const item of part.result.value) {
              if (item.type === "text") text(bucket, item.text.length, 3.5)
              else add("media", mediaTokens(item.mime, item.uri.startsWith("data:") ? item.uri.length - item.uri.indexOf(",") - 1 : 0))
            }
          } else {
            const value = part.result.value
            text(bucket, typeof value === "string" ? value.length : jsonLength(value), 3.5)
          }
          break
        }
        case "media": add("media", mediaPartTokens(part)); break
      }
    }
  }
  const total = Object.values(buckets).reduce((sum, n) => sum + n, 0)
  return { buckets, standing, total }
}
