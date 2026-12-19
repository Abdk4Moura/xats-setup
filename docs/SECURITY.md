# Security model

What Cross-Agent Teams protects, what it does not, and what a user decides when
pairing a peer. This release builds on the earlier xats work, with substantial
changes to the daemon, agent integrations, identity, and optional direct-peer
transport. The npm installer remains `xats-setup`; older internal names such as
`cross-agent-teams-mcp` remain for compatibility.

## The short version

- The local agent bus is bound to loopback. It is not exposed to the network by
default. Enabling the separate peer service is an explicit network-listening
choice.
- Discovery finds candidates; it does not grant trust. Trust comes from one of
two places: an explicit manual approval, or (policy `auto` / `overlay-members`)
the membership answer of an overlay that authenticates source addresses
(tunlion, tailscale). Saved `shared` and `open` values are not enforced and
behave as manual.
- Paired peers communicate directly over HTTPS. Requests are authenticated
with the peer's Ed25519 key and TLS is pinned to the paired certificate. This
is not a signed per-message envelope or a sealed relay protocol.
- Peer messages are untrusted input, like email or a web page. Pairing says you
recognize the peer, not that its messages are safe.

## Trust boundaries

| Boundary | What the implementation provides |
|---|---|
| Network → local agent bus | The daemon binds to loopback. The separate peer listener is disabled until explicitly enabled. Loopback is not a per-user access-control boundary against other local processes. |
| Network → peer listener | Direct HTTPS, pinned peer TLS certificates, and Ed25519 signatures on paired-peer requests. Request timestamps and nonces are checked to limit replay. |
| Discovery → trust | mDNS and invites identify candidates only. Without an overlay membership provider, a human approval is required before the peer is added to the local trust store. |
| Overlay → trust | With `overlay-members`, a peer is trusted only while the overlay lists it as a device of this network, only for the xats key bound through the overlay, and only from that device's overlay address. See below. |
| Paired peer → agents | Only a currently trusted peer can make authenticated federation requests. The message body is still untrusted model input. |
| Relay → messages | No relay service or sealed-relay mode is shipped. Stage 1 connects peers directly. |
| Peer → your files | xats transports messages and rosters; it does not provide file transfer. What an agent does with message content is outside the transport boundary. |

The peer request signature covers the HTTP method, versioned path, timestamp,
nonce, and body hash. TLS protects the direct connection and the peer certificate
is pinned. Messages are not independently signed and encrypted as durable,
recipient-sealed objects; do not describe transport authentication as end-to-end
message-envelope security.

## Pairing and saved approval policy

The supported approval behavior today is **manual**: a candidate request becomes
pending, and a user explicitly approves or denies it. Discovery alone never adds
a trusted peer.

The peer config parser accepts and saves `autoApprove: manual|shared|open`, and a
policy helper exists, but the pairing runtime does not call that helper. Thus
`shared` and `open` do **not** currently auto-approve peers. Leave the setting at
`manual`; do not rely on the other values to change pairing behavior.

Pairing invites are short-lived credentials used to establish a candidate
connection. Keep them private and delete them after use. Possession of an invite
is not itself trust: the inviter still approves the pending request.

## Overlay membership (`overlay-members`)

When the policy is `auto` (the default) and an overlay here can say which device
sent a connection, the bridge takes identity, trust, naming and addressing from
that overlay and keeps none of its own: no pairing, no `peers.json`, no prompts.
One interface (`lib/overlay-trust.mjs`) answers "is this a device of my network,
which one, and its name"; each overlay is a provider:

| Overlay | Membership | Why the source address is authentic | Name |
|---|---|---|---|
| tunlion | `tunlion devices --json`: owner-enrolled, active, non-ephemeral devices. Join-key members (CI runners) are not trusted. | The overlay IPv6 address is a hash of the device key; tunlion routes an address only to the link that proved that key, and its L3 gate drops any packet whose source is not the sending link's own address. | the owner-signed device name |
| tailscale | `tailscale status --json`: nodes of this tailnet (not nodes shared in), optionally `overlayRestrict: same-user` or `tag:<name>`. | WireGuard admits a packet only from the node key that owns its source address; `tailscale whois` names the node. | the MagicDNS machine name |
| netbird, zerotier, static | none: their CLIs offer no authenticated address-to-device lookup. Discovery only; manual approval. | | |

Binding: the bridge dials a member's overlay address and reads its signed
`/info` (only that device receives packets for that address), or accepts a
`hello` signed by the presented xats key that arrives from a member's address.
Every later request must be signed by that key and come from that member's
overlay address. The listener binds the overlay address only.

Revocation: membership is re-read when the overlay signals a change, and
otherwise on a fixed interval. tunlion signals a change through the two files
that decide membership, its access store (`access/objects.log`) and its key
revocations (`revoked-keys.json`): on a change the last answer trusts nobody
until membership is read again (over tunlion's read socket), and a device it no
longer lists loses its binding and its agents are removed. A member's
certificate or access end time also ends its trust at that moment, with no
signal, and membership is read again then. Without a signal (tunlion running
as another account, or the watch failing) tunlion is re-read every 5 minutes,
which bounds revocation; tailscale, which has no signal, every 15 seconds.
While the overlay is not answering (its last answer is older than twice that
interval),
members already bound under its last fresh answer stay bound for at most 24
hours after that answer (`STALE_BINDING_MAX_MS` in `lib/overlay-trust.mjs`),
and nobody new is bound; `peer status` says "overlay stale since <time>". After
24 hours they drop. The first fresh answer removes any member that left
meanwhile.

Threat note: a device removed from the overlay while the overlay is down (or
unreachable from this machine) keeps its xats trust here for at most 24 hours
after the last fresh answer, or until the overlay answers again, whichever is
first. Removing a device in an emergency should also revoke it locally
(`xats peer revoke <deviceId>`) on machines that cannot reach the overlay.

## Fallback path

Cross-machine delivery does not depend on the overlay alone. Each bridge tells
its trusted peers (authenticated `GET /xats/peer/v1/endpoints`) where else it
listens: its non-overlay addresses. When the main listener is bound to the
overlay address, a second listener on the other interfaces serves only peers
that are already trusted; it never pairs or binds anyone. Requests go over the
primary endpoint and move to a fallback endpoint automatically when the primary
is unreachable, re-trying the primary once a minute. `peer status` shows the
path in use per peer. TLS pinning and request signatures are the same on every
path; a peer behind NAT still reaches the other side and pulls its mail.

Limits: trust is per device, not per user on that device; any local process on
a member device can present itself from that device's address. An overlay
running in userspace mode (no kernel interface) cannot provide authenticated
source addresses to the bridge, so no peer is trusted through it.

## Owner messages

The owner is the person the agents work for. A lane must be able to tell "the
owner decided X" from "a peer says the owner decided X", including when the
owner can only reach the bus through another session (locked out of his own
machine, typing into a build box).

Mechanism (`lib/owner-key.mjs`, decided in one place, `daemon/src/daemon/owner.ts`):

- One Ed25519 owner key, made with `xats-setup owner init` on an owner device.
  The private key stays in `~/.xats/owner/owner-key.json` (0600) on owner
  devices. Its id is derived from the key the same way a peer's device id is.
- Every device that should honour owner messages pins the public key with
  `xats-setup owner pin`. Pinning is local and explicit, like a manual peer
  approval. It is never taken from the network: a peer cannot pin, replace or
  "share" an owner key, and replacing a pin needs `--replace`.
- The owner signs one message for one recipient: the signature covers the
  recipient (team, name, device), the SHA-256 of subject and body, the reply
  address, the issue time and a nonce. `owner sign` prints the envelope for any
  relay to carry; `owner send` signs and sends from the owner device.
- Each receiving daemon verifies against its own pin and records `verified` or
  `unverified` with the reason. Lanes see the daemon's verdict (`authority` in
  `get_inbox`, the label in the Claude notice), never the sender's claim.

| Attack | Outcome |
|---|---|
| Peer or session writes "owner says X", or sends with `relay_owner` | Delivered as `unverified` (`unsigned_relay`). A relay can say the owner is talking through it; it cannot make that authoritative. |
| Envelope signed by another key, or claiming the owner id with a bad signature | Refused at a local send (`owner_signature_refused`). Arriving from a peer: delivered as text, `unverified`. |
| Relay edits the text of a signed message | Refused (`owner_message_altered`). |
| Relay re-aims a signed message at another lane or device | Refused (`owner_message_for_another_recipient`). |
| Relay changes where replies go | Refused (`bad_owner_signature`; `reply_to` is signed). For unsigned relays the reply address is always the sender itself. |
| Relay sends the same signed message twice | Second copy refused (`owner_message_replayed`); each daemon remembers accepted nonces for twice the validity window. |
| Old signature dug up later | Refused after 24 hours (`owner_message_expired`); a signature more than 5 minutes in the future is refused too. |
| Device without a pin | Message delivered `unverified` (`no_owner_key_pinned`); the envelope is kept so a device that has the pin verifies it. |

Why peer arrivals are delivered rather than dropped: refusing would stall the
peer forwarder and hide what happened. The authority is what is refused; the
text stays ordinary, untrusted peer mail.

Replies and the owner channel: a message carrying the owner's words records
where the owner can be reached (`reply_to`: the signed address, else the
relaying session). `reply` answers there, and mail to `@owner` goes to the most
recent such relay; `owner_channel` shows it and whether it was proven by a
signature. Bound on misuse: an unsigned relay can make `@owner` mail come to
itself, never elsewhere, and the channel is marked unverified when it does. A
lane answering a verified message with `reply` uses the signed address.

What this does not protect:

- The owner key on a compromised owner device. Physical or account access to an
  owner device means the key is compromised; re-run `owner init` on a clean
  device and re-pin everywhere with `--replace`.
- A compromised receiving device: its daemon decides the verdict for its lanes.
  It cannot affect any other device's verdict, because each verifies itself.
- What a lane does with a verified instruction. The signature proves who said
  it, not that it is safe.
- Messages the owner types through a relay without the key (the locked-out
  case): they are `unverified` by design. Sign on any device that holds the key
  (or pass a signed envelope to the relay) when the words must carry authority.

## Bind recovery

A Claude session claims its MCP connection with a short code shown in its
SessionStart context: single use, 15 minutes. Recovery does not depend on that
code. When an xats tool reports the session unbound, the session's own
PostToolUse hook reads the session's bind token (0600, `~/.xats/sessions`) and
asks the daemon (`/api/bind-code`, loopback only) for a fresh single-use code,
which it hands to the model. The token already is the binding authority (the
daemon accepts it directly), so deriving a code from it grants nothing new; a
wrong token, another agent's token, or an offline identity gets no code.

## Revocation

Revoking a peer removes its local trust record, stops federation/reconnect state,
and causes subsequent requests from that peer to be rejected by this instance.
Revocation is local, not a permanent global denylist: a peer could be paired
again if a new request is made and a user explicitly approves it. Do not claim
that a revoked key can never be accepted again.

## Prompt injection: the honest position

A peer message can enter an agent's context. If that agent can use tools, a
malicious message may influence actions. The transport cannot make the content
safe:

- Only currently paired peers can send federation traffic.
- Host integrations label incoming notices as peer mail. This attribution helps
  identify the source; it is not a model sandbox or a security policy.
- Integrations avoid disguising peer mail as text typed by the user. Claude's
  mod uses an attributed plugin prompt; other hosts use their own notice/context
  mechanisms. A queued notice does not imply an in-flight task is interrupted.
- Message-size limits bound request size, not the semantic risk of a message.

Treat peer approval as granting a collaborator the ability to place text in an
agent's working context. Review tool permissions and the agent's behavior
accordingly.

## What is out of scope

- A compromised local account or malicious local process. The loopback service is
  not an isolation boundary between users or processes on the same host.
- A malicious approved peer, or prompt injection through a peer's content.
- Denial of service by an approved peer. Request and body limits reduce some
  resource risks but do not prevent all service disruption.
- Peer connectivity when neither side can open a connection to the other. When
  only one side can (a host firewall or NAT on the other), the side that can dial
  also pushes its roster and pulls the mail addressed to it.
- Per-message signatures for peer mail (only owner messages are signed; see
  above), recipient-sealed relays, offline/internet federation,
  and automatic approval for `shared`/`open`; these are not shipped capabilities.

## Reporting

Report security issues privately through the repository's security advisory
process rather than a public issue. Include the package/build revision, platform,
and the local or peer delivery path involved. The daemon's `/health` version is
currently a static daemon version string; do not use it as proof of the npm
package version.
