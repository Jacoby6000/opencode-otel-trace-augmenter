type WeeklyQuota = { remaining: number; resetAt?: number }

function number(value: unknown) {
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim())) return Number(value)
  return typeof value === "number" ? value : NaN
}

function weekly(minutes: unknown, used: unknown, reset: unknown): WeeklyQuota | undefined {
  const percent = number(used)
  if (number(minutes) !== 10080 || !Number.isFinite(percent) || percent < 0 || percent > 100) return
  const resetAt = number(reset)
  return { remaining: 100 - percent, ...(Number.isSafeInteger(resetAt) && resetAt > 0 && { resetAt }) }
}

export function weeklyFromHeaders(headers: Headers) {
  for (const prefix of ["x-codex-primary-", "x-codex-secondary-"]) {
    const quota = weekly(headers.get(prefix + "window-minutes"), headers.get(prefix + "used-percent"), headers.get(prefix + "reset-at"))
    if (quota) return quota
  }
}

export function weeklyFromFrame(frame: string) {
  if (!frame.includes('"codex.rate_limits"')) return
  try {
    const event = JSON.parse(frame)
    if (event?.type !== "codex.rate_limits" || (event.metered_limit_name ?? event.limit_name ?? "codex") !== "codex") return
    for (const window of [event.rate_limits?.primary, event.rate_limits?.secondary]) {
      const quota = weekly(window?.window_minutes, window?.used_percent, window?.reset_at)
      if (quota) return quota
    }
  } catch {
    // Telemetry must not interrupt the provider stream.
  }
}
