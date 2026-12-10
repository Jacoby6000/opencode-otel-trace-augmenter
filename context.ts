import type { SessionContext } from "@opencode/plugin/effect/session"
import { createHash } from "node:crypto"
// Use the plugin's pinned local installation. The long-running service can
// fail bare-package resolution when loading this plugin in a new worktree.
import { countTokens } from "./node_modules/gpt-tokenizer/esm/encoding/o200k_base.js"
import { parse, type Statement, type Word } from "./node_modules/@aliou/sh/dist/index.js"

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
type Submission = { name: string; commandTokens: number }

function literal(word?: Word): string | undefined {
  const part = word?.parts[0]
  if (!part || word?.parts.length !== 1) return undefined
  if (part.type === "Literal" || part.type === "SglQuoted") return part.value
  if (part.type === "DblQuoted" && part.parts.length === 1 && part.parts[0].type === "Literal") {
    return part.parts[0].value.replace(/\\([$`"\\\n])/g, (_, char) => char === "\n" ? "" : char)
  }
}

function combined(names: Set<string>) {
  if (names.size > 1) return "mixed"
  return names.values().next().value ?? "shell"
}

// Return the target word after env/exec, or the wrapper itself when its
// options are opaque or it was invoked without a command.
function targetIndex(words: Word[]) {
  let head = 0
  while (head < words.length) {
    const path = literal(words[head])
    const env = path?.split("/").pop() === "env"
    if (!env && path !== "exec") break
    let i = head + 1
    for (; i < words.length; i++) {
      const option = literal(words[i])
      if (option === "--") { i++; break }
      if (!option?.startsWith("-")) break
      if (env && ["-i", "-", "--ignore-environment"].includes(option)) continue
      if (!env && /^-[cl]+$/.test(option)) continue
      if (env && /^(--(unset|chdir|argv0)=|-[uCa].+)/.test(option)) continue
      if (env ? ["-u", "-C", "-a", "--unset", "--chdir", "--argv0"].includes(option) : option === "-a") {
        i++ // option operand, not a command name
        continue
      }
      return head
    }
    if (env) {
      while (i < words.length) {
        const first = words[i].parts[0]
        const prefix = literal(words[i]) ?? (first?.type === "Literal" ? first.value : "")
        if (!/^[A-Za-z_]\w*=/.test(prefix)) break
        i++
      }
    }
    if (i >= words.length) break
    head = i
  }
  return head
}

function inlineScript(words: Word[], head: number) {
  const shell = literal(words[head])?.split("/").pop() ?? ""
  if (!/^(bash|sh|dash|zsh|ksh)$/.test(shell)) return undefined
  let hasCommand = false
  let i = head + 1
  for (; i < words.length; i++) {
    const flag = literal(words[i])
    if (flag === "--") { i++; break }
    if (shell === "bash" && (flag === "--noprofile" || flag === "--norc")) continue
    if (flag === "-o" || flag === "-O") { i++; continue }
    if (!flag || !/^-[a-zA-Z]+$/.test(flag)) break
    if (/[oO]/.test(flag)) return undefined
    if (flag.includes("c")) hasCommand = true
  }
  return hasCommand ? literal(words[i]) : undefined
}

// Inspect command heads even inside quoted substitutions. Substitution AST
// offsets are relative to their own source; only collect names in those trees.
function inspect(node: unknown, names: Set<string>, bodies: Word[], depth: number): void {
  if (!record(node)) return
  if (node.type === "CmdSubst" || node.type === "ProcSubst") {
    inspect(node.stmts, names, [], depth)
    return
  }
  if (node.type === "Statement") {
    const command = node.command as Statement["command"]
    if (!["SimpleCommand", "DeclClause", "Logical", "Pipeline", "Subshell", "Block"].includes(command.type)) {
      // A definition, conditional or loop is one opaque submitted operation.
      names.add("shell")
    }
  }
  if (node.type === "SimpleCommand" && Array.isArray(node.words) && node.words.length) {
    const head = targetIndex(node.words)
    const path = literal(node.words[head])
    const script = depth < 4 ? inlineScript(node.words, head) : undefined
    if (script !== undefined) {
      for (const submission of analyzeScript(script, depth + 1)) names.add(submission.name)
    } else if (!path || !setupCommands.has(path)) {
      const base = path?.split("/").pop() ?? ""
      names.add(/^[a-zA-Z0-9_][a-zA-Z0-9_.+-]{0,63}$/.test(base) ? base : "shell")
    }
  }
  if (node.type === "Redirect" && node.heredoc) bodies.push(node.heredoc as Word)
  for (const child of Object.values(node)) inspect(child, names, bodies, depth)
}

function analyzeStatement(source: string, stmt: Statement, depth: number): Submission[] {
  const { command } = stmt
  const names = new Set<string>()
  const bodies: Word[] = []
  const words = command.type === "SimpleCommand" ? command.words : undefined
  const script = depth < 4 && words ? inlineScript(words, targetIndex(words)) : undefined
  if (command.type === "SimpleCommand" && script !== undefined) {
    // Preserve attribution for substitutions in assignments, positional
    // arguments, or redirects that the outer shell evaluates first.
    inspect([command.assignments, words, command.redirects], names, bodies, depth)
    const submitted = analyzeScript(script, depth + 1)
    if (!names.size && !bodies.length) return submitted
    for (const statement of submitted) names.add(statement.name)
  } else inspect(stmt, names, bodies, depth)
  if (!names.size) return []
  const end = stmt.end!.offset
  let text = source.slice(stmt.pos!.offset, end)
  for (const body of bodies) {
    if (body.pos!.offset >= end) text += "\n" + source.slice(body.pos!.offset, body.end!.offset)
  }
  return [{ name: combined(names), commandTokens: tokens(text) }]
}

function analyzeScript(source: string, depth = 0): Submission[] {
  try {
    return parse(source).ast.body.flatMap(stmt => analyzeStatement(source, stmt, depth))
  } catch {
    return [{ name: "shell", commandTokens: tokens(source) }]
  }
}

export function shellStatements(input: unknown) {
  return record(input) && typeof input.command === "string" ? analyzeScript(input.command) : []
}

// Request history is reexamined on every step. Cache only the final bucket.
const shellBuckets = new Map<string, string>()
function shellBucket(source: unknown) {
  if (typeof source !== "string") return "shell"
  const key = createHash("sha256").update(source, "utf16le").digest("base64")
  const cached = shellBuckets.get(key)
  if (cached) return cached
  const name = combined(new Set(analyzeScript(source).map(stmt => stmt.name)))
  const bucket = name === "shell" ? "shell" : `shell.${name}`
  if (shellBuckets.size >= 4096) shellBuckets.delete(shellBuckets.keys().next().value!)
  shellBuckets.set(key, bucket)
  return bucket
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
