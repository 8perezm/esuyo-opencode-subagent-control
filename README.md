# esuyo-opencode-subagent-control

An OpenCode V2 **server plugin** that lets a parent session inspect and steer
its own descendant subagent sessions, instead of waiting passively for each
child to go idle and report back.

Subagents run in their own child sessions in the background, and by default
the parent only receives a report when a child goes idle. This plugin exposes
that child-session tree to the parent agent as typed tools:

| Tool | What it does |
| --- | --- |
| `subagent_control.list_children` | List direct subagent children of the calling session, or the whole descendant tree (`recursive: true`), with agent/model/status/tokens/cost per session. |
| `subagent_control.child_status` | One descendant’s status (running/idle/finished), pending permission requests (surfaced only — never answered), and the most recent message summaries. |
| `subagent_control.child_activity` | Messages since this plugin last reported on that child (per caller+target cursor kept in plugin storage), summarized compactly. Assistant reasoning is omitted. |
| `subagent_control.child_send` | Send a message to a descendant: `delivery: "steer"` (default) lands before its next model call, even mid-work; `delivery: "queue"` waits until its current work finishes. |
| `subagent_control.children_send` | Broadcast the same message to multiple descendants at once (e.g. “use endpoint X instead”). With no `sessionIDs`, targets all active direct children and skips finished ones; explicit IDs are always sent. One permission assert covers the batch. |

## Safety model

- **Descendant-only.** Every tool resolves the target’s parent chain and
  refuses unless it leads to the calling session. A session cannot inspect or
  steer siblings, ancestors, or unrelated sessions through this plugin.
- **Sending is permission-gated.** `child_send` and `children_send` call
  `permission.assert` with action `subagent_control.send` and the target
  session ID(s) as resources, attached to the tool call. Configure rules like
  any other action, e.g. to always ask:

  ```jsonc
  {
    "agents": {
      "build": {
        "permissions": [
          { "action": "subagent_control.send", "resource": "*", "effect": "ask" }
        ]
      }
    }
  }
  ```

- **Permissions are read-only.** Pending permission requests on a child are
  listed by `child_status` for you to surface to the user; the plugin never
  replies to them.
- No interrupt tool (yet): steer/queue are cooperative and land at the
  child’s next model-call boundary. A child stuck in a long tool call or a
  permission prompt won’t move until that settles — `child_status` surfaces
  the pending permission so the user can resolve it; the plugin never answers
  permissions itself.

## Install

This repository is the plugin package. To use it in a project, add it to that
project’s `opencode.json(c)`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["esuyo-opencode-subagent-control"]
}
```

…after publishing, or point at a local checkout/path during development:

```jsonc
{
  "plugins": ["/absolute/path/to/esuyo-opencode-subagent-control"]
}
```

For work in this repo, `.opencode/plugins/esuyo-subagent-control/index.ts`
re-exports the package entry point, and OpenCode auto-loads plugins under
`.opencode/plugins/` — no config entry needed. (A relative `"."` entry in
`opencode.jsonc` does **not** work for this: it resolves against the server
process's working directory, not the workspace.)

Requires OpenCode V2 (`@opencode/plugin` 2.6.x). The underlying session
HttpApi is still experimental, so pin/test against the OpenCode version you
run.

## Develop

```sh
npm install
npm run typecheck
```

The runtime loads the TypeScript source directly (`exports` points at
`src/index.ts`); `dist/` is only for ad-hoc checks.

## Limitations / not yet

- Poll-based (`child_status` / `child_activity`), not live event streaming.
- `child_activity` reads the child’s full context server-side and slices
  before returning, so very long child transcripts cost time/memory per call
  (the parent’s context only receives the summaries).
- No `interrupt`, no permission replies, no TUI panel — deliberate Phase 1
  scope. Those are natural follow-ups in the same package (server tools for
  interrupt behind the same permission action; a TUI part for a live tree).
