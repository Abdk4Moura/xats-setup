/**
 * xats mod for Claude Code.
 *
 * Two jobs, both about fidelity:
 *
 *  1. Draw xats mail where Claude Code draws its own notices — the band above
 *     the prompt and a pane — instead of pushing text through the composer.
 *  2. Deliver mail to Claude as a plugin-attributed prompt, never as the
 *     person's own words. `$.prompt.submit({ text })` renders as
 *     "Prompt from the xats plugin"; `asUser: true` would fake the user and is
 *     deliberately never used here.
 *
 * Identity stays with the SessionStart hook (xats-hook.mjs), which registers
 * the session on the bus. This mod only discovers that registration by
 * session key, heartbeats it, and reads what is waiting.
 *
 * Note: `$.prompt.submit` may not be called from a hook that is holding a turn
 * (a command.run hook deadlocks), so delivery is always scheduled from the
 * poll timer, which is a background job.
 */

// Native helpers stay in this hooks module because older supported hosts do
// not follow the mods API ($) across an imported function boundary.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STAGES = ["transport-written", "host-queued", "inbox-consumed", "held", "refused", "expired", "failed", "unknown"];
const NATIVE_OBSERVATIONS = ["host-queued", "held", "refused", "expired", "failed"];
let bridge = null;
let error = "";

function cleanLine(value) {
  return String(value ?? "").replace(/[\r\n\x00-\x1f\x7f]/g, " ").slice(0, 180);
}

function peerLabel(peer) {
  return `xats:${cleanLine(peer.name)}${peer.ref ? ` [${cleanLine(peer.ref)}]` : ""}`;
}

function nativeAddress(peer, state) {
  return `uds:${state.socketDir}/xats-${state.ownerPid}-${peer.agent_id.replace(/-/g, "").toLowerCase().slice(0, 12)}.sock`;
}

function validPeer(peer, state) {
  return peer && UUID.test(peer.agent_id) && typeof peer.name === "string" &&
    typeof peer.address === "string" && Boolean(state.socketDir && state.ownerPid) &&
    peer.address === nativeAddress(peer, state) &&
    !peer.address.includes("..") &&
    !/[\x00-\x1f]/.test(peer.address);
}

function receive(state, value) {
  if (!value || typeof value !== "object") return;
  if (value.kind === "peers") {
    state.rawPeers = Array.isArray(value.peers) ? value.peers.slice(0, 128) : [];
    if (state.pid) state.peers = state.rawPeers.filter(peer => validPeer(peer, state));
  } else if (value.kind === "receipt") {
    const request = state.requests.get(value.attempt_id);
    if (!request || request.generation !== value.generation || request.event_id !== value.event_id ||
        !STAGES.includes(value.stage)) return;
    const prior = state.latest.get(value.attempt_id)?.stage;
    if (["refused", "expired", "failed"].includes(prior) && prior !== value.stage) return;
    if (prior === "host-queued" && ["transport-written", "unknown", "held"].includes(value.stage)) return;
    state.receipts.push(value);
    state.latest.set(value.attempt_id, value);
    if (["host-queued", "refused", "expired", "failed", "inbox-consumed"].includes(value.stage)) delete request.text;
  } else if (value.kind === "diagnostic") {
    error = cleanLine(value.reason || "native peer diagnostic");
  }
}

async function runBridge($, state, request) {
  let buffered = "";
  try {
    for await (const chunk of $.process.spawn(request)) {
      if (chunk.stream !== "stdout") continue;
      buffered += chunk.text;
      if (buffered.length > 1024 * 1024) throw new Error("native status overflow");
      let end;
      while ((end = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 1);
        let value;
        try { value = JSON.parse(line); } catch { continue; }
        if (value.kind === "ready") {
          if (value.state_dir !== state.root || !Number.isSafeInteger(value.pid) || value.pid <= 1) {
            throw new Error("invalid native helper identity");
          }
          const parent = state.ownerSocket.slice(0, state.ownerSocket.lastIndexOf("/"));
          const ownerPid = state.ownerSocket.slice(state.ownerSocket.lastIndexOf("/") + 1, -5);
          // The helper PID is deliberately not part of the address: a helper
          // restart must not invalidate an address a peer already listed, and
          // the native host only runs a safety check on real uds paths.
          if (value.socket_dir !== parent || String(value.owner_pid) !== ownerPid) {
            throw new Error("invalid native socket namespace");
          }
          state.pid = value.pid;
          state.socketDir = parent;
          state.ownerPid = ownerPid;
          if (state.closed) {
            await $.fs.write(`${state.root}/stop-${state.pid}`, "stop\n");
            continue;
          }
          state.ready = true;
          state.everReady = true;
          state.peers = state.rawPeers.filter(peer => validPeer(peer, state));
          state.resolve(true);
          error = "";
        } else if (value.kind === "unavailable") {
          error = `native helper unavailable (${cleanLine(value.reason)})`;
        } else {
          receive(state, value);
          if (value.kind === "receipt") scheduleNativeReceiptFlush($);
        }
      }
    }
  } catch {
    error = "native helper stopped or could not start";
  } finally {
    state.ready = false;
    state.resolve(false);
  }
}

export async function stopNativeBridge($) {
  const state = bridge;
  if (!state) return;
  state.closed = true;
  state.ready = false;
  if (state.pid) {
    try { await $.fs.write(`${state.root}/stop-${state.pid}`, "stop\n"); } catch { /* unload closes its stream too */ }
  }
  bridge = null;
}

export async function connectNativeBridge($, { cursorPath, agentId, base, rearm = false }) {
  const wasSelected = Boolean(bridge?.everReady);
  if (bridge?.agentId === agentId && bridge.cursorPath === cursorPath && (bridge.ready || !rearm)) {
    return bridge.ready || bridge.everReady;
  }
  if (String(await $.env.get("XATS_NATIVE_PEERS")) === "0") return false;
  const socket = String((await $.env.get("CLAUDE_CODE_MESSAGING_SOCKET")) || "");
  if (!/^\/[^\x00\r\n]*\/[1-9][0-9]*\.sock$/.test(socket)) return false;
  const home = (await $.env.get("HOME")) || "";
  const session = cursorPath.match(/\/([A-Za-z0-9_-]{1,128})\.cursor\.json$/)?.[1];
  if (!home.startsWith("/") || !session || !UUID.test(agentId)) return false;
  // Capability selection precedes native I/O. Old daemons keep the connected
  // transport; a previously selected native owner never switches transports.
  try {
    if (!localLease) return wasSelected;
    await validateLocalLease($, localLease);
    if (localLease.receiptObservations !== 1) {
      error = "native receipt observations unsupported; connected delivery";
      return wasSelected;
    }
  } catch { error = "native receipt capability unavailable"; return wasSelected; }
  // A host that does not expose the plugin root cannot start the bridge.
  // The mod validator accepts only the literal $.plugin.root spelling, so read
  // it under try instead of optional chaining.
  let pluginRoot = "";
  try { pluginRoot = $.plugin.root; } catch { /* host without $.plugin */ }
  if (typeof pluginRoot !== "string" || !pluginRoot) { error = "native bridge unavailable: no plugin root"; return wasSelected; }
  if (bridge) await stopNativeBridge($);
  const state = { agentId, cursorPath, root: `${home}/.xats/native/${session}`, ownerSocket: socket, socketDir: "", ownerPid: null, pid: null,
    ready: false, everReady: wasSelected, closed: false, peers: [], rawPeers: [],
    requests: new Map(), latest: new Map(), receipts: [], resolve: () => {} };
  bridge = state;
  const ready = new Promise(resolve => { state.resolve = resolve; });
  const timer = $.clock.after(4500, () => { if (!state.ready) { state.closed = true; state.resolve(false); } });
  const token = (await $.env.get("CLAUDE_CODE_MESSAGING_TOKEN")) || "";
  const request = {
    argv: ["python3", "-I", "-B", `${pluginRoot}/native/peer.py`,
      "--state-dir", state.root, "--base", base, "--agent-id", agentId, "--socket", socket],
    env: { CLAUDE_CODE_MESSAGING_TOKEN: String(token), PYTHONDONTWRITEBYTECODE: "1" },
  };
  $.clock.after(0, () => { void runBridge($, state, request); });
  const connected = await ready;
  timer?.cancel?.();
  return connected || wasSelected;
}

export function nativeBridgeState() {
  return { ready: Boolean(bridge?.ready), selected: Boolean(bridge?.everReady),
    peers: bridge?.peers.length || 0, error };
}

export function drainNativeReceipts() {
  if (!bridge) return [];
  return bridge.receipts.splice(0);
}

export async function nativeSubmit($, hint, message, text) {
  const state = bridge;
  if (!state?.everReady) return null;
  if (!state.ready || state.closed) throw new Error("native owner unavailable; no alternate submission");
  if (!UUID.test(hint.attempt_id) || !UUID.test(hint.message_id)) throw new Error("invalid native hint");
  const request = { attempt_id: hint.attempt_id, message_id: hint.message_id,
    generation: hint.generation, event_id: hint.event_id,
    source_agent_id: message.from_agent_id, source_name: cleanLine(message.from_name || "peer"),
    delivery: "body", text: "" };
  try { if (String(await $.env.get("XATS_NATIVE_DELIVERY")) === "notice") request.delivery = "notice"; }
  catch { /* full-body native delivery is the default */ }
  if (request.delivery === "body" && typeof message.body !== "string") throw new Error("native message body unavailable");
  // What reaches the session decides read state: a body is the message, a
  // notice only points at get_inbox (daemon: coordination.ts read rule).
  deliveredByAttempt.set(hint.attempt_id, request.delivery);
  const content = request.delivery === "notice" ? text :
    `${message.subject ? `Subject: ${cleanLine(message.subject)}\n\n` : ""}${message.body}`;
  // Treat protocol-looking text in the body as data, not another sender header.
  request.text = content.replace(/<\/?cross-session-message\b/gi, tag => tag.replace("<", "&lt;")) +
    `\n<xats-native-notice attempt="${hint.attempt_id}" generation="${hint.generation}" event="${hint.event_id}"/>`;
  state.requests.set(hint.attempt_id, request);
  const response = `${state.root}/responses/${hint.attempt_id}.json`;
  await $.fs.write(response, "");
  await $.fs.write(`${state.root}/requests/${hint.attempt_id}.json`, JSON.stringify(request) + "\n");
  let written = null;
  for (let i = 0; i < 55; i += 1) {
    let value = state.latest.get(hint.attempt_id);
    if (!value) {
      try { value = JSON.parse(String(await $.fs.read(response))); } catch { /* response not ready */ }
    }
    if (value?.attempt_id === hint.attempt_id && value.generation === hint.generation &&
        value.event_id === hint.event_id && (STAGES.includes(value.stage) ||
          (value.kind === "pre-admission" && value.stage === "busy"))) {
      if (value.stage !== "transport-written") return value.stage;
      written = value.stage;
      if (i >= 10) return written;
    }
    if (!state.ready) throw new Error("native helper ended during submission");
    await $.clock.sleep(100);
  }
  return written || "unknown";
}

function listing(state) {
  if (!state?.ready || !state.peers.length) return "";
  return "xats peers (native IPC, non-Claude):\n" + state.peers.map(peer =>
    `- ${peerLabel(peer)} (${cleanLine(peer.agent_type)})\n  SendMessage to: ${peer.address}\n  Stable alias: xats:${peer.agent_id}`
  ).join("\n");
}

export async function listNativePeers($, e, next) {
  const original = await next(e);
  if (original?.deny || original?.isError || typeof original?.result?.listing !== "string") return original;
  const text = listing(bridge);
  if (!text) return original;
  return { ...original, result: { ...original.result,
    listing: `${original.result.listing}\n\n${text}`,
    sections: [...(original.result.sections || []), { kind: "xats", total: bridge.peers.length,
      rows: bridge.peers.map(peer => ({ name: peerLabel(peer), id: peer.address,
        type: cleanLine(peer.agent_type), status: "online" })) }],
  } };
}

export async function listNativePeerCommand($, e, next) {
  const original = await next(e);
  const text = listing(bridge);
  return text && typeof original?.text === "string"
    ? { ...original, text: `${original.text}\n\n${text}` } : original;
}

export async function observeNativeReceive($, e, next) {
  // The public host callback resolves with text only once its native delivery
  // entered the queue. A refused/held/consumed delivery does not prove that.
  const queued = await next(e);
  const state = bridge;
  if (!state?.everReady) return queued;
  if (String(e.text || "").includes("<xats-native-notice")) {
    await $.fs.write(`${state.root}/receive-observed.json`, JSON.stringify({
      origin: e.origin?.kind, result_type: typeof queued,
      result_keys: queued && typeof queued === "object" ? Object.keys(queued) : [],
      has_queued_text: typeof queued?.text === "string",
    }) + "\n");
  }
  if (!["peer", "peer-send-message"].includes(e.origin?.kind) || typeof queued?.text !== "string") return queued;
  const marker = /<xats-native-notice attempt="([0-9a-f-]{36})" generation="([0-9]+)" event="([0-9]+)"\/>/gi;
  // Only the final correlation tag belongs to this native frame. A quoted tag
  // in a full message body must never settle a different, held message.
  const matches = [...queued.text.matchAll(marker)];
  for (const match of matches.slice(-1)) {
    const request = state.requests.get(match[1]);
    if (!request || request.generation !== Number(match[2]) || request.event_id !== Number(match[3]) || typeof request.text !== "string" ||
        !queued.text.includes(request.text)) continue;
    const prior = state.latest.get(request.attempt_id)?.stage;
    if (["refused", "expired", "failed", "inbox-consumed"].includes(prior)) continue;
    const fact = { kind: "receipt", attempt_id: request.attempt_id, generation: request.generation,
      event_id: request.event_id, stage: "host-queued", admission_source: "session.receive" };
    await $.fs.write(`${state.root}/admissions/${request.attempt_id}.json`, JSON.stringify(fact) + "\n");
    receive(state, fact);
    scheduleNativeReceiptFlush($);
  }
  return queued;
}

export async function routeNativeSend($, e, next) {
  if (typeof e.to !== "string" || !e.to.startsWith("xats:")) return next(e);
  const peers = bridge?.ready ? bridge.peers : [];
  const matches = peers.filter(peer => e.to === `xats:${peer.agent_id}` || e.to === peerLabel(peer));
  if (matches.length !== 1) return { isDelivered: false,
    reason: "xats native peer is unavailable or ambiguous; refresh ListAgents and use its exact address" };
  return next({ ...e, to: matches[0].address });
}

export const __nativeInternals = {
  receive, listing, peerLabel,
  setState(value) { bridge = value; error = ""; },
  reset() { bridge = null; error = ""; },
};

// Stamped into /xats-status so an old loaded mod is distinguishable from disk.
const MOD_BUILD = "2026-11-22-native-body-v1";
const TERMINAL_OUTCOMES = ["held", "refused", "expired", "failed"];
let nativeReceipts = [];
// attempt id -> what the host was given: "body" (native full delivery) or "notice".
const deliveredByAttempt = new Map();
let nativeFlushPromise = null;

let lastSessionID = "";
let lastAgentsSeen = "none";

async function sessionIDOf($) {
  if (lastSessionID) return lastSessionID;
  try {
    lastSessionID = String((await $.session.id()) ?? "");
  } catch (error) {
    lastSessionID = `<error: ${error && error.message ? error.message : error}>`;
  }
  return lastSessionID;
}
/**
 * The session key the SessionStart hook registered this session under. A
 * background job registers as "job-<job id>" (from CLAUDE_JOB_DIR), so the
 * mod finds it, polls it and wakes it with a plugin prompt like any session:
 * no Monitor on a wake file.
 */
async function sessionKeyOf($) {
  let jobDir = "";
  try { jobDir = String((await $.env.get("CLAUDE_JOB_DIR")) || ""); } catch { jobDir = ""; }
  const jobId = jobDir.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "";
  if (jobId) return `job-${jobId}`;
  return sessionIDOf($);
}

const DEFAULT_PORT = 9100;
const POLL_MS = 3000;
const HEARTBEAT_MS = 30000;
const SUBMIT_DEBOUNCE_MS = 500;
const DEVICE_READY_ATTEMPTS = 20;

/** Messages found but not yet handed to Claude. */
let pending = [];
/** Newest messages, kept for the /xats pane until the person clears them. */
let recent = [];
let agentId = null;
let agentName = null;
let team = "default";
let lastEventId = 0;
let acceptedEventId = 0;
let cursorLoaded = false;
let cursorPath = "";
let cursorError = "";
let mailboxCursor = null;
let mailboxCursorError = "";
let submitting = false;
let polling = false;
let deliveryScheduled = false;
let nextSubmitAt = 0;
let submitFailures = 0;
let submitAttempts = 0;
let submitOk = 0;
let lastSubmitError = "";
let resolving = 0;
let lastError = "";
let polls = 0;
let localOwned = false;
let nativeConnectError = "";
let localUnsupported = false;
let localLease = null;
let localBusy = false;
let localWaiting = false;
let localConnected = false;
let localCanFallback = true;
// Bounded re-arm/retry accounting: after a daemon restart the owner keeps
// trying instead of falling back to polling or waiting for a manual /mcp.
let localReconnects = 0;
let busyRetries = 0;
const MAX_BUSY_RETRIES = 6;
let localError = "";
let localAttempt = null;
// Retain every unresolved host outcome, not just the most recent receipt.
let localOutcomes = {};
let localAck = null;
let localEpoch = 0;

// Both `$.env.get` and `$.fs.read` are asynchronous in the mods API. Forgetting
// the await is silent and brutal: a Promise stringifies to "[object Promise]",
// which is truthy, so the URL becomes "http://[object Promise]" (or the port
// file is never read) and every request fails at the URL parser.
async function baseUrl($) {
  const explicit = (await $.env.get("XATS_BASE")) || (await $.env.get("XATS_BASE_URL"));
  if (explicit) return String(explicit).replace(/\/+$/, "");
  const port = Number.parseInt(String((await $.env.get("XATS_PORT")) || ""), 10);
  if (Number.isInteger(port) && port > 0 && port < 65536) return `http://127.0.0.1:${port}`;
  const home = (await $.env.get("HOME")) || (await $.env.get("USERPROFILE")) || "";
  if (home) {
    for (const sep of ["/", "\\"]) {
      try {
        const raw = await $.fs.read(`${home}${sep}.xats${sep}port`);
        const n = Number.parseInt(String(raw ?? "").trim(), 10);
        if (Number.isInteger(n) && n > 0 && n < 65536) return `http://127.0.0.1:${n}`;
      } catch {
        /* try the next separator */
      }
    }
  }
  return `http://127.0.0.1:${DEFAULT_PORT}`;
}

// `$.http.fetch` does not resolve to a WHATWG Response. It resolves to
// { status, ok, headers, text } where `text` is already the body string.
// Treating it as a Response yields an empty object and silently zero results.
async function readJson($, url, init) {
  const res = await $.http.fetch(url, init);
  if (!res) return {};
  if (typeof res.text === "string") {
    if (res.ok === false) throw new Error(`http ${res.status} for ${url}`);
    return res.text ? JSON.parse(res.text) : {};
  }
  if (typeof res.json === "function") return await res.json();
  if (typeof res.text === "function") {
    const text = await res.text();
    return text ? JSON.parse(text) : {};
  }
  return {};
}

// Peer settings (~/.xats/peer/config.json) are shared by the runtime, the CLI and
// this command, so a change made here is the same change made anywhere.
async function peerConfigPath($) {
  const home = (await $.env.get("HOME")) || (await $.env.get("USERPROFILE")) || "";
  const sep = home.includes("\\") ? "\\" : "/";
  return `${home}${sep}.xats${sep}peer${sep}config.json`;
}

async function readPeerConfig($) {
  const file = await peerConfigPath($);
  try {
    const raw = await $.fs.read(file);
    return { file, config: JSON.parse(String(raw ?? "{}")) };
  } catch {
    return { file, config: { autoApprove: "manual", overlay: "auto" } };
  }
}

async function writePeerConfig($, config) {
  const file = await peerConfigPath($);
  await $.fs.write(file, `${JSON.stringify(config, null, 2)}\n`);
  return file;
}

function clip(text, max) {
  const oneLine = String(text ?? "").replace(/\s+/g, " ").trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1).trimEnd()}…`;
}

// Hand a message to the person in their own words. A mod cannot write into
// the composer, and submitting as the user would fake authorship, so this
// prints the body and drops a copy in a file they can paste from. It never
// sends anything.
async function copyCommand($, e) {
  const args = String(e?.args ?? "").trim().split(/\s+/).filter(Boolean);
  const want = args[0] ?? "";
  const pool = pending.length > 0 ? pending : recent;
  if (pool.length === 0) {
    return { text: "xats copy: nothing to copy. The inbox is empty." };
  }
  let pick;
  if (/^last$/i.test(want)) {
    pick = pool[pool.length - 1];
  } else if (/^\d+$/.test(want)) {
    const index = Math.min(pool.length, Math.max(1, Number(want))) - 1;
    pick = pool[index];
  } else {
    pick = pool[0];
  }

  const body = String(pick.body ?? "");
  const eventId = Number(pick.event_id);
  const header = `from ${pick.from_name || "unknown"}${pick.subject ? ` \u00b7 ${pick.subject}` : ""}${Number.isSafeInteger(eventId) ? ` \u00b7 #${eventId}` : ""}`;

  let saved = "not saved";
  try {
    const home = (await $.env.get("HOME")) || (await $.env.get("USERPROFILE")) || "";
    const dir = `${home}/.xats/clip`;
    const file = `${dir}/xats-${Number.isSafeInteger(eventId) ? eventId : Date.now()}.txt`;
    await $.fs.write(file, body.endsWith("\n") ? body : `${body}\n`);
    saved = file;
  } catch (error) {
    saved = `not saved (${error && error.message ? error.message : error})`;
  }

  return {
    text: [
      `xats copy  ${header}`,
      "",
      body,
      "",
      `saved: ${saved}`,
      "Sending is yours: paste it into the composer if you want it in your own words.",
    ].join("\n"),
  };
}

function summaryLine(message) {
  const subject = message.subject ? `: ${message.subject}` : "";
  const eventId = Number(message.event_id);
  const event = Number.isSafeInteger(eventId) && eventId >= 0 ? ` #${eventId}` : "";
  // Owner authority is the daemon's verdict, never the sender's words.
  const owner = message.relayed_for === "owner"
    ? (message.owner_status === "verified" ? " [OWNER, verified signature]" : " [owner claim, UNVERIFIED]")
    : "";
  const reply = message.reply_to ? ` (answer with reply, goes to ${cleanLine(message.reply_to)})` : "";
  return `-${event} from ${message.from_name || "unknown"}${owner}${subject}${message.need_reply ? " (needs reply)" : ""}${reply}`;
}

function payloadText(messages) {
  return [
    "<xats-inbox>",
    `${messages.length} cross-agent notice(s):`,
    ...messages.map(summaryLine),
    "",
    "Call mcp__cross-agent-teams__get_inbox to read the full bodies and act on them.",
    "</xats-inbox>",
  ].join("\n");
}

/** Find the agent the SessionStart hook registered for this session. */
async function resolveIdentity($, base) {
  if (agentId) return true;
  const sessionID = await sessionKeyOf($);
  if (!sessionID || sessionID.startsWith("<error")) return false;
  const url = `${base}/api/agents?team=${encodeURIComponent(team)}`;
  const data = await readJson($, url);
  const agents = Array.isArray(data) ? data : data.agents ?? [];
  lastAgentsSeen = `${url} -> ${Array.isArray(agents) ? agents.length : "not-array"}: ${agents
    .slice(0, 3)
    .map((a) => `${a && a.name}/${a && a.session_key}`)
    .join(", ")}`;
  const mine = agents.find((a) => a && a.session_key === sessionID);
  if (!mine) return false;
  agentId = mine.agent_id;
  agentName = mine.name;
  resolving = 0;
  return true;
}

async function acceptedCursorPath($) {
  const sessionID = await sessionKeyOf($);
  // A session id is a UUID on supported hosts. Never allow a host-supplied
  // path separator (or a long arbitrary string) into the filename.
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionID)) return "";
  const home = (await $.env.get("HOME")) || (await $.env.get("USERPROFILE")) || "";
  if (!home) return "";
  const sep = home.includes("\\") ? "\\" : "/";
  return `${home}${sep}.xats${sep}sessions${sep}${sessionID}.cursor.json`;
}

async function loadAcceptedCursor($) {
  if (cursorLoaded) return;
  cursorLoaded = true;
  cursorPath = await acceptedCursorPath($);
  if (!cursorPath) return;
  try {
    const saved = JSON.parse(String((await $.fs.read(cursorPath)) ?? ""));
    if (saved?.version === 1 && saved.agent_id === agentId &&
        Number.isSafeInteger(saved.event_id) && saved.event_id >= 0) {
      acceptedEventId = saved.event_id;
      lastEventId = Math.max(lastEventId, acceptedEventId);
      if (saved.local_delivery && typeof saved.local_delivery.attempt_id === "string" &&
          ["host-queued", "transport-written", "inbox-consumed", "held", "refused", "expired", "failed", "unknown"].includes(saved.local_delivery.stage)) {
        localAttempt = saved.local_delivery;
      }
      for (const attempt of Object.values(saved.local_outcomes ?? {})) {
        if (Number.isSafeInteger(attempt?.event_id) && attempt.event_id > 0 &&
            [...TERMINAL_OUTCOMES, "unknown"].includes(attempt.stage)) {
          localOutcomes[attempt.event_id] = attempt;
        }
      }
      // Migrate the original single-attempt journal without changing version 1.
      if (Number.isSafeInteger(localAttempt?.event_id) && localAttempt.event_id > 0 &&
          localAttempt.retryable !== true &&
          [...TERMINAL_OUTCOMES, "unknown"].includes(localAttempt.stage)) {
        localOutcomes[localAttempt.event_id] = localAttempt;
      }
      if (localAttempt || Object.keys(localOutcomes).length) localCanFallback = false;
    } else if (saved?.agent_id && saved.agent_id !== agentId) {
      cursorError = "previous agent id ignored";
    }
  } catch {
    // Missing/torn cursor means replay, never skip. Do not seed from the
    // daemon's current max: mail could have arrived during this reload.
  }
}

async function writeCursor($) {
  await $.fs.write(cursorPath, `${JSON.stringify({ version: 1, agent_id: agentId,
    event_id: acceptedEventId, ...(localAttempt ? { local_delivery: localAttempt } : {}),
    ...(Object.keys(localOutcomes).length ? { local_outcomes: localOutcomes } : {}) })}\n`);
}

async function persistAcceptedCursor($, batch) {
  const eventId = batch.reduce((max, message) => {
    const id = Number(message.event_id);
    return Number.isSafeInteger(id) && id >= 0 ? Math.max(max, id) : max;
  }, acceptedEventId);
  if (eventId <= acceptedEventId) return;
  acceptedEventId = eventId;
  if (!cursorPath) return;
  try {
    await writeCursor($);
    cursorError = "";
  } catch (error) {
    // The prompt was accepted; never requeue it just because persistence
    // failed. A later reload may replay it, which is safer than losing it.
    cursorError = String(error && error.message ? error.message : error);
  }
}

async function readMailboxCursor($, base) {
  const url = `${base}/api/cursor?agent_id=${encodeURIComponent(agentId)}`;
  try {
    const data = await readJson($, url);
    const cursor = data.last_processed_event_id;
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error("invalid mailbox cursor response");
    mailboxCursor = cursor;
    mailboxCursorError = "";
    // Only actual inbox consumption proves these uncertain outcomes safe to
    // forget. A later accepted notice alone does not resolve an older refusal.
    let pruned = false;
    for (const id of Object.keys(localOutcomes)) {
      // A refusal or hold is the host's decision, not an uncertainty: advancing
      // the cursor must not erase it, or a later generation would rewrite it.
      const stage = localOutcomes[id]?.stage;
      if (TERMINAL_OUTCOMES.includes(stage)) continue;
      if (Number(id) <= cursor) { delete localOutcomes[id]; pruned = true; }
    }
    // Only uncertainty may be resolved by a real read. A refusal or an explicit
    // hold is a host decision and must never be rewritten as consumption.
    if (localAttempt && localAttempt.stage === "unknown" && localAttempt.event_id <= cursor) {
      localAttempt = { ...localAttempt, stage: "inbox-consumed" };
      pruned = true;
    }
    if (pruned && cursorPath) await writeCursor($);
    return cursor;
  } catch (error) {
    // Cursor lookup is advisory. If it fails, keep the established behavior:
    // still notify rather than silently suppressing mail.
    mailboxCursorError = String(error && error.message ? error.message : error);
    return null;
  }
}

function dropConsumedPending(cursor) {
  const before = pending.length;
  pending = pending.filter((message) => {
    const eventId = Number(message.event_id);
    return !Number.isSafeInteger(eventId) || eventId > cursor;
  });
  return before - pending.length;
}

async function invalidate($) {
  // Claude's mods API may return void, not a Promise. Calling `.catch` on
  // `undefined` aborted the original poll before it scheduled delivery.
  try { await $.ui.invalidate("ui.render"); } catch { /* cosmetic redraw */ }
}

async function deliver($) {
  if (localOwned || submitting || pending.length === 0) return;
  submitting = true;
  let batch = [];
  try {
    // Check immediately before submission as well as during each poll, because
    // the person may read the MCP inbox while the notice is in its debounce.
    try {
      const base = await baseUrl($);
      const cursor = await readMailboxCursor($, base);
      if (cursor !== null) dropConsumedPending(cursor);
    } catch (error) {
      mailboxCursorError = String(error && error.message ? error.message : error);
    }
    if (pending.length === 0) return;

    batch = pending.splice(0, pending.length);
    submitAttempts += 1;
    // Plain submit: Claude Code attributes this to the plugin. `asUser` is not
    // an option here — peer mail must never look like the person typed it.
    const result = await $.prompt.submit({ text: payloadText(batch) });
    const stage = classifySubmitResult(result);
    if (TERMINAL_OUTCOMES.includes(stage)) {
      // An explicit host refusal or hold is a decision: the polling path must
      // never resubmit it.
      lastSubmitError = typeof result?.drop === "string"
        ? `prompt ${stage}: ${result.drop}`
        : `local delivery ${stage}; no automatic resubmit`;
      batch = [];
      submitFailures = 0;
      nextSubmitAt = 0;
    } else if (stage === "host-queued" || stage === "transport-written") {
      submitOk += 1;
      await persistAcceptedCursor($, batch);
      submitFailures = 0;
      nextSubmitAt = 0;
      lastSubmitError = "";
    } else {
      // Unconfirmed (busy, held, or unclassifiable): retry at the turn boundary.
      throw new Error(result?.error || result?.reason || "prompt submit not confirmed");
    }
  } catch (error) {
    lastSubmitError = String(error && error.message ? error.message : error);
    // A busy turn may refuse a prompt. Keep the batch and retry on later polls,
    // even if no new mail arrives. Cap backoff so a long turn cannot strand it.
    if (batch.length > 0) {
      pending = batch.concat(pending);
      submitFailures += 1;
      nextSubmitAt = Date.now() + Math.min(30_000, 3_000 * 2 ** Math.min(submitFailures - 1, 4));
    }
  } finally {
    submitting = false;
    await invalidate($);
  }
}

function scheduleDelivery($) {
  if (localOwned || pending.length === 0 || submitting || deliveryScheduled) return;
  const delay = Math.max(SUBMIT_DEBOUNCE_MS, nextSubmitAt - Date.now());
  deliveryScheduled = true;
  $.clock.after(delay, () => {
    deliveryScheduled = false;
    void deliver($);
  });
}

async function poll($) {
  if (localOwned || polling) return;
  polling = true;
  polls += 1;
  try {
    const base = await baseUrl($);
    if (!(await resolveIdentity($, base))) {
      resolving += 1;
      return;
    }
    await loadAcceptedCursor($);
    if (await connectLocal($)) return;
    const data = await readJson(
      $,
      `${base}/api/inbox?team=${encodeURIComponent(team)}&name=${encodeURIComponent(agentName)}&since_event_id=${lastEventId}`,
    );
    const messages = Array.isArray(data.messages) ? data.messages : [];
    const hadPending = pending.length > 0;
    if (messages.length > 0) {
      for (const message of messages) {
        lastEventId = Math.max(lastEventId, Number(message.event_id) || 0);
        // Even an explicit transport opt-out must not replay a message that a
        // previous local owner held, refused, or may already have submitted.
        if (localOutcomes[Number(message.event_id)]) continue;
        pending.push(message);
        recent.push(message);
      }
      // Keep the pane bounded; the inbox tool is the source of truth.
      if (recent.length > 50) recent = recent.slice(-50);
    }
    // The MCP cursor advances only when get_inbox is called without an explicit
    // since_event_id. Suppress those already-read events from plugin notices.
    const cursor = await readMailboxCursor($, base);
    const dropped = cursor === null ? 0 : dropConsumedPending(cursor);
    if (messages.length > 0 || (hadPending && dropped > 0)) await invalidate($);
  } catch (error) {
    lastError = String(error && error.message ? error.message : error);
  } finally {
    polling = false;
    // This is intentionally outside the "new messages" branch. A failed
    // submit must get another chance even when the server returns no new mail.
    if (agentId) scheduleDelivery($);
  }
}

// Local delivery credentials never appear in URLs or diagnostics. Once a wait
// may have claimed work, failures cannot re-enable the legacy submitter.
/**
 * Bound a host request with the mods clock. `$.http.fetch` has no timeout and a
 * daemon that dies mid-request can leave the promise unsettled forever; without
 * this the delivery tick latches `localBusy`, never reschedules, and the plugin
 * silently stops delivering after a restart. The clock is also what the tests
 * drive, so this is deterministic rather than sleep-based.
 */
function withClockDeadline($, promise, ms, label) {
  return new Promise((resolve, reject) => {
    let settled = false;
    $.clock.after(ms, () => {
      if (settled) return;
      settled = true;
      const error = new Error(`${label} timed out`);
      error.code = "ETIMEDOUT";
      reject(error);
    });
    promise.then((value) => { if (!settled) { settled = true; resolve(value); } },
      (error) => { if (!settled) { settled = true; reject(error); } });
  });
}

async function localRequest($, route, body, lease = localLease) {
  const base = await baseUrl($);
  // wait intentionally long-polls for up to 20s; everything else is quick.
  const budget = String(route).startsWith("wait") ? 25000 : 8000;
  const res = await withClockDeadline($, $.http.fetch(`${base}/api/local-delivery/${route}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "X-Xats-Delivery-Token": lease.token,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), budget, "local delivery request");
  if (!res || res.ok === false || res.status >= 400) {
    const error = new Error("local delivery request failed");
    error.status = res?.status;
    throw error;
  }
  if (typeof res.text === "string") return JSON.parse(res.text || "{}");
  if (typeof res.json === "function") return await res.json();
  if (typeof res.text === "function") return JSON.parse(await res.text());
  throw new Error("invalid local delivery response");
}

/**
 * Host submit outcomes, classified by evidence rather than convenience.
 *
 * A non-ok result is NOT automatically a refusal: the common cause is a turn
 * already running, which is a hold-and-retry, not a policy decision. Only an
 * explicit refusal signal is terminal.
 */
function classifySubmitResult(result) {
  if (result === undefined) return "transport-written";
  // The real host resolves prompt.submit to PromptSubmitResult: { text,
  // context?, origin? } when the prompt entered, { drop: reason } when a hook
  // refused it. There is no `ok` field, so the shapes are read directly rather
  // than guessed; anything else keeps the evidence-based checks below.
  if (result && typeof result === "object") {
    if (typeof result.drop === "string") {
      // A drop means the prompt did not enter. Busy is still retryable; any
      // other reason is the host's explicit refusal and therefore terminal.
      if (/busy|in.?progress|mid.?turn|turn|queued|running|not.?idle|interrupt/i.test(result.drop)) return "busy";
      return "refused";
    }
    if (typeof result.text === "string") return "host-queued";
  }
  if (result?.ok === true) return "host-queued";
  const stage = String(result?.stage ?? result?.status ?? "").toLowerCase();
  if (stage === "held") return "held";
  if (stage === "refused" || result?.refused === true) return "refused";
  const reason = String(result?.error ?? result?.reason ?? result?.code ?? "");
  // Busy signals are retryable, and distinct from a host-held message: the
  // host is mid-turn, so wait for the boundary instead of settling the attempt.
  if (/busy|in.?progress|mid.?turn|turn|queued|running|not.?idle|interrupt/i.test(reason)) return "busy";
  // Unclassifiable: record uncertainty instead of inventing a refusal.
  return "unknown";
}

function validGeneration(value) {
  return (Number.isSafeInteger(value) && value > 0) ||
    (typeof value === "string" && value.length > 0 && value.length <= 256);
}

function startLocalOwner($) {
  localOwned = true;
  const epoch = localEpoch;
  $.clock.after(0, () => { if (epoch === localEpoch) void localTick($); });
  $.clock.every(HEARTBEAT_MS, () => { if (epoch === localEpoch) void renewLocal($); });
}

async function connectLocal($) {
  if (localUnsupported || submitting || pending.length ||
      String(await $.env.get("XATS_LOCAL_DELIVERY")) === "0") return false;
  const file = await acceptedCursorPath($);
  if (!file) return false;
  try {
    const lease = JSON.parse(String(await $.fs.read(file.replace(/\.cursor\.json$/, ".delivery.json"))));
    const expiry = typeof lease.expiresAt === "number" ? lease.expiresAt : Date.parse(lease.expiresAt);
    if (!validLocalLease(lease) || !Number.isFinite(expiry)) {
      if (!localCanFallback || Object.keys(localOutcomes).length) {
        startLocalOwner($);
        localError = "lease unavailable after prior local delivery; restart the session hook, no polling fallback";
        return true;
      }
      localError = "invalid or expired lease; polling before connection";
      return false;
    }
    // A persisted expiry is only a snapshot. Another mod instance may have
    // renewed this generation. Never extend it locally without server proof.
    if (expiry <= Date.now()) await validateLocalLease($, lease);
    localLease = lease;
    // The native peer bridge is an optional second transport. Its failure must
    // never cost connected local delivery: before, a throw here (for example a
    // host without plugin.root while CLAUDE_CODE_MESSAGING_SOCKET was set) fell
    // into the catch below and was misread as "lease unavailable".
    try {
      await connectNativeBridge($, { cursorPath: file, agentId, base: await baseUrl($) });
    } catch (error) {
      nativeConnectError = String(error && error.message ? error.message : error);
    }
    startLocalOwner($);
    localError = "";
    return true;
  } catch {
    if (!localCanFallback || Object.keys(localOutcomes).length) {
      startLocalOwner($);
      localError = "lease unavailable after prior local delivery; restart the session hook, no polling fallback";
      return true;
    }
    localError = "lease unavailable; polling before connection";
    return false;
  }
}

function validLocalLease(lease) {
  return lease?.version === 1 && lease.agent_id === agentId &&
    typeof lease.token === "string" && /^[A-Za-z0-9_-]{43}$/.test(lease.token) &&
    validGeneration(lease.generation);
}

async function validateLocalLease($, lease) {
  const data = await localRequest($, "renew", {}, lease);
  const expiry = typeof data.expiresAt === "number" ? data.expiresAt : Date.parse(data.expiresAt);
  if (data.generation !== lease.generation || !Number.isFinite(expiry) || expiry <= Date.now()) {
    const error = new Error("stale generation or expiry");
    error.status = 409;
    throw error;
  }
  lease.expiresAt = data.expiresAt;
  lease.receiptObservations = data.receipt_observations === 1 ? 1 : 0;
}

async function refreshLocalLease($) {
  const file = await acceptedCursorPath($);
  const lease = JSON.parse(String(await $.fs.read(file.replace(/\.cursor\.json$/, ".delivery.json"))));
  if (!validLocalLease(lease)) throw new Error("invalid replacement lease");
  await validateLocalLease($, lease);
  if (lease.generation !== localLease?.generation || lease.token !== localLease?.token) {
    // Old attempt IDs belong to the old capability. Reclaim and reconcile
    // from the durable per-event journal instead of reusing a stale ACK.
    localAck = null;
  }
  localLease = lease;
}

function leaseMayHaveChanged(error) {
  return [401, 403, 409, 410].includes(error?.status);
}

async function renewLocal($) {
  if (!localOwned) return;
  try {
    if (localLease) await validateLocalLease($, localLease);
    else await refreshLocalLease($);
    await connectNativeBridge($, { cursorPath, agentId, base: await baseUrl($), rearm: true });
    localError = "";
  } catch (error) {
    await tickLog($, `error ${error?.code || error?.name || "err"} status=${error?.status ?? "-"}`)
    if (leaseMayHaveChanged(error) || error?.status === 404) {
      try { await refreshLocalLease($); localError = ""; return; } catch { /* retain ownership */ }
    }
    localError = "lease renewal failed; no polling fallback";
  }
}

async function saveLocalAttempt($, hint, stage, accepted = false, { blocking = true, retryable = false } = {}) {
  localAttempt = { attempt_id: hint.attempt_id, generation: hint.generation, event_id: hint.event_id, stage,
    ...(retryable ? { retryable: true } : {}) };
  if (blocking && [...TERMINAL_OUTCOMES, "unknown"].includes(stage)) localOutcomes[hint.event_id] = localAttempt;
  else delete localOutcomes[hint.event_id];
  if (accepted) {
    acceptedEventId = Math.max(acceptedEventId, hint.event_id);
    lastEventId = Math.max(lastEventId, acceptedEventId);
  }
  if (!cursorPath) throw new Error("cursor persistence unavailable");
  try {
    await writeCursor($);
    cursorError = "";
  } catch {
    cursorError = "local delivery cursor persistence failed; restart may replay a notice";
    throw new Error("cursor persistence failed");
  }
}

async function processLocalHint($, hint) {
  // A lost ack repeats the same attempt, not the host submission. Persisted
  // unknown is intentional: a crash after a write must not cause blind retry.
  if (localAttempt?.attempt_id === hint.attempt_id && localAttempt.generation === hint.generation &&
      localAttempt.retryable !== true) {
    return localAttempt.stage;
  }
  const base = await baseUrl($);
  const cursor = await readMailboxCursor($, base);
  const priorStage = localOutcomes[hint.event_id]?.stage;
  // A host refusal or hold is a decision, not an uncertainty: neither a real read
  // nor a replacement generation may rewrite it as consumption.
  if (TERMINAL_OUTCOMES.includes(priorStage)) {
    await saveLocalAttempt($, hint, priorStage);
    return priorStage;
  }
  // An uncertain attempt IS resolved by a real read that advanced the cursor.
  if (cursor !== null && cursor >= hint.event_id) {
    await saveLocalAttempt($, hint, "inbox-consumed");
    return "inbox-consumed";
  }
  if (priorStage) {
    await saveLocalAttempt($, hint, priorStage);
    return priorStage;
  }
  if (hint.event_id <= acceptedEventId) {
    await saveLocalAttempt($, hint, "transport-written");
    return "transport-written";
  }
  const data = await readJson($,
    `${base}/api/inbox?team=${encodeURIComponent(team)}&name=${encodeURIComponent(agentName)}&since_event_id=${hint.event_id - 1}`);
  // A hint claims exactly one event. Do not submit later mailbox entries out
  // of order while the daemon still owns their delivery attempts.
  const batch = (Array.isArray(data.messages) ? data.messages : [])
    .filter((m) => Number(m.event_id) === hint.event_id && (m.id === hint.message_id || m.message_id === hint.message_id));
  if (!batch.length) throw new Error("hint missing from mailbox");
  recent.push(...batch);
  recent = recent.slice(-50);
  pending = batch;
  await invalidate($);
  // Check again immediately before admission: an actual MCP read alone proves
  // inbox-consumed. Explicit-since mailbox reads above never advance that cursor.
  const latest = await readMailboxCursor($, base);
  if (latest !== null && latest >= hint.event_id) {
    pending = [];
    await saveLocalAttempt($, hint, "inbox-consumed");
    return "inbox-consumed";
  }
  await saveLocalAttempt($, hint, "unknown"); // durable before touching the host
  submitAttempts += 1;
  let stage;
  try {
    const nativeStage = await nativeSubmit($, hint, batch[0], payloadText(batch));
    if (nativeStage === null) deliveredByAttempt.set(hint.attempt_id, "notice");
    stage = nativeStage === null
      ? classifySubmitResult(await $.prompt.submit({ text: payloadText(batch) })) : nativeStage;
  } catch (error) {
    // A thrown submit is uncertainty, never a refusal.
    stage = "unknown";
    lastSubmitError = String(error?.message || error || "prompt submit failed");
    // Diagnostics: the host error text is the only way to tell a busy host from a
    // broken submit context. Never contains message bodies.
    try { await $.fs.write(`${cursorPath}.submit.log`, `${new Date().toISOString()} ${lastSubmitError}\n`); } catch { /* best effort */ }
  }
  if (stage === "busy") {
    // Busy host: keep the claim, do not acknowledge, and retry at the next turn
    // boundary. Journaled as a held stage for visibility but explicitly
    // non-blocking so the retry is not skipped as an already-settled outcome.
    await saveLocalAttempt($, hint, "held", false, { blocking: false, retryable: true });
    pending = [];
    lastSubmitError = "host busy; retrying at the next turn boundary";
    const busy = new Error("host_busy");
    busy.retryable = true;
    busy.hint = hint;
    throw busy;
  }
  pending = [];
  if (stage === "host-queued" || stage === "transport-written") submitOk += 1;
  lastSubmitError = [...TERMINAL_OUTCOMES, "unknown"].includes(stage) ? `local delivery ${stage}; no automatic resubmit` : "";
  try {
    await saveLocalAttempt($, hint, stage, stage === "host-queued" || stage === "transport-written");
  } catch {
    // Preserve the real observed stage for ack retries in this process. The
    // pre-submit journal remains unknown on disk if this final write failed.
  }
  await invalidate($);
  return stage;
}

/** Diagnostics only, enabled by XATS_DEBUG_TICK=1: one append-only line per tick. */
let tickDebugOn = null;
async function tickLog($, line) {
  try {
    if (tickDebugOn === null) tickDebugOn = String(await $.env.get("XATS_DEBUG_TICK")) === "1";
    if (!tickDebugOn) return;
    const home = (await $.env.get("HOME")) || (await $.env.get("USERPROFILE")) || "";
    const file = `${home}/.xats/tick.log`;
    let prior = "";
    try { prior = String((await $.fs.read(file)) ?? ""); } catch { prior = ""; }
    const kept = prior.split("\n").slice(-200).join("\n");
    await $.fs.write(file, `${kept}${kept ? "\n" : ""}${new Date().toISOString()} ${line}\n`);
  } catch { /* diagnostics must never break delivery */ }
}

function scheduleNativeReceiptFlush($) {
  if (!localOwned || (localBusy && !localWaiting)) return;
  $.clock.after(0, () => {
    if (localOwned && (!localBusy || localWaiting)) {
      void flushNativeReceipts($).catch(() => { localError = "native receipt pending acknowledgement; no fallback"; });
    }
  });
}

async function flushNativeReceipts($) {
  if (nativeFlushPromise) return nativeFlushPromise;
  const work = performNativeReceiptFlush($);
  nativeFlushPromise = work;
  try { await work; } finally { if (nativeFlushPromise === work) nativeFlushPromise = null; }
}

async function performNativeReceiptFlush($) {
  const epoch = localEpoch;
  for (const fact of drainNativeReceipts()) {
    const index = nativeReceipts.findIndex(old => old.attempt_id === fact.attempt_id && old.generation === fact.generation);
    if (index < 0) nativeReceipts.push(fact);
    else if (!["refused", "expired", "failed", "inbox-consumed"].includes(nativeReceipts[index].stage)) {
      // A newer queue-admission receipt can resolve an earlier unknown/held
      // observation whose ACK was rejected. Do not let that older ACK starve it.
      if (nativeReceipts[index].stage !== "host-queued" || fact.stage === "inbox-consumed") nativeReceipts[index] = fact;
    }
  }
  while (nativeReceipts.length) {
    const fact = nativeReceipts[0];
    if (epoch !== localEpoch) return;
    const observation = NATIVE_OBSERVATIONS.includes(fact.stage);
    if (observation) {
      const prior = localOutcomes[fact.event_id]?.stage;
      if (["refused", "expired", "failed"].includes(prior) && prior !== fact.stage) {
        nativeReceipts.shift();
        continue;
      }
      // Save terminal policy by event BEFORE considering a replacement lease.
      // A delayed old-generation refusal must survive a covering MCP read.
      if (fact.stage === "host-queued") {
        delete localOutcomes[fact.event_id];
        acceptedEventId = Math.max(acceptedEventId, fact.event_id);
        lastEventId = Math.max(lastEventId, acceptedEventId);
      } else localOutcomes[fact.event_id] = { attempt_id: fact.attempt_id,
        generation: fact.generation, event_id: fact.event_id, stage: fact.stage };
      await writeCursor($);
      if (epoch !== localEpoch) return;
    }
    if (!localLease) throw new Error("native receipt awaiting a live observer lease");
    if (!observation && fact.generation !== localLease.generation) {
      nativeReceipts.shift();
      continue;
    }
    const lease = { ...localLease };
    const current = fact.attempt_id === localAttempt?.attempt_id && fact.event_id === localAttempt?.event_id;
    if (!observation && current && (["refused", "expired", "failed"].includes(localAttempt.stage) ||
        (localAttempt.stage === "host-queued" && !["host-queued", "inbox-consumed"].includes(fact.stage)))) {
      nativeReceipts.shift();
      continue;
    }
    // A late receipt still belongs to its original attempt. It must not replace
    // a newer cursor journal, or be stamped with replacement credentials.
    if (!observation && current && localAttempt.stage !== "inbox-consumed") {
      await saveLocalAttempt($, fact, fact.stage, fact.stage === "transport-written");
    }
    try {
      await localRequest($, "ack", { attempt_id: fact.attempt_id, stage: fact.stage,
        ...(observation ? { observed_generation: fact.generation } : {}),
        ...(deliveredByAttempt.has(fact.attempt_id) ? { delivered: deliveredByAttempt.get(fact.attempt_id) } : {}) }, lease);
    } catch (error) {
      if (!observation && [404, 409, 410].includes(error?.status)) { nativeReceipts.shift(); continue; }
      throw error;
    }
    if (epoch !== localEpoch) return;
    const sameEvent = fact.event_id === localAttempt?.event_id;
    if (observation && sameEvent) await saveLocalAttempt($, fact, fact.stage, fact.stage === "host-queued");
    if (sameEvent && fact.stage === "host-queued") {
      const base = await baseUrl($);
      if (epoch !== localEpoch) return;
      const cursor = await readMailboxCursor($, base);
      if (epoch !== localEpoch) return;
      if (cursor !== null && cursor >= fact.event_id) {
        await saveLocalAttempt($, fact, "inbox-consumed");
        // The daemon already reconciles its own durable cursor atomically with
        // an observed host receipt. Do not ACK an old ID using a newer epoch.
        if (!observation) await localRequest($, "ack", { attempt_id: fact.attempt_id, stage: "inbox-consumed" }, lease);
      }
    }
    nativeReceipts.shift();
  }
}

async function localTick($) {
  await tickLog($, `tick busy=${localBusy} owned=${localOwned} lease=${localLease ? "yes" : "no"}`)
  if (!localOwned || localBusy) return;
  localBusy = true;
  const epoch = localEpoch;
  let delay = 250;
  try {
    if (!localLease) await refreshLocalLease($);
    await flushNativeReceipts($);
    // Throttled, idempotent rebind attempt: after a restart this re-attaches the
    // identity before the model needs get_inbox, so recovery needs no turn and
    // no manual /mcp. Steady state answers 409 binding_not_lost immediately.
    if (!localAck) {
      let data;
      try {
        localWaiting = true;
        try { data = await localRequest($, "wait?timeout_ms=20000"); }
        finally { localWaiting = false; }
        await flushNativeReceipts($);
      } catch (error) {
        // Only explicit unsupported capability BEFORE a successful wait can
        // choose polling. Auth errors and uncertain waits retain ownership.
        if (localCanFallback && (error.status === 404 || error.status === 501)) {
          localUnsupported = true;
          localOwned = false;
          localError = "local delivery unsupported; polling";
          return;
        }
        localCanFallback = false;
        throw error;
      }
      localCanFallback = false;
      localConnected = true;
      if (data.generation !== localLease.generation || !Array.isArray(data.hints) || data.hints.length > 1) {
        const error = new Error("invalid generation or hints");
        error.status = 409;
        throw error;
      }
      const hint = data.hints[0];
      if (!hint) return;
      if (hint.generation !== localLease.generation || typeof hint.attempt_id !== "string" || !hint.attempt_id ||
          typeof hint.message_id !== "string" || !Number.isSafeInteger(hint.event_id) || hint.event_id < 1) {
        const error = new Error("invalid delivery hint");
        error.status = 409;
        throw error;
      }
      const token = localLease.token;
      let stage;
      try { stage = await processLocalHint($, hint); }
      catch (error) {
        // A retryable hold must reach the tick handler so the claim stays open.
        if (error?.retryable) throw error;
        // A transient preview/page miss is not a host denial. Leave the claim
        // unacknowledged so the same hint can be fetched again.
        if (localAttempt?.attempt_id !== hint.attempt_id || localAttempt.generation !== hint.generation) throw error;
        stage = localAttempt.stage;
        localError = "local delivery preparation failed; no polling fallback";
      }
      localAck = { attempt_id: hint.attempt_id, stage, generation: hint.generation, token };
    }
    if (localAck.generation !== localLease.generation || localAck.token !== localLease.token) {
      localAck = null;
      return;
    }
    try {
      await localRequest($, "ack", { attempt_id: localAck.attempt_id, stage: localAck.stage,
        ...(deliveredByAttempt.has(localAck.attempt_id) ? { delivered: deliveredByAttempt.get(localAck.attempt_id) } : {}) });
    } catch (error) {
      // The daemon does not know this attempt any more (a restart released it).
      // Keeping the ACK would retry it forever and starve the next wait.
      if ([404, 409, 410].includes(error?.status)) { localAck = null; throw error; }
      throw error;
    }
    localAck = null;
    localError = "";
    delay = 0;
  } catch (error) {
    if (leaseMayHaveChanged(error) || !localLease) {
      // Re-arm: the daemon may have restarted. Re-read the lease file, then
      // keep retrying with backoff instead of surrendering ownership to polling.
      try { await refreshLocalLease($); localReconnects += 1; } catch { /* keep owner */ }
    }
    if (error?.retryable) {
      busyRetries += 1;
      if (busyRetries > MAX_BUSY_RETRIES) {
        // Stop spinning. Record a terminal hold for this exact event so the
        // polling path cannot smuggle it in later, and park the owner briefly.
        try { await saveLocalAttempt($, error.hint, "held", false); } catch { /* keep state */ }
        busyRetries = 0;
        localError = "host stayed busy; delivery held, no polling fallback";
        delay = 30000;
      } else {
        localError = `host busy; retry ${busyRetries}/${MAX_BUSY_RETRIES}`;
        delay = Math.min(8000, 2000 * busyRetries);
      }
    } else {
      localReconnects += 1;
      localError = "local delivery request or generation failed; retrying, no polling fallback";
      delay = Math.min(5000, 500 * Math.max(1, localReconnects));
    }
  } finally {
    if (epoch === localEpoch) {
      try { await flushNativeReceipts($); } catch { localError = "native receipt pending acknowledgement; no fallback"; }
    }
    localBusy = false;
    await tickLog($, `reschedule delay=${delay}`)
    if (localOwned && epoch === localEpoch) {
      $.clock.after(delay, () => { if (epoch === localEpoch) void localTick($); });
    }
  }
}

// Activity the daemon shows on list_agents, send results and delivery status:
// busy from a turn's start until it completes, idle after, and the last tool
// call. Main loop only; a subagent's tools are the session's work too, so they
// count as tool calls but never flip the session idle.
const ACTIVITY_TOOL_MIN_MS = 2000;
let activityState = null;
let activityToolPostedAt = 0;
let activityPosts = 0;
let activityChain = Promise.resolve();

async function postActivity($, body) {
  if (!agentId) return false;
  try {
    const base = await baseUrl($);
    const res = await $.http.fetch(`${base}/api/activity`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent_id: agentId, source: "claude-mod", ...body }),
    });
    activityPosts += 1;
    return Boolean(res && (res.ok || (res.status >= 200 && res.status < 300)));
  } catch {
    return false;
  }
}

/** One decision for when a report goes out: on a state change, or a tool call
 * at most every ACTIVITY_TOOL_MIN_MS. Returns the body it would post, or null. */
function activityReport(state, tool, now) {
  const body = {};
  if (state && state !== activityState) body.state = state;
  if (tool && (body.state || now - activityToolPostedAt >= ACTIVITY_TOOL_MIN_MS)) body.tool = tool;
  if (!body.state && !body.tool) return null;
  if (body.state) activityState = body.state;
  if (body.tool) activityToolPostedAt = now;
  return body;
}

function noteActivity($, state, tool) {
  if (!agentId) return null;
  const body = activityReport(state, tool, Date.now());
  // In order, one at a time: an "idle" fired right after a "busy" must not
  // reach the daemon first and leave a finished turn shown as busy.
  if (body) activityChain = activityChain.then(() => postActivity($, body));
  return body;
}

async function onToolActivity($, e, next) {
  noteActivity($, e.agentId ? null : "busy", typeof e.tool === "string" ? e.tool : null);
  return next(e);
}

async function onTurnStartActivity($, e, next) {
  if (!e.agentId) {
    turnRunning = true;
    noteActivity($, "busy", null);
  }
  return next(e);
}

async function onTurnCompleteActivity($, e, next) {
  const result = await next(e);
  if (!e.agentId) {
    turnRunning = false;
    idleSince = Date.now();
    noteActivity($, "idle", null);
    // Look again once the grace has passed: whatever the session left unread
    // while it was busy is handed to it then.
    $.clock.after(IDLE_WAKE_GRACE_MS + 100, () => { void idleWake($); });
  }
  return result;
}

// ---- idle wake -------------------------------------------------------------
//
// The per-message paths (the plugin notice, local delivery, the native bridge)
// each settle one message once and never blindly resubmit: an uncertain outcome
// blocks its generation, a notice queued into a turn that a Stop hook then
// paused is never seen, and either way the session goes idle with mail it never
// read (build-1, 2026-12-16: 117 and 53 unread, sessions idle for hours). So
// the one rule that decides waking is about the mailbox, not about messages: a
// session that is idle while its mailbox cursor is behind gets one body-free
// notice pointing at get_inbox. Reading the inbox is idempotent, so the notice
// can never duplicate work. It is never repeated for the same mail: only a
// message that was not in the last notice wakes the session again.
const IDLE_WAKE_GRACE_MS = 30_000;
const IDLE_UNREAD_GRACE_MS = 60_000;
const IDLE_WAKE_CHECK_MS = 30_000;
let turnRunning = false;
let idleSince = Date.now();
let idleWaking = false;
let idleWakeTop = 0;
let idleWakeAt = 0;
let idleWakeSeen = new Set();
let idleWakes = 0;
let idleWakeLast = "";

function idleWakeText(unread, more) {
  const shown = unread.slice(0, 10);
  const rest = unread.length - shown.length + (more ? 1 : 0);
  return [
    "<xats-inbox>",
    `This session is idle with ${unread.length}${more ? "+" : ""} unread cross-agent message(s) that were not read while it was busy:`,
    ...shown.map(summaryLine),
    ...(rest > 0 ? [`- and ${rest}${more ? "+" : ""} more`] : []),
    "",
    "Call mcp__cross-agent-teams__get_inbox to read the full bodies and act on them.",
    "</xats-inbox>",
  ].join("\n");
}

/** Decide and, when due, submit the idle wake. Returns what it did, for tests and /xats-status. */
async function idleWake($, now = Date.now()) {
  if (!agentId || !agentName || turnRunning || idleWaking || submitting) return "skip";
  if (now - idleSince < IDLE_WAKE_GRACE_MS) return "grace";
  idleWaking = true;
  try {
    const base = await baseUrl($);
    const cursor = await readMailboxCursor($, base);
    if (cursor === null) return "no-cursor";
    // unread=1: mail the host already delivered into this session is read.
    const unreadSince = async (since) => {
      const page = await readJson($,
        `${base}/api/inbox?team=${encodeURIComponent(team)}&name=${encodeURIComponent(agentName)}&since_event_id=${since}&unread=1`);
      return { more: page.has_more === true,
        list: (Array.isArray(page.messages) ? page.messages : []).filter((m) => m && m.from_agent_id !== agentId) };
    };
    let { list: unread, more } = await unreadSince(cursor);
    if (!unread.length) return "none";
    // The inbox returns the oldest unread first, one page at a time. With a
    // backlog larger than a page, that page is the same old mail on every
    // check, so newer mail must be looked for past the last notice; otherwise
    // it never wakes the session (build-1, 2026-12-17).
    if (more && idleWakeTop > cursor && unread.every((m) => idleWakeSeen.has(Number(m.event_id)))) {
      ({ list: unread } = await unreadSince(idleWakeTop));
      if (!unread.length) return "woken";
      more = true;
    }
    // Fresh mail belongs to the per-message path; only mail that waited is ours.
    const oldest = Date.parse(unread[0].sent_at);
    if (Number.isFinite(oldest) && now - oldest < IDLE_UNREAD_GRACE_MS) return "fresh";
    const top = Math.max(...unread.map((m) => Number(m.event_id) || 0));
    // Only mail that was not in an earlier notice wakes the session again.
    if (unread.every((m) => idleWakeSeen.has(Number(m.event_id)))) return "woken";
    const stage = classifySubmitResult(await $.prompt.submit({ text: idleWakeText(unread, more) }));
    idleWakeLast = `${new Date(now).toISOString()} ${unread.length} unread, ${stage}`;
    if (stage === "busy") return "busy";
    // "and N+ more" stands for the whole backlog behind this page: find its
    // newest event, so only mail after it wakes the session again.
    let through = top;
    for (let page = 0; more && page < 200; page += 1) {
      const rest = await unreadSince(through);
      if (!rest.list.length) break;
      through = Math.max(through, ...rest.list.map((m) => Number(m.event_id) || 0));
      if (!rest.more) break;
    }
    idleWakeTop = through;
    idleWakeAt = now;
    for (const m of unread) idleWakeSeen.add(Number(m.event_id));
    idleWakes += 1;
    return stage;
  } catch (error) {
    idleWakeLast = `error: ${String(error && error.message ? error.message : error)}`;
    return "error";
  } finally {
    idleWaking = false;
  }
}

/** Band text: identity while idle, unread counts when there is mail. */
function bandText() {
  if (!agentName) return null;
  const replyNeed = pending.filter((m) => m.need_reply).length;
  if (pending.length === 0) return `✦ xats · ${agentName}`;
  const reply = replyNeed > 0 ? ` · ${replyNeed} need${replyNeed === 1 ? "s" : ""} reply` : "";
  // "Pending" means the plugin has not handed the notice to Claude yet. It
  // does not claim the person has not independently read the MCP inbox.
  return `✦ xats · ${pending.length} notice${pending.length === 1 ? "" : "s"} pending${reply}`;
}

export function register(on, options) {
  if (options && typeof options.team === "string" && options.team) team = options.team;

  on("session.start", async ($, e, next) => {
    // Timers first: a failure to register the commands must not also cost us
    // the inbox poll. Registration is cosmetic; delivery is not.
    $.clock.every(POLL_MS, () => {
      void poll($);
    });
    $.clock.every(IDLE_WAKE_CHECK_MS, () => { void idleWake($); });
    $.clock.every(HEARTBEAT_MS, () => {
      if (!agentId) return;
      void baseUrl($).then((base) => readJson($, `${base}/api/heartbeat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent_id: agentId }),
      })).catch(() => {});
    });
    // The registration hook runs around the same moment as this one; poll a few
    // times quickly so the first band appears without waiting a full interval.
    for (let i = 1; i <= DEVICE_READY_ATTEMPTS; i += 1) {
      $.clock.after(i * 250, () => {
        void poll($);
      });
    }
    // Native peers must be ready before Claude's first discovery/tool call.
    // A missing native capability still leaves connected delivery available.
    if (await $.env.get("CLAUDE_CODE_MESSAGING_SOCKET")) await poll($);
    // Register separately and in this order: a rejection of one command (a name
    // that collides, a host that forbids it) must not silently cost us the
    // diagnostic command, which is the only way to see what went wrong.
    // The user's /xats skill owns the short name; only register namespaced
    // commands so a harmless collision never obscures delivery errors.
    for (const [name, description] of [
      ["xats-status", "Show xats bus status for this session"],
      ["xats-inbox", "Open the xats inbox"],
      ["xats-copy", "Copy an xats message so you can send it yourself"],
    ]) {
      try {
        await $.command.register({ name, description, immediate: true });
      } catch (error) {
        const detail = error && error.message ? error.message : String(error);
        lastError = lastError ? `${lastError}; ${name}: ${detail}` : `${name}: ${detail}`;
      }
    }
    return next(e);
  });

  on("session.end", async ($, e, next) => {
    await stopNativeBridge($);
    return next(e);
  });
  on("tool.call", { tool: "ListAgents" }, listNativePeers).catch(($, e, next) => next(e));
  // Activity is a hint for other agents; a host without one of these events
  // must still load the mod for mail.
  // The validator reads event names at the call site, so each is a literal.
  try { on("tool.call", onToolActivity).catch(($, e, next) => next(e)); } catch { /* older host */ }
  try { on("turn.start", onTurnStartActivity).catch(($, e, next) => next(e)); } catch { /* older host */ }
  try { on("turn.complete", onTurnCompleteActivity).catch(($, e, next) => next(e)); } catch { /* older host */ }
  on("command.run", { command: ["list-agents", "peers"] }, listNativePeerCommand).catch(($, e, next) => next(e));
  on("session.receive", observeNativeReceive).catch(($, e, next) => next(e));
  on("session.send", routeNativeSend).catch(($, e, next) => {
    if (!String(e.to || "").startsWith("xats:")) return next(e);
    return { isDelivered: false, reason: "xats native send outcome is unknown; do not resend or switch transports" };
  });

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    const text = bandText();
    if (!text) return next(e);
    const { Box, Text } = $.ui.resolve(e);
    const theirs = await next(e);
    return Box({
      flexDirection: "column",
      children: [Text({ children: [text], dimColor: pending.length === 0 }), theirs],
    });
  });

  // The pane is the "read it properly" surface: one row per message, bodies
  // clipped, and a clear button. Opening it is a person's action, so it may
  // appear at any terminal width.
  on("command.run", { command: "xats-inbox" }, async ($, e) => {
    const args = String(e?.args ?? "").trim().split(/\s+/).filter(Boolean);
    const [verb, value] = args;
    if (verb === "config" || verb === "policy") {
      const { file, config } = await readPeerConfig($);
      if (!verb || !value) {
        if (verb === "config" || verb === "policy" || args.length === 0) {
          return {
            text: [
              `xats peer settings  ${file}`,
              `  autoApprove: ${config.autoApprove ?? "manual"}   (manual | shared | open)`,
              `  overlay:     ${config.overlay ?? "auto"}`,
              `  overlayPeers: ${(config.overlayPeers ?? []).join(",") || "(none)"}`,
              "",
              'Change with: /xats policy shared   or   /xats config overlay tunlion',
            ].join("\n"),
          };
        }
      }
      if (verb === "policy" || verb === "config") {
        if (value === "shared" || value === "open" || value === "manual") {
          const next = { ...config, autoApprove: value };
          await writePeerConfig($, next);
          return { text: `xats autoApprove = ${value}\nApplies to peers discovered on an interface you share; restart the peer runtime to pick it up.` };
        }
        if (verb === "config" && value) {
          const [key, val] = [value, args[2]];
          if (!val) return { text: "usage: /xats config <overlay|overlayPeers|port> <value>" };
          const next = { ...config };
          if (key === "overlay") next.overlay = val;
          else if (key === "overlayPeers") next.overlayPeers = val.split(",").map((x) => x.trim()).filter(Boolean);
          else if (key === "port") next.port = Number.parseInt(val, 10);
          else return { text: `unknown setting: ${key}` };
          await writePeerConfig($, next);
          return { text: `xats ${key} = ${val}` };
        }
      }
    }
    if (args.length === 0) return undefined; // fall through to the pane below
    if (!agentName) {
      return {
        text: `xats: no identity yet (session not registered on the bus).${lastError ? `\nlast error: ${lastError}` : ""}`,
      };
    }
    await $.ui.open({ id: "xats-inbox", title: "xats inbox", closeOnEscape: true });
    return {};
  }).catch(async ($, e, next) => ({
    text: `xats: could not open the inbox (${next.error.kind}).`,
  }));

  on("command.run", { command: "xats-inbox" }, async ($) => {
    if (!agentName) {
      return {
        text: `xats: no identity yet (session not registered on the bus).${lastError ? `\nlast error: ${lastError}` : ""}`,
      };
    }
    await $.ui.open({ id: "xats-inbox", title: "xats inbox", closeOnEscape: true });
    return {};
  }).catch(async ($, e, next) => ({
    text: `xats: could not open the inbox (${next.error.kind}).`,
  }));

  on("ui.render", { component: "Pane" }, async ($, e, next) => {
    if (e.requestId !== "xats-inbox") return next(e);
    const { Box, Text, Button } = $.ui.resolve(e);
    const redraw = () => $.ui.invalidate("ui.render");

    const header = Box({
      flexDirection: "row",
      columnGap: 2,
      children: [
        Text({ children: [`✦ xats · ${agentName}`], bold: true }),
        Text({ children: [`${recent.length} shown · ${pending.length} pending notices`], dimColor: true }),
        Button({
          key: "clear",
          label: "Dismiss",
          plain: true,
          onPress: () => {
            // Explicit human dismissal also clears a notice left pending after
            // the person read its body via MCP. No implicit read cursor is
            // available to the mod without consuming mail on the server.
            recent = [];
            pending = [];
            redraw();
          },
        }),
      ],
    });

    if (recent.length === 0) {
      return Box({
        flexDirection: "column",
        children: [header, Text({ children: ["No messages."], dimColor: true })],
      });
    }

    const rows = recent.slice().reverse().map((message, index) => {
      const badge = message.need_reply ? "  ⚠ needs reply" : "";
      const subject = message.subject ? `  ${message.subject}` : "";
      return Box({
        key: `msg-${message.id ?? index}`,
        flexDirection: "column",
        children: [
          Text({ children: [`${message.from_name || "unknown"}${subject}${badge}`] }),
          Text({ children: [clip(message.body, 160)], dimColor: true }),
        ],
      });
    });

    return Box({ flexDirection: "column", columnGap: 1, children: [header, ...rows] });
  });

  on("command.run", { command: "xats-copy" }, copyCommand);

  // Diagnostics as a transcript line, so a person can see why nothing draws.
  on("command.run", { command: "xats-status" }, async ($) => ({
    text: [
      `xats status  [${MOD_BUILD}]`,
      `  base:     ${await baseUrl($)}`,
      `  team:     ${team}`,
      `  identity: ${agentName ? `${agentName} (${agentId})` : "unregistered"}`,
      `  session:  ${await sessionIDOf($)}`,
      `  agents:   ${lastAgentsSeen}`,
      `  cursor:   fetched ${lastEventId} · accepted ${acceptedEventId}`,
      `  cursor file: ${cursorPath || "unavailable"}`,
      `  cursor error: ${cursorError || "none"}`,
      `  mailbox:  ${mailboxCursor ?? "unavailable"}${mailboxCursorError ? ` · ${mailboxCursorError}` : ""}`,
      `  pending:  ${pending.length}`,
      `  polls:    ${polls}`,
      `  local delivery: ${localOwned ? (localConnected ? "connected" : "reconnecting") : "polling"}${localError ? ` · ${localError}` : ""}`,
      `  native peers: ${nativeBridgeState().ready ? "connected" : nativeBridgeState().selected ? "unavailable, no fallback" : "compatibility"} · ${nativeBridgeState().peers} peer(s)${nativeBridgeState().error ? ` · ${nativeBridgeState().error}` : ""}`,
      `  submit:   ${submitOk}/${submitAttempts} ok, ${submitFailures} consecutive failures`,
      `  retry:    ${nextSubmitAt ? `${Math.max(0, nextSubmitAt - Date.now())}ms` : "none"}`,
      `  submit error: ${lastSubmitError || "none"}`,
      `  idle wake: ${turnRunning ? "turn running" : `idle ${Math.round((Date.now() - idleSince) / 1000)}s`} · ${idleWakes} wake(s)${idleWakeLast ? ` · last ${idleWakeLast}` : ""}`,
      `  other error:  ${lastError || "none"}`,
    ].join("\n"),
  })).catch(async ($, e, next) => ({
    text: `xats status failed (${next.error.kind}): ${lastError || "no detail"}`,
  }));
}

/**
 * Test seam. `claude plugin test` cannot stub the clock, so tests drive `poll`
 * directly with their own `$` instead of waiting on real timers.
 */
export const __internals = {
  poll,
  activityReport,
  onToolActivity,
  onTurnStartActivity,
  onTurnCompleteActivity,
  idleWake,
  setAgent(id, name) {
    agentId = id;
    if (name !== undefined) agentName = name;
  },
  idleState: () => ({ turnRunning, idleSince, idleWakeTop, idleWakeAt, idleWakes, idleWakeLast }),
  activityPosts: () => activityPosts,
  classifySubmitResult,
  processLocalHint,
  flushNativeReceipts,
  localTick,
  renewLocal,
  deliver,
  bandText,
  copyCommand,
  state: () => ({
    localOwned,
    nativeConnectError,
    localConnected,
    localError,
    localAttempt,
    localOutcomes,
    agentId,
    agentName,
    team,
    lastEventId,
    acceptedEventId,
    cursorPath,
    cursorError,
    mailboxCursor,
    mailboxCursorError,
    pending: pending.length,
    recent: recent.length,
    submitAttempts,
    submitOk,
    submitFailures,
    lastSubmitError,
    lastError,
  }),
  setTeam(value) {
    team = value;
  },
  reset() {
    __nativeInternals.reset();
    activityState = null;
    activityToolPostedAt = 0;
    activityPosts = 0;
    activityChain = Promise.resolve();
    turnRunning = false;
    idleSince = Date.now();
    idleWaking = false;
    idleWakeTop = 0;
    idleWakeAt = 0;
    idleWakeSeen = new Set();
    idleWakes = 0;
    idleWakeLast = "";
    nativeReceipts = [];
    deliveredByAttempt.clear();
    nativeFlushPromise = null;
    localWaiting = false;
    localEpoch += 1;
    localOwned = false;
    localUnsupported = false;
    localLease = null;
    localBusy = false;
    localConnected = false;
    localCanFallback = true;
    localError = "";
    localAttempt = null;
    localOutcomes = {};
    localAck = null;
    pending = [];
    recent = [];
    agentId = null;
    agentName = null;
    team = "default";
    lastEventId = 0;
    acceptedEventId = 0;
    cursorLoaded = false;
    cursorPath = "";
    cursorError = "";
    mailboxCursor = null;
    mailboxCursorError = "";
    lastSessionID = "";
    submitting = false;
    polling = false;
    deliveryScheduled = false;
    nextSubmitAt = 0;
    submitFailures = 0;
    submitAttempts = 0;
    submitOk = 0;
    lastSubmitError = "";
    resolving = 0;
    lastError = "";
    polls = 0;
  },
};
