import type { SessionContext } from "@opencode/plugin/effect/session"
import { createHash } from "node:crypto"
// Use the plugin's pinned local installation. The long-running service can
// fail bare-package resolution when loading this plugin in a new worktree.
import { countTokens } from "./node_modules/gpt-tokenizer/esm/encoding/o200k_base.js"
import { parse } from "./node_modules/@aliou/sh/dist/index.js"

type Prompt = Pick<SessionContext, "system" | "messages" | "tools">
const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null
const ordinaryText = { disallowedSpecial: new Set<string>() }
// Repeated prompt history can be large. Cache counts, never the prompt itself.
const cache = new Map<string, number>()
function tokens(value: string) {
  if (value.length < 256) return countTokens(value, ordinaryText)
  const key = createHash("sha256").update(value, "utf16le").digest("base64")
  const cached = cache.get(key)
  if (cached !== undefined) return cached
  const count = countTokens(value, ordinaryText)
  if (cache.size >= 4096) cache.delete(cache.keys().next().value!)
  cache.set(key, count)
  return count
}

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

const setupCommands = new Set(["set", "setopt", "unsetopt", "shopt", "export", "unset", "readonly", "declare", "typeset", "umask", "cd"])
const literalWord = /(?:[^\s'"\\;&|<>()`$]+|'[^']*'|"(?:\\[\s\S]|[^"\\`$]|\$(?![({]))*"|\\[\s\S]|\$(?![({]))+/y

// Consume plain shell words without mistaking quoted or escaped separators
// for commands. Stop on unsupported syntax (e.g. substitutions or heredocs).
function afterSetup(input: string): string {
  const spaces = /[ \t]*/y
  let pos = 0
  while (pos < input.length) {
    spaces.lastIndex = pos
    spaces.exec(input)
    pos = spaces.lastIndex
    if (input[pos] === "#") {
      pos = input.indexOf("\n", pos)
      if (pos < 0) return ""
    }
    if (input.startsWith("&&", pos) || input.startsWith("||", pos)) return input.slice(pos + 2)
    if (input[pos] === "\n" || input[pos] === ";" || input[pos] === "|" || input[pos] === "&") return input.slice(pos + 1)
    literalWord.lastIndex = pos
    if (!literalWord.exec(input)) return ""
    pos = literalWord.lastIndex
  }
  return ""
}

function shellBucket(command: unknown, depth = 0): string {
  if (typeof command !== "string") return "shell"
  let remaining = command
  let head: RegExpExecArray | null
  let path: string
  while (true) {
    remaining = remaining.trimStart()
    if (remaining.startsWith("#")) {
      const end = remaining.indexOf("\n")
      if (end < 0) return "shell"
      remaining = remaining.slice(end + 1)
      continue
    }
    if (/^[A-Za-z_]\w*=/.test(remaining)) {
      literalWord.lastIndex = 0
      literalWord.exec(remaining)
      if (!/^(?:$|\s|;|&&|\|\|)/.test(remaining.slice(literalWord.lastIndex))) return "shell"
      remaining = remaining.slice(literalWord.lastIndex).replace(/^[ \t]*(?:&&|\|\||;)/, "")
      continue
    }
    head = /^(?:'([^']+)'|"([^"$`\\]+)"|([^\s;&|<>()'"\\]+))(?=$|[\s;&|<>])/.exec(remaining)
    if (!head) return "shell"
    path = head[1] ?? head[2] ?? head[3]
    if (!setupCommands.has(path)) break
    remaining = afterSetup(remaining.slice(head[0].length))
  }
  if (!/^[a-zA-Z0-9_./+#-]+$/.test(path)) return "shell"
  const name = path.split("/").at(-1) ?? ""
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.+-]{0,63}$/.test(name)) return "shell"
  if (/^(if|for|while|until|case|function|then|do|else|elif|in|select)$/.test(name)) return "shell"
  if (depth < 3 && /^(bash|sh|dash|zsh|ksh)$/.test(name)) {
    const script = /^[ \t]+-[a-zA-Z]*c[ \t]+(?:'([^']*)'|"([^"$`\\]*)")(?=$|[\s;&|<>])/.exec(remaining.slice(head[0].length))
    if (script) return shellBucket(script[1] ?? script[2], depth + 1)
  }
  return `shell.${name}`
}

export function shellStatements(input: unknown): { name: string; commandTokens: number }[] {
  if (!record(input) || typeof input.command !== "string") return []
  const source = input.command
  const statements: { name: string; commandTokens: number }[] = []
  try {
    for (const { command, pos, end } of parse(source).ast.body) {
      if (command.type === "DeclClause") continue
      let text = source.slice(pos.offset, end.offset)
      let bucket = shellBucket(text)
      if (command.type === "SimpleCommand") {
        const first = command.words?.[0]?.parts[0]
        if (first?.type === "Literal" && command.words?.[0].parts.length === 1 && setupCommands.has(first.value)) continue
        if (!first && command.assignments?.length) {
          const parts = command.assignments.flatMap(a => a.value?.parts ?? [])
          // A common standalone statement: revision=$(git rev-parse HEAD).
          const sub = parts.length === 1 && parts[0].type === "CmdSubst" ? parts[0] : undefined
          const nested = sub?.stmts.length === 1 ? sub.stmts[0].command : undefined
          const word = nested?.type === "SimpleCommand" ? nested.words?.[0] : undefined
          if (word?.parts.length !== 1 || word.parts[0].type !== "Literal") continue
          bucket = shellBucket(word.parts[0].value)
        }
        // A heredoc body can follow another statement on the same command line.
        for (const redirect of command.redirects ?? []) {
          const body = redirect.heredoc
          if (body && body.pos.offset >= end.offset) text += "\n" + source.slice(body.pos.offset, body.end.offset)
        }
      }
      statements.push({ name: bucket.replace(/^shell\./, ""), commandTokens: tokens(text) })
    }
  } catch {
    // Unsupported dialect or incomplete input must not interfere with execution.
    return [{ name: "shell", commandTokens: tokens(source) }]
  }
  return statements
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
  const byTool = new Map<string, { calls: number; results: number }>()
  const shellCalls = new Map<string, string>()
  let toolCalls = 0
  let toolResults = 0
  function toolUsage(name: string) {
    const usage = byTool.get(name) ?? { calls: 0, results: 0 }
    byTool.set(name, usage)
    return usage
  }
  function add(bucket: string, tokens: number) {
    if (tokens > 0) buckets[bucket] = (buckets[bucket] ?? 0) + tokens
  }
  function text(bucket: string, value: string) {
    add(bucket, tokens(value))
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
        text("instructions", part.text.slice(cursor, at))
        const bucket = instructionBucket(source.key)
        text(bucket, source.text)
        cursor = at + source.text.length
      }
    }
    text("instructions", part.text.slice(cursor))
  }

  for (const [name, tool] of Object.entries(prompt.tools)) {
    text("tools", JSON.stringify({ name, description: tool.description, inputSchema: tool.input }))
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
          else if (metadata.source === "shell" || part.text.startsWith("The following shell command was executed by the user:")) {
            const command = /^The following shell command was executed by the user:\n\nCommand:\n([\s\S]*?)\n\nOutput:\n/.exec(part.text)
            bucket = shellBucket(command?.[1])
          } else if (metadata.source === "subagent") bucket = "agents"
          else if (metadata.source === "codemode") bucket = "codemode"
          else if (metadata.instruction) bucket = "instructions"
          else if (metadata.notice || part.text.startsWith("<system-update>")) bucket = "notices"
          text(bucket, part.text)
          break
        }
        case "reasoning": text("reasoning", part.text); break
        case "tool-call": {
          const count = tokens(part.name) + tokens(JSON.stringify(part.input) ?? "")
          let bucket = toolBucket(part.name)
          if (bucket === "shell") {
            bucket = shellBucket(record(part.input) ? part.input.command : undefined)
            if (part.id) shellCalls.set(part.id, bucket)
          }
          add(bucket, count)
          toolUsage(part.name).calls += count
          toolCalls += count
          break
        }
        case "tool-result": {
          let bucket = toolBucket(part.name)
          if (bucket === "shell") bucket = shellCalls.get(part.id) ?? bucket
          let resultText = 0
          let media = 0
          if (part.result.type === "content") {
            for (const item of part.result.value) {
              if (item.type === "text") resultText += tokens(item.text)
              else media += mediaTokens(item.mime, item.uri.startsWith("data:") ? item.uri.length - item.uri.indexOf(",") - 1 : 0)
            }
          } else {
            const value = part.result.value
            resultText = tokens(typeof value === "string" ? value : JSON.stringify(value) ?? "")
          }
          add(bucket, resultText)
          add("media", media)
          toolUsage(part.name).results += resultText + media
          toolResults += resultText + media
          break
        }
        case "media": add("media", mediaPartTokens(part)); break
      }
    }
  }
  const total = Object.values(buckets).reduce((sum, n) => sum + n, 0)
  return { buckets, standing, total, toolCalls, toolResults, byTool }
}
