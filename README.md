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

Verified with OpenCode 2.4.6 and HTTP model calls. The plugin relies on native span names; check captured spans after upgrading OpenCode.
