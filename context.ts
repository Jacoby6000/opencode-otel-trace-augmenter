import type { SessionContext } from "@opencode/plugin/effect/session"
import { createHash } from "node:crypto"
// Use the plugin's pinned local installation. The long-running service can
// fail bare-package resolution when loading this plugin in a new worktree.
import { countTokens } from "./node_modules/gpt-tokenizer/esm/encoding/o200k_base.js"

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

function instructionBucket(key?: string) {
  switch (key) {
    case "core/skill-guidance": return "skills"
    case "core/mcp-guidance": return "mcp"
    case "core/codemode":
    case "core/codemode-agents": return "cm_catalog"
    default: return "instructions"
  }
}

function fileScope(path: string) {
  const home = process.env.HOME
  const config = process.env.XDG_CONFIG_HOME || (home && `${home}/.config`)
  if ((config && path === `${config}/opencode/AGENTS.md`) ||
      (home && path === `${home}/.claude/CLAUDE.md`)) return "global"
  return /\/(AGENTS|CLAUDE)\.md$/.test(path) ? "project" : "unknown"
}

function instructionScope(key?: string) {
  if (key === "core/agent" || key === "core/system" || key === "core/system-model" || key?.startsWith("agent/")) return "agent"
  if (key === "core/date" || key === "core/environment") return "environment"
  return "unknown"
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

const unknownShellBucket = "shell.unknown"

export function shellBucket(command: unknown, depth = 0): string {
  if (typeof command !== "string") return unknownShellBucket
  let remaining = command
  let head: RegExpExecArray | null
  let path: string
  while (true) {
    remaining = remaining.trimStart()
    if (remaining.startsWith("#")) {
      const end = remaining.indexOf("\n")
      if (end < 0) return unknownShellBucket
      remaining = remaining.slice(end + 1)
      continue
    }
    if (/^[A-Za-z_]\w*=/.test(remaining)) {
      literalWord.lastIndex = 0
      literalWord.exec(remaining)
      if (!/^(?:$|\s|;|&&|\|\|)/.test(remaining.slice(literalWord.lastIndex))) return unknownShellBucket
      remaining = remaining.slice(literalWord.lastIndex).replace(/^[ \t]*(?:&&|\|\||;)/, "")
      continue
    }
    head = /^(?:'([^']+)'|"([^"$`\\]+)"|([^\s;&|<>()'"\\]+))(?=$|[\s;&|<>])/.exec(remaining)
    if (!head) return unknownShellBucket
    path = head[1] ?? head[2] ?? head[3]
    if (!setupCommands.has(path)) break
    remaining = afterSetup(remaining.slice(head[0].length))
  }
  if (!/^[a-zA-Z0-9_./+#-]+$/.test(path)) return unknownShellBucket
  const name = path.split("/").at(-1) ?? ""
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.+-]{0,63}$/.test(name)) return unknownShellBucket
  if (/^(if|for|while|until|case|function|then|do|else|elif|in|select)$/.test(name)) return unknownShellBucket
  if (depth < 3 && /^(bash|sh|dash|zsh|ksh)$/.test(name)) {
    const script = /^[ \t]+-[a-zA-Z]*c[ \t]+(?:'([^']*)'|"([^"$`\\]*)")(?=$|[\s;&|<>])/.exec(remaining.slice(head[0].length))
    if (script) return shellBucket(script[1] ?? script[2], depth + 1)
  }
  return `shell.${name}`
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
  const instructions: Record<string, number> = {}
  const byTool = new Map<string, { calls: number; results: number }>()
  const byShell = new Map<string, { calls: number; results: number }>()
  const shellCalls = new Map<string, string>()
  let toolCalls = 0
  let toolResults = 0
  function toolUsage(name: string, map = byTool) {
    const usage = map.get(name) ?? { calls: 0, results: 0 }
    map.set(name, usage)
    return usage
  }
  function add(bucket: string, tokens: number) {
    if (tokens > 0) buckets[bucket] = (buckets[bucket] ?? 0) + tokens
  }
  function text(bucket: string, value: string) {
    add(bucket, tokens(value))
  }

  function detail(scope: string, count: number) {
    if (count > 0) instructions[scope] = (instructions[scope] ?? 0) + count
  }
  function instruction(value: string, key?: string, paths?: unknown) {
    if (!value) return
    const bucket = instructionBucket(key)
    const count = tokens(value)
    add(bucket, count)
    if (bucket !== "instructions") return
    if (key === "core/instructions" || key === "core/cwd-instructions" || Array.isArray(paths)) {
      const blocks = value.split(/\n\n(?=Instructions from: )/)
      let remaining = count
      for (const [i, block] of blocks.entries()) {
        const path = /^Instructions from: ([^\n]+)/.exec(block)?.[1]?.trim() ??
          (Array.isArray(paths) && paths.length === blocks.length ? paths[i] : undefined)
        // Assign separators and tokenizer boundary differences to the last block.
        const size = i === blocks.length - 1 ? remaining : Math.min(remaining, tokens(block))
        detail(typeof path === "string" ? fileScope(path) : "unknown", size)
        remaining -= size
      }
    } else detail(instructionScope(key), count)
  }

  function sourcesOf(part: Prompt["system"][number]) {
    const experimental = part.metadata?.experimental
    return record(experimental) ? experimental.instructions : undefined
  }
  for (const [index, part] of prompt.system.entries()) {
    const sources = sourcesOf(part)
    let cursor = 0
    if (Array.isArray(sources)) {
      for (const source of sources) {
        if (!record(source) || typeof source.key !== "string" || typeof source.text !== "string" || !source.text) continue
        // Earlier hooks may have rewritten this part. Count only text still present.
        const at = part.text.indexOf(source.text, cursor)
        if (at < 0) continue
        instruction(part.text.slice(cursor, at))
        instruction(source.text, source.key)
        cursor = at + source.text.length
      }
    }
    // OpenCode puts the untagged agent prompt before the initial instruction list.
    const base = index === 0 && sources === undefined && prompt.system.length > 1 &&
      Array.isArray(sourcesOf(prompt.system[1]))
    instruction(part.text.slice(cursor), base ? "core/system" : undefined)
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
            instruction(part.text, Array.isArray(keys) && keys.length === 1 && typeof keys[0] === "string" ? keys[0] : undefined)
            break
          } else if (part.text.startsWith("<skill_content ")) bucket = "skills"
          else if (part.text.startsWith("<conversation-checkpoint>")) bucket = "compaction"
          else if (part.text.startsWith("\n\nAttached ")) bucket = "files"
          else if (metadata.source === "shell" || part.text.startsWith("The following shell command was executed by the user:")) {
            const command = /^The following shell command was executed by the user:\n\nCommand:\n([\s\S]*?)\n\nOutput:\n/.exec(part.text)
            bucket = shellBucket(command?.[1])
          } else if (metadata.source === "subagent") bucket = "agents"
          else if (metadata.source === "codemode") bucket = "codemode"
          else if (metadata.instruction) {
            instruction(part.text, undefined, record(metadata.instruction) ? metadata.instruction.paths : undefined)
            break
          }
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
            if (part.name === "shell") toolUsage(bucket, byShell).calls += count
          }
          add(bucket, count)
          toolUsage(part.name).calls += count
          toolCalls += count
          break
        }
        case "tool-result": {
          let bucket = toolBucket(part.name)
          if (bucket === "shell") bucket = shellCalls.get(part.id) ?? unknownShellBucket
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
          if (part.name === "shell") toolUsage(bucket, byShell).results += resultText + media
          toolUsage(part.name).results += resultText + media
          toolResults += resultText + media
          break
        }
        case "media": add("media", mediaPartTokens(part)); break
      }
    }
  }
  const total = Object.values(buckets).reduce((sum, n) => sum + n, 0)
  return { buckets, instructions, standing, total, toolCalls, toolResults, byTool, byShell }
}
