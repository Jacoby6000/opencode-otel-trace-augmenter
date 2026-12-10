import assert from "node:assert/strict"
import test from "node:test"
import { weeklyFromFrame, weeklyFromHeaders } from "./quota.ts"

test("select weekly Codex headers by duration and preserve a depleted quota", () => {
  const headers = new Headers({
    "x-codex-primary-used-percent": "3",
    "x-codex-primary-window-minutes": "300",
    "x-codex-secondary-window-minutes": "10080",
  })
  assert.equal(weeklyFromHeaders(headers), undefined)
  headers.set("x-codex-secondary-used-percent", "100")
  assert.deepEqual(weeklyFromHeaders(headers), { remaining: 0 })
  headers.set("x-codex-secondary-used-percent", "invalid")
  assert.equal(weeklyFromHeaders(headers), undefined)
})

test("accept the weekly websocket snapshot, excluding other limit families and unrelated frames", () => {
  const event = { type: "codex.rate_limits", rate_limits: {
    primary: { window_minutes: 10080, used_percent: 12.5, reset_at: 1797477356 },
  } }
  assert.deepEqual(weeklyFromFrame(JSON.stringify(event)), { remaining: 87.5, resetAt: 1797477356 })
  assert.equal(weeklyFromFrame(JSON.stringify({ ...event, metered_limit_name: "other" })), undefined)
  assert.equal(weeklyFromFrame('{"type":"codex.rate_limits"'), undefined)
  assert.equal(weeklyFromFrame('{"type":"response.completed"}'), undefined)
})
