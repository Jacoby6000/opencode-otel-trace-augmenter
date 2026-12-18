# opencode-otel-trace-augmenter

Adds Git worktree attributes to OpenCode’s native model and tool spans, including the `SessionStep.attempt` span that carries token usage. Uses the existing exporter.

## Install

```sh
git clone https://github.com/jacoby6000/opencode-otel-trace-augmenter.git \
  "${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins/opencode-otel-trace-augmenter"
npm ci --prefix "${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins/opencode-otel-trace-augmenter"
```

OpenCode discovers the plugin in that directory. [Configure native OTLP export](https://opencode.ai/docs/troubleshooting/#export-telemetry) on the background service to send spans to your collector.

## Attributes

| Attribute | Value |
| --- | --- |
| `location.directory` | OpenCode working directory |
| `project.name` | Repository name from `origin`; falls back to the folder name of OpenCode’s canonical project root |
| `project.org` | Immediate parent namespace of a hosted origin |
| `project.branch` | Worktree branch; omitted on detached HEAD |
| `project.ref` | Full commit SHA; omitted before the first commit |

Missing Git fields are omitted. The folder fallback also applies outside Git repositories. A filesystem root has no folder name.

## Context estimates

### OpenAI weekly subscription quota

In Grafana Explore → Tempo, search `{ event:name = "opencode.openai.weekly_quota" }`.
Each event on `SessionStep.attempt` reports the default Codex account quota from an OpenAI response:
`opencode.openai.weekly.remaining_percent` and, when available, `opencode.openai.weekly.reset_unix_seconds`.
Use the newest event's value and timestamp across projects; snapshots are account-wide and must not be summed.
No observation means unknown. The last observation may be stale after its reset or after activity in another client.
The plugin reads only 10,080-minute windows from Codex response headers or WebSocket rate-limit events; it does not poll the account.

### Per-request token estimates

On `SessionStep.attempt`, `opencode.context.estimated_tokens.*` describes the primary model request at the context hook:

- `standing`: system text (including skill listings, instructions, and catalog guidance) plus direct tool schemas.
- `total`: standing overhead plus estimated conversation history and media.
- `bucket.<category>`: contributions to `total`. Categories include `instructions`, `skills`, `tools` (schemas only), `mcp`, `cm_catalog`, `agents`, `files`, `shell`, `codemode`, `tool_io`, `chat`, `reasoning`, `compaction`, `notices`, and `media`. Empty buckets are omitted. The buckets sum to `total`; `standing` is already included.
- `instructions.<scope>`: subtotals of `bucket.instructions`, not additional tokens. `agent` includes the untagged first block when followed by tagged instructions. `global` identifies the standard OpenCode and Claude global rules paths, `project` other `AGENTS.md` or `CLAUDE.md` paths, and `environment` the date and environment. `unknown` includes unmatched text, separators and ambiguous updates. File scope is inferred from paths; no file names or prompt text are emitted by these attributes.

- `bucket.shell.<command>`: the first literal command after setup gets the call and its matching result text. For example, `/usr/bin/git diff | head` and `bash -lc 'set -e; git status'` both count under `bucket.shell.git`. The parser skips leading variable assignments and setup builtins: `set`, `setopt`, `unsetopt`, `shopt`, `export`, `unset`, `readonly`, `declare`, `typeset`, `umask`, and `cd`. Pipelines and chains count once. Setup-only commands, unsupported syntax in the command prefix, and results with no retained call fall back to `bucket.shell.unknown`. Older spans may use `bucket.shell` for the fallback or for all shell usage.
- `tool_calls` and `tool_results`: subtotals for tool names and arguments, and returned content respectively. Both are already included in `total`. Each `opencode.context.tool_usage` span event reports the same two subtotals for one `gen_ai.tool.name` in the request history. In Tempo, search for `{ event:name = "opencode.context.tool_usage" && event.gen_ai.tool.name = "read" }` and expand the matching events.
- Shell usage events keep `gen_ai.tool.name = "shell"` and set `opencode.tool.command` to the recognized command or `"unknown"`. The command events and any unrecognized remainder replace the aggregate shell event; their counts sum to the shell total.

Text uses `o200k_base` for every model (a proxy where the model uses a different encoding). Media uses type/size estimates. The counts describe retained request content, not unique outputs or billed usage. Tool definitions are counted separately; prior tool calls and results count again when resent. Code Mode calls are attributed to the outer tool visible in the prompt. Provider framing, serialization, and prompt rewrites can change the actual count.

Verified with OpenCode 2.4.6 and HTTP model calls. The plugin relies on native span names; check captured spans after upgrading OpenCode.
