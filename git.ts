import { execFile } from "node:child_process"
import { basename } from "node:path"
import { promisify } from "node:util"

const exec = promisify(execFile)

async function git(directory: string, ...args: string[]) {
  try {
    const { stdout } = await exec("git", ["-C", directory, ...args], {
      timeout: 1000,
      maxBuffer: 16384,
      encoding: "utf8",
    })
    return stdout.trim()
  } catch {
    return ""
  }
}

export function originAttributes(origin: string): Record<string, string> {
  let path = origin
  let hosted = false
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(origin)) {
    try {
      const url = new URL(origin)
      path = url.pathname
      hosted = url.protocol !== "file:" && Boolean(url.hostname)
    } catch {
      return {}
    }
  } else {
    // SCP syntax: [user@]host:namespace/repo.git. Never export the authority.
    const scp = /^(?:[^/@:]+@)?(?:\[[^\]]+\]|[^/\\:]+):(.+)$/.exec(origin)
    if (scp && !/^[A-Za-z]:[\\/]/.test(origin)) {
      path = scp[1]
      hosted = true
    }
  }
  const parts = path.split(/[\\/]/).filter(Boolean)
  const name = parts.at(-1)?.replace(/\.git$/, "")
  const org = hosted && parts.at(-2)
  return { ...(name && { "project.name": name }), ...(org && { "project.org": org }) }
}

export async function projectAttributes(directory: string, projectRoot: string): Promise<Record<string, string>> {
  const [origin, head] = await Promise.all([
    git(directory, "remote", "get-url", "origin"),
    git(directory, "symbolic-ref", "--quiet", "HEAD"),
  ])
  const ref = await git(directory, "rev-parse", "--verify", `${head || "HEAD"}^{commit}`)
  const attributes = originAttributes(origin)
  const name = attributes["project.name"] ?? basename(projectRoot)
  return {
    ...attributes,
    ...(name && { "project.name": name }),
    ...(head.startsWith("refs/heads/") && { "project.branch": head.slice("refs/heads/".length) }),
    ...(ref && { "project.ref": ref }),
  }
}
