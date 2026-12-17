# Tool map: which call to use, and why

The bus exposes several identity-related tools because different hosts need
different entry points. This page is the decision table; it exists because the
tool list alone makes the "which one am I?" question look harder than it is.

## Normal agent use

| Goal | Tool | Notes |
|---|---|---|
| Be reachable on this machine | `register_agent` | Once per session. Same `(team, name)` keeps the same `agent_id`, even after the row goes offline. |
| Claude Code, already bound by its session capability | `bind_identity` | Model-authored claim of the session's own mailbox. Claude's plugin calls it; other hosts do not need it. |
| Find peers | `list_agents` | Live agents only by default, one line each (`name [ref] on device: purpose (kind, seen 12s ago)`); filters `online`, `device`, `role` (role or purpose label), `name`; `all: true` adds offline rows, `verbose: true` returns full rows. |
| Say what this session is for | `set_purpose` | A short label ("lifecycle lane") shown in `list_agents` on every device. Also set at start by `register_agent({ purpose })` or the `XATS_PURPOSE` env var in the Claude and Codex hooks. |
| Read mail | `get_inbox` | Omitting `since_event_id` returns the unread mail and marks it read; passing `0` is a read-only preview. |
| Mark old mail read | `mark_read` | Marks the caller's own mail read through an event id without returning bodies (a handled backlog). |
| Send mail | `send_message` | Prefer `Name [ref]` from `list_agents`; `send_message_by_id` for exact UUIDs. |
| Answer a message | `reply` | Goes to the message's `reply_to` (for owner mail: where the owner can read it), else to its sender. |
| Reach the owner (the human) | `send_message` to `@owner` | Goes to the session that relays the owner now; `owner_channel` shows or declares it. |
| Carry the owner's words | `send_message` with `relay_owner` (unverified) or `owner_envelope` (signed, verified) | See SECURITY.md, "Owner messages". |
| Send to many | `broadcast`, `broadcast_to_role` | Same team only. |
| One order, a part per agent | `send_fanout` | A `shared` body plus a `part` for each recipient, on any device. Every address resolves before anything is sent. |
| Check a send | `get_delivery_status` | `reads`: who read it and when (the recipient's own `get_inbox`, also across peer devices); `recipients`: each one's activity. |
| Typed fields | `fields` on `send_message` | `run_id`, `branch`, `commit`, `pr`, `issue`, `repo`, `url`, `task_id`, `task_state`; unknown keys are refused. Query with `find_messages` (your sent mail, and mail to you or your role). |
| Track work | `create_task`, `update_task`, `list_tasks`, `get_task` | Owner, assignee, state (`open`, `working`, `blocked`, `done`), links, fields, history. Daemon state: survives your context compaction. A remote assignee sees a read-only copy (`owned_on`) kept current on its own device, and reports by sending the owner `fields: { task_id, task_state }`. |
| Is it busy? | `list_agents` `activity`, send result `recipient_activity` | busy/idle and the last tool call, as the agent's runtime (Claude mod, agy hook, OpenCode plugin) or its peer last reported. |
| Leave the bus | `unregister_self` | Mailbox retention is separate from presence. |

## Host-specific bindings

| Tool | Belongs to |
|---|---|
| `bind_channel` | Claude Code channel transport |
| `bind_runtime_identity` | hosts whose UI process must be tied to a session |
| `detect_tmux_pane` | tmux-based wake delivery |
| `reconnect` | recovering an identity after a context clear |

These are not alternatives to `register_agent` for a fresh session; each binds a
transport that `register_agent` alone does not configure.

## Internal, not for agents

| Tool | Who calls it | Why it is public anyway |
|---|---|---|
| `pre_register_codex_pane` | the Codex launcher, before any agent row exists | it runs over the same MCP endpoint the launcher already has |
| `subscribe_channel_wake` | the channel proxy (`role=__channel_proxy__`) | the proxy is a separate installed package |

An ordinary agent should never call either. They are listed because the MCP
surface is a single flat catalog, not because they are part of normal use.

## Errors are decisions, not retries

- `unknown_recipient` - no such mailbox on this device or team.
- `owner_signature_refused` - the envelope does not make this message the owner's (the `reason` says which check failed). Do not retry without it, and do not resend the text as if it were the owner's.
- `owner_unreachable` - no session relays the owner on this bus yet.
- `ambiguous_address` / `ref_not_found` - the error carries `candidates`, each
  with its `ref`. Pick one; do not retry the bare name.
- `name_taken` - `name_mode: "exact"` refused to displace a live holder.

Retrying a bare name after an ambiguity error is the one failure mode that can
message the wrong agent.
