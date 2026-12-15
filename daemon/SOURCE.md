# Lineage

`xats-daemon` is a daemon we maintain, not a fork that tracks anything.

- **Ancestry:** contains code derived from
  [`jtianling/cross-agent-teams-mcp`](https://github.com/jtianling/cross-agent-teams-mcp)
  (MIT), upstream basis commit **`7c37997`** (the 0.7.4 gitHead). Copyright in
  that work remains with its authors; see `NOTICE`.
- **Imported as a snapshot, not a git fork.** The tree arrived from a private
  repository whose history is `c3244f0` (orphan import, no parent) → `c04a6df` →
  `590de06`, then imported into this repo's `daemon/`. There is therefore **no
  merge base** with upstream and none is implied: `git merge upstream/main`
  would not be meaningful here. A real merge base would have to be created by
  branching from `7c37997` and importing the tree as one commit.
- **Both extra routes are reconstructed, not upstream.** An exhaustive search of
  every branch and PR ref of `jtianling/cross-agent-teams-mcp` finds neither
  `/api/agents/all` nor `/api/events` — `git log -S` is empty for both. They
  originated in a patched bundle that was never upstream, so they are ours: added
  here deliberately and marked as such.
- **No upstream claim.** This is not "stock 0.7.4" and not "0.7.4 plus patches".
  There is no upstream commit whose contents equal this tree, and none is
  implied. The version here is ours.
- **Why it is ours:** the published package and the vendored copy we used to run
  disagreed about which REST endpoints exist (3 vs 8), the published source map
  matched neither, and the features we depend on live in neither
  (`session_key`, honest peer wake, hostname-safe labels). Reconciling that
  against a moving upstream costs more than owning four files.

## What differs from the published package

Functional changes, all covered by tests in the consuming repo:

| Area | Change |
|---|---|
| identity | `session_key` persisted on register, exposed in `agents.list` and the public row, so a client that knows only its own session id can find its agent |
| wake | a Claude Code peer is never woken by typing into a tmux pane; without a live channel the wake reports `no_transport_available` and the mail waits in the inbox |
| device label | a hostname that normalises to nothing, or exceeds 64 chars, no longer prevents startup — it is shortened deterministically (55 chars + 8 hex) or falls back to `local`; an explicit `--device` still fails loudly |
| roster | `/api/agents/all` (every team) added, with `listAllAgents`, because peer federation advertises the whole bus; it existed only in a vendored bundle we ran, so it is **reconstructed**, not inherited |
| addresses | an agent's address is (name, device label) on every bus. A peer shadow (`role: __peer_shadow__`) registers under the remote agent's real name and its own machine's device label; `/api/send` `from` and `/api/inbox` take an optional `device` so the bridge can act for it. `name:device` resolves exactly; a bare name prefers the local holder and otherwise resolves only when one agent on any device holds it |
| device relabel | the daemon records the label it last ran under (`daemon_meta`) and moves local rows to a new label on start, so changing the label keeps every identity; the derived default is the short hostname (`vps123.example.net` becomes `vps123`) |
| arrival wait | `/api/arrivals/wait?after=N` returns when any message commits after hub version N. It carries no mail (the inbox stays the only authority); the peer bridge uses it to forward on send instead of on its sync tick |
| SSE | `/api/events` is **removed** (see `CHANGELOG.md`). This is a breaking API change against the bundle that was previously shipped, not a provenance detail. Wake latency comes from the client's 3 s poll; the endpoint existed to shave that to ~0 and was not worth a second delivery path to maintain |

## Build

```bash
npm ci && npm run build   # esbuild -> dist/cli.js, deps external
```

The build is a single bundled ESM entry with dependencies external, matching the
consumer's install layout (`~/.xats/daemon/node_modules/xats-daemon`).
