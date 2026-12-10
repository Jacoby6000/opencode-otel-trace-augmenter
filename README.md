# opencode-otel-trace-augmenter

Adds Git worktree attributes to OpenCode’s native model and tool spans, including the `SessionStep.attempt` span that carries token usage. Uses the existing exporter.

## Install

```sh
git clone https://github.com/jacoby6000/opencode-otel-trace-augmenter.git \
  "${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins/opencode-otel-trace-augmenter"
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

These are plugin estimates from the assembled prompt, not billed usage or a copy of OpenCode’s historical context report. Text uses character-length heuristics; media uses type/size estimates. Opaque reasoning, subsequent prompt rewrites, and provider serialization can change the actual count. Only numeric counts are added to the span.

Verified with OpenCode 2.4.6 and HTTP model calls. The plugin relies on native span names; check captured spans after upgrading OpenCode.
