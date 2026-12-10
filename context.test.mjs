import assert from "node:assert/strict"
import test from "node:test"
import { estimateContext, shellStatements } from "./context.ts"
import { encode } from "gpt-tokenizer/encoding/o200k_base"

test("shell statement events keep duplicate commands and ignore nested separators", () => {
  const parts = ["git add .", "git commit -m '🌲; two'", "rev=$(git rev-parse HEAD)", 'echo "$rev" | head']
  const expectedNames = ["git", "git", "git", "mixed"]
  assert.deepEqual(shellStatements({ command: `set -e; ${parts.join("; ")};` }),
    parts.map((part, i) => ({ name: expectedNames[i], commandTokens: encode(part).length })))
  assert.deepEqual(shellStatements({ command: "cd /tmp; export A=1; A=\"$HOME\"; cat <<'EOF'\na;b\nEOF\npwd" }).map(s => s.name), ["cat", "pwd"])
  const malformed = "echo 'unterminated"
  assert.deepEqual(shellStatements({ command: malformed }), [{ name: "shell", commandTokens: encode(malformed).length }])
})

test("wrapped commands, quoted substitutions and piped heredocs retain their submitted text", () => {
  const git = 'rev="$(git rev-parse HEAD)"'
  const search = "rg 'a;b'"
  assert.deepEqual(shellStatements({ command: `${git}; bash -lc "${search}; git status"` }), [
    { name: "git", commandTokens: encode(git).length },
    { name: "rg", commandTokens: encode(search).length },
    { name: "git", commandTokens: encode("git status").length },
  ])
  const heredoc = `cat <<EOF | head\n${"data ".repeat(200)}\nEOF\n`
  assert.deepEqual(shellStatements({ command: heredoc + "pwd" }), [
    { name: "mixed", commandTokens: encode(heredoc).length },
    { name: "pwd", commandTokens: encode("pwd").length },
  ])
})

test("skip shell configuration before attributing the command", () => {
  for (const [command, expected] of [
    ["set -e; git add file; git commit -m 'test retries'; declarations=$(git rev-parse HEAD)", "shell.git"],
    ["bash -lc 'set -eu; shopt -s nullglob && rg pattern'", "shell.rg"],
    ['export LABEL="a; b" && cd "repo && tools"; MODE=debug cargo test', "shell.cargo"],
    ["set -- a\\;b; unset OLD # ; false\n# comment\numask 077\nls", "shell.ls"],
    ["setopt extendedglob; FOO='a;b'; readonly FOO", "shell"],
    ["export X=$(printf 'a;b'); git status", "shell.mixed"],
    ["git status; rg TODO", "shell.mixed"],
    ['rev="$(git rev-parse HEAD)"; git status', "shell.git"],
    ["'set' -e; rg TODO", "shell.rg"],
    ["/custom/bin/set -e", "shell.set"],
    ["/custom/bin/set -e; git status", "shell.mixed"],
  ]) {
    const part = { type: "tool-call", name: "shell", id: "call", input: { command } }
    const usage = estimateContext({ system: [], tools: {}, messages: [{ role: "assistant", content: [part] }] })
    assert.deepEqual(Object.keys(usage.buckets), [expected], command)
  }
})

test("resolve static env, exec, and shell -c wrappers in events and request buckets", () => {
  for (const command of [
    "bash -c 'git status; rg TODO' _",
    "VAR=value bash --norc -e -c 'git status; rg TODO' _ arg",
    'exec -a myname /usr/bin/env -u OLD -- FOO="$HOME" bash -lc \'git status; rg TODO\' _',
  ]) {
    assert.deepEqual(shellStatements({ command }), [
      { name: "git", commandTokens: encode("git status").length },
      { name: "rg", commandTokens: encode("rg TODO").length },
    ], command)
  }
  for (const [command, name] of [
    ["env FOO=1 git status", "git"], ["exec git status", "git"],
    ["exec -cl -- git status", "git"], ["env -C /tmp git status | git diff", "git"],
    ['rev="$(env FOO=1 git rev-parse HEAD)"', "git"],
    ["bash -c 'git status' _ \"$(date)\"", "mixed"],
    ["env -i", "env"], ["env -S \"$CMD\"", "env"], ["exec >log", "exec"],
  ]) {
    assert.deepEqual(shellStatements({ command }), [{ name, commandTokens: encode(command).length }], command)
    const call = { type: "tool-call", name: "shell", id: "1", input: { command } }
    const result = { type: "tool-result", name: "shell", id: "1", result: { type: "text", value: "ok" } }
    const usage = estimateContext({ system: [], tools: {}, messages: [
      { role: "assistant", content: [call] }, { role: "tool", content: [result] },
    ] })
    assert.equal(usage.buckets[`shell.${name}`], usage.total, command)
  }
})

test("attribute shell arguments and interleaved results to single or mixed buckets", () => {
  const commands = ["bash -lc '/usr/bin/git diff | head'", "rg needle", "$COMMAND --version"]
  const output = ["diff text", "search matches", "unknown"]
  const calls = commands.map((command, i) => ({ type: "tool-call", name: "shell", id: String(i), input: { command } }))
  const results = calls.map(({ name, id }, i) => ({ type: "tool-result", name, id, result: { type: "text", value: output[i] } }))
  const usage = estimateContext({ system: [], tools: {}, messages: [
    { role: "assistant", content: calls }, { role: "tool", content: results.reverse() },
  ] })
  for (const [i, bucket] of ["shell.mixed", "shell.rg", "shell"].entries()) {
    assert.equal(usage.buckets[bucket], encode("shell").length + encode(JSON.stringify(calls[i].input)).length + encode(output[i]).length)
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
  assert.deepEqual(result.buckets, { instructions: 1, skills: encode(skills).length, tools, shell })
  assert.equal(result.standing, 1 + encode(skills).length + tools)
  assert.equal(result.total, result.standing + shell)
})

test("inline media counts as media, not prompt text", () => {
  const result = estimateContext({
    system: [], tools: {}, messages: [{ role: "user", content: [{
      type: "media", media: { mediaType: "image/png", source: { type: "base64", data: "1234" } },
    }] }],
  })
  assert.deepEqual(result, { standing: 0, total: 1500, buckets: { media: 1500 }, toolCalls: 0, toolResults: 0, byTool: new Map() })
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
  assert.equal(usage.toolCalls, calls)
  assert.equal(usage.toolResults, results + shell)
  assert.equal(usage.total, calls + results + shell)
})
