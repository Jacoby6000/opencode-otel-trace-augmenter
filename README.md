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
| `project.name` | Last path component of `origin`, without `.git` |
| `project.org` | Immediate parent namespace of a hosted origin |
| `project.branch` | Worktree branch; omitted on detached HEAD |
| `project.ref` | Full commit SHA; omitted before the first commit |

Missing Git fields are omitted. Outside a repository, only `location.directory` is added.

## Context estimates

On `SessionStep.attempt`, `opencode.context.estimated_tokens.*` describes the primary model request at the context hook:

- `standing`: system text (including skill listings, instructions, and catalog guidance) plus direct tool schemas.
- `total`: standing overhead plus estimated conversation history and media.
- `bucket.<category>`: contributions to `total`. Categories include `instructions`, `skills`, `tools` (schemas only), `mcp`, `cm_catalog`, `agents`, `files`, `shell`, `codemode`, `tool_io`, `chat`, `reasoning`, `compaction`, `notices`, and `media`. Empty buckets are omitted. The buckets sum to `total`; `standing` is already included.

- `bucket.shell.<command>`: a call and its matching result count here when the submitted operations identify one command name. `git add .; git status` counts under `shell.git`; `git status; rg TODO` and `git diff | head` count under `shell.mixed`. Nothing is divided or counted twice. Plain shell setup is skipped; substitutions in assignments are inspected. `bucket.shell` is the fallback for unknown or setup-only commands and unmatched results. Older spans may attribute an entire chain to its first command.
- `tool_calls` and `tool_results`: subtotals for tool names and arguments, and returned content respectively. Both are already included in `total`. Each `opencode.context.tool_usage` span event reports the same two subtotals for one `gen_ai.tool.name` in the request history. In Tempo, search for `{ event:name = "opencode.context.tool_usage" && event.gen_ai.tool.name = "read" }` and expand the matching events.

Text uses `o200k_base` for every model (a proxy where the model uses a different encoding). Media uses type/size estimates. The counts describe retained request content, not unique outputs or billed usage. Tool definitions are counted separately; prior tool calls and results count again when resent. Code Mode calls are attributed to the outer tool visible in the prompt. Provider framing, serialization, and prompt rewrites can change the actual count.

## Shell statement counts

Each shell `Tool.execute` span records one `opencode.shell.statement.submitted` event per non-setup statement in the submitted script. `bash -lc 'git status; rg TODO'` records `git` and `rg` in order. A literal `-c` script is measured without its wrapper. Pipelines and `&&` chains remain one statement. Events describe submissions even if an earlier failure stopped execution. Use `opencode.shell.index` for source order; event timestamps are the tool span start, not observed statement start times.

In Tempo, find matching spans with `{ event:name = "opencode.shell.statement.submitted" && event.opencode.shell.command = "git" }`. Update panels using the previous event name `opencode.shell.statement`. Count events rather than matching spans to include repeated commands.

`bash -c 'git status; rg TODO' _ arg` still reports `git` and `rg`: `_` and `arg` are positional arguments, not statements. `env FOO=1 git status` and `exec git status` attribute to `git`. These wrappers can be nested. Options such as `env -S` that would require interpreting another argument string leave attribution on the wrapper.

Each event's `opencode.shell.estimated_tokens.command` counts the `o200k_base` tokens in that statement's command text. Commands with the same binary get separate measurements by index. This excludes separators, setup statements, tool argument framing, and output. It is a separate measurement, not an addition to the request's `tool_calls` estimate. If parsing fails, one `shell` event counts the whole script.

Verified with OpenCode 2.4.6 and HTTP model calls. The plugin relies on native span names; check captured spans after upgrading OpenCode.
