import assert from "node:assert/strict"
import test from "node:test"
import { estimateContext } from "./context.ts"
import { encode } from "gpt-tokenizer/encoding/o200k_base"

test("skip shell configuration before attributing the command", () => {
  for (const [command, expected] of [
    ["set -e; git --version", "shell.git"],
    ["set -e", "shell.unknown"],
    ["set -e; git add file; git commit -m 'test retries'; declarations=$(git rev-parse HEAD)", "shell.git"],
    ["bash -lc 'set -eu; shopt -s nullglob && rg pattern'", "shell.rg"],
    ['export LABEL="a; b" && cd "repo && tools"; MODE=debug cargo test', "shell.cargo"],
    ["set -- a\\;b; unset OLD # ; false\n# comment\numask 077\nls", "shell.ls"],
    ["setopt extendedglob; FOO='a;b'; readonly FOO", "shell.unknown"],
    ["export X=$(printf 'a;b'); git status", "shell.unknown"],
    ["/custom/bin/set -e; git status", "shell.set"],
  ]) {
    const part = { type: "tool-call", name: "shell", id: "call", input: { command } }
    const usage = estimateContext({ system: [], tools: {}, messages: [{ role: "assistant", content: [part] }] })
    assert.deepEqual(Object.keys(usage.buckets), [expected], command)
    assert.deepEqual([...usage.byShell.keys()], [expected], command)
  }
})

test("attribute shell arguments and interleaved results to the first literal command", () => {
  const commands = ["bash -lc '/usr/bin/git diff | head'", "rg needle", "$COMMAND --version"]
  const output = ["diff text", "search matches", "unknown"]
  const calls = commands.map((command, i) => ({ type: "tool-call", name: "shell", id: String(i), input: { command } }))
  const results = calls.map(({ name, id }, i) => ({ type: "tool-result", name, id, result: { type: "text", value: output[i] } }))
  const usage = estimateContext({ system: [], tools: {}, messages: [
    { role: "assistant", content: calls }, { role: "tool", content: results.reverse() },
  ] })
  for (const [i, bucket] of ["shell.git", "shell.rg", "shell.unknown"].entries()) {
    assert.equal(usage.buckets[bucket], encode("shell").length + encode(JSON.stringify(calls[i].input)).length + encode(output[i]).length)
    assert.deepEqual(usage.byShell.get(bucket), {
      calls: encode("shell").length + encode(JSON.stringify(calls[i].input)).length,
      results: encode(output[i]).length,
    })
  }
  assert.equal(usage.total, usage.toolCalls + usage.toolResults)
  assert.deepEqual(usage.byTool.get("shell"), { calls: usage.toolCalls, results: usage.toolResults })
})

test("standing overhead counts each instruction block and schema once", () => {
  const schema = { description: "Run a command", input: { type: "object" } }
  const skills = "s".repeat(40)
  const prompt = {
    system: [{
      text: "base" + skills,
      metadata: { experimental: { instructions: [
        { key: "core/skill-guidance", text: skills },
        { key: "core/mcp-guidance", text: "removed by an earlier hook" },
      ] } },
    }],
    tools: { shell: schema },
    messages: [{ role: "tool", content: [{
      type: "tool-result", name: "shell", result: { type: "text", value: "x".repeat(35) },
    }] }],
  }
  const result = estimateContext(prompt)
  const tools = encode(JSON.stringify({ name: "shell", description: schema.description, inputSchema: schema.input })).length
  const shell = encode("x".repeat(35)).length
  assert.deepEqual(result.buckets, { instructions: 1, skills: encode(skills).length, tools, "shell.unknown": shell })
  assert.equal(result.standing, 1 + encode(skills).length + tools)
  assert.equal(result.total, result.standing + shell)
  assert.deepEqual(result.instructions, { unknown: 1 })
})

test("instruction detail reconciles mixed files, base prompt, updates and unmatched text", () => {
  const config = process.env.XDG_CONFIG_HOME || `${process.env.HOME}/.config`
  const global = `Instructions from: ${config}/opencode/AGENTS.md\nStyle`
  const files = `${global}\n\nInstructions from: /repo/AGENTS.md\nBuild`
  const instructions = [
    { key: "core/instructions", text: files },
    { key: "core/date", text: "today" },
    { key: "core/mcp-guidance", text: "tools" },
  ]
  const result = estimateContext({
    system: [{ text: "base" }, { text: files + "today!tools", metadata: { experimental: { instructions } } }],
    tools: {},
    messages: [
      { role: "system", metadata: { instructionSources: ["core/environment"] }, content: [{ type: "text", text: "linux" }] },
      { role: "user", metadata: { instruction: { paths: ["/repo/src/AGENTS.md"] } }, content: [{ type: "text", text: "nested" }] },
    ],
  })
  assert.deepEqual(result.instructions, {
    agent: 1, global: encode(global).length, project: encode(files).length - encode(global).length + encode("nested").length,
    environment: encode("today").length + encode("linux").length, unknown: 1,
  })
  assert.equal(Object.values(result.instructions).reduce((a, b) => a + b), result.buckets.instructions)
  assert.equal(result.total, result.buckets.instructions + result.buckets.mcp)
})

test("inline media counts as media, not prompt text", () => {
  const result = estimateContext({
    system: [], tools: {}, messages: [{ role: "user", content: [{
      type: "media", media: { mediaType: "image/png", source: { type: "base64", data: "1234" } },
    }] }],
  })
  assert.deepEqual(result, { standing: 0, total: 1500, buckets: { media: 1500 }, instructions: {}, toolCalls: 0, toolResults: 0, byTool: new Map(), byShell: new Map() })
})

test("per-tool call and mixed result subtotals do not inflate the total", () => {
  const input = { path: "/日本語" }
  const output = "<|endoftext|>"
  const usage = estimateContext({ system: [], tools: {}, messages: [
    { role: "assistant", content: [{ type: "tool-call", name: "read", input }] },
    { role: "tool", content: [
      { type: "tool-result", name: "read", result: { type: "content", value: [
        { type: "text", text: output }, { type: "file", mime: "image/png", uri: "data:image/png;base64,AAAA" },
      ] } },
      { type: "tool-result", name: "shell", result: { type: "json", value: { ok: true } } },
    ] },
  ] })
  const calls = encode("read").length + encode(JSON.stringify(input)).length
  const results = encode(output, { disallowedSpecial: new Set() }).length + 1500
  const shell = encode('{"ok":true}').length
  assert.deepEqual(usage.byTool.get("read"), { calls, results })
  assert.deepEqual(usage.byTool.get("shell"), { calls: 0, results: shell })
  assert.deepEqual(usage.byShell.get("shell.unknown"), { calls: 0, results: shell })
  assert.equal(usage.toolCalls, calls)
  assert.equal(usage.toolResults, results + shell)
  assert.equal(usage.total, calls + results + shell)
})
