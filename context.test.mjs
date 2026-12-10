import assert from "node:assert/strict"
import test from "node:test"
import { estimateContext } from "./context.ts"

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
  const tools = Math.round(JSON.stringify({ name: "shell", description: schema.description, inputSchema: schema.input }).length / 3.5)
  assert.deepEqual(result.buckets, { instructions: 1, skills: 10, tools, shell: 10 })
  assert.equal(result.standing, 11 + tools)
  assert.equal(result.total, result.standing + 10)
})

test("inline media counts as media, not prompt text", () => {
  const result = estimateContext({
    system: [], tools: {}, messages: [{ role: "user", content: [{
      type: "media", media: { mediaType: "image/png", source: { type: "base64", data: "1234" } },
    }] }],
  })
  assert.deepEqual(result, { standing: 0, total: 1500, buckets: { media: 1500 } })
})
