#!/bin/bash
# Deploy one xats build to THIS host, self-reverting.
# Usage: deploy-host.sh <snapshot-dir> <stamp> <revert-after-seconds>
# <stamp> names the deploy (for example the build); the backup directory is
# deploy-<UTC time>-<stamp>, printed as the last line.
# docs/deploy.md has the procedure and the 2026-12-17 incident this guards.
#
# Backs up the daemon database, daemon build, peer runtime, Claude mod, hook,
# agy bridge files and the Claude settings files, then installs the snapshot's
# daemon, peer runtime, agy bridge files and (through the installer's own
# claude component) the mod, hook and settings, and restarts ONLY xats-daemon
# and xats-peer. Never touches tunlion or any Claude session.
# A watchdog restores everything unless $BK/CONFIRMED appears in time.
set -euo pipefail
SNAP="$1"; STAMP="$2"; REVERT_AFTER="${3:-600}"
X="$HOME/.xats"
DBDIR="$HOME/.cross-agent-teams-mcp"
# The backup directory starts with the UTC time, so "the latest deploy" is the
# last one in sort order whatever the stamp says.
BK="$X/backups/deploy-$(date -u +%Y%m%dT%H%M%SZ)-$STAMP"
mkdir -p "$BK"; chmod 700 "$BK"
LOG="$BK/deploy.log"
exec > >(tee -a "$LOG") 2>&1
echo "deploy $STAMP on $(hostname) at $(date -u)"

if systemctl --user cat xats-daemon.service >/dev/null 2>&1; then DSCOPE=--user; else DSCOPE=; fi
dctl() { systemctl $DSCOPE "$@" xats-daemon.service; }
pctl() { systemctl --user "$@" xats-peer.service; }

# --- backup (daemon stopped while the database is copied) ---
cp -a "$X/daemon/node_modules/xats-daemon/dist/cli.js" "$BK/cli.js"
tar -C "$X" --exclude=peer/node_modules -cf "$BK/peer.tar" peer
tar -C "$X" -cf "$BK/claude-mod.tar" claude-mod
cp -a "$X/xats-hook.mjs" "$BK/xats-hook.mjs"
if [ -d "$X/mcp" ]; then tar -C "$X" --exclude=mcp/node_modules -cf "$BK/mcp.tar" mcp; fi
cp -a "$HOME/.claude/settings.json" "$BK/settings.json"
if [ -f "$HOME/.claude.json" ]; then cp -a "$HOME/.claude.json" "$BK/claude.json"; fi
cp -a "$X/manifest.json" "$BK/manifest.json"
if [ -f "$HOME/.claude/skills/xats/SKILL.md" ]; then cp -a "$HOME/.claude/skills/xats/SKILL.md" "$BK/SKILL.md"; fi
pctl stop
dctl stop
for f in data.db data.db-wal data.db-shm; do if [ -f "$DBDIR/$f" ]; then cp -a "$DBDIR/$f" "$BK/$f"; fi; done
echo "backup complete: $BK"

cat > "$BK/revert.sh" <<EOF
#!/bin/bash
# Restore this host exactly as before deploy $STAMP; restart xats only.
set -u
exec >> "$BK/revert.log" 2>&1
if [ -f "$BK/REVERTED" ]; then echo "already reverted; nothing to do \$(date -u)"; exit 0; fi
latest=\$(ls -d "$X"/backups/deploy-[0-9]*Z-* | sort | tail -1)
if [ "\$latest" != "$BK" ]; then echo "a later deploy (\$latest) exists; refusing to restore this older backup \$(date -u)"; exit 1; fi
echo "revert start \$(date -u)"
systemctl --user stop xats-peer.service
systemctl $DSCOPE stop xats-daemon.service
for f in data.db data.db-wal data.db-shm; do rm -f "$DBDIR/\$f"; [ -f "$BK/\$f" ] && cp -a "$BK/\$f" "$DBDIR/\$f"; done
cp -a "$BK/cli.js" "$X/daemon/node_modules/xats-daemon/dist/cli.js"
rm -rf "$X/peer/lib" && tar -C "$X" -xf "$BK/peer.tar"
rm -rf "$X/claude-mod" && tar -C "$X" -xf "$BK/claude-mod.tar"
cp -a "$BK/xats-hook.mjs" "$X/xats-hook.mjs"
[ -f "$BK/mcp.tar" ] && tar -C "$X" -xf "$BK/mcp.tar"
cp -a "$BK/settings.json" "$HOME/.claude/settings.json"
[ -f "$BK/claude.json" ] && cp -a "$BK/claude.json" "$HOME/.claude.json"
cp -a "$BK/manifest.json" "$X/manifest.json"
[ -f "$BK/SKILL.md" ] && cp -a "$BK/SKILL.md" "$HOME/.claude/skills/xats/SKILL.md"
systemctl $DSCOPE start xats-daemon.service
systemctl --user start xats-peer.service
echo "reverted \$(date -u)" | tee "$BK/REVERTED"
EOF
chmod 700 "$BK/revert.sh"
# Watchdog first, so a deploy that dies anywhere below is undone. Its
# <revert-after-seconds> start when the install has finished ($BK/INSTALLED),
# so the confirmation window does not shrink on a slow host; if the install
# never finishes it acts after 600 s plus that window.
# It acts only if this deploy is still the live one: not confirmed, not already
# reverted, and no later deploy on this host. A stale watchdog from a deploy
# that was reverted by hand once restored an old database over a newer deploy.
detach() { if command -v setsid >/dev/null 2>&1; then setsid "$@"; else nohup "$@"; fi; }
detach bash -c "w=0; while [ ! -f '$BK/INSTALLED' ] && [ \$w -lt 600 ]; do [ -d '$BK' ] || exit 0; sleep 1; w=\$((w+1)); done; sleep $REVERT_AFTER; [ -d '$BK' ] || exit 0; [ -f '$BK/CONFIRMED' ] && exit 0; [ -f '$BK/REVERTED' ] && exit 0; latest=\$(ls -d '$X'/backups/deploy-[0-9]*Z-* | sort | tail -1); [ \"\$latest\" = '$BK' ] || exit 0; '$BK/revert.sh'" >/dev/null 2>&1 < /dev/null &
trap 'echo "deploy step failed; reverting now"; "$BK/revert.sh"' ERR

# --- install ---
cp "$SNAP/daemon/dist/cli.js" "$X/daemon/node_modules/xats-daemon/dist/cli.js"
for f in $(node -e "const s=require('fs').readFileSync('$SNAP/lib/peer.mjs','utf8');console.log(s.match(/RUNTIME_FILES = \[([\s\S]*?)\]/)[1].match(/'[^']+'/g).map(x=>x.slice(1,-1)).join(' '))"); do
  cp "$SNAP/lib/$f" "$X/peer/lib/$f"
done
cp "$SNAP/assets/peer/peer.mjs" "$X/peer/peer.mjs"
if [ -d "$X/mcp" ]; then
  cp "$SNAP/mcp-stdio/src/index.mjs" "$X/mcp/xats-mcp.mjs"
  for f in agy-hook.mjs identity.mjs pane.mjs; do cp "$SNAP/mcp-stdio/src/$f" "$X/mcp/$f"; done
fi
dctl start
pctl start
# The installer's own Claude component: mod, hook, settings hooks, MCP entry.
( cd "$SNAP" && node install.mjs --only=claude -y --verbose ) 2>&1 | tail -25
# The installer records only this run's components; keep what was installed before.
node -e '
const fs = require("fs"); const [prior, now] = process.argv.slice(1);
const p = JSON.parse(fs.readFileSync(prior, "utf8")); const m = JSON.parse(fs.readFileSync(now, "utf8"));
m.components = [...new Set([...(p.components || []), ...(m.components || [])])];
fs.writeFileSync(now, JSON.stringify(m, null, 2) + "\n");
console.log("manifest components:", m.components.join(","));
' "$BK/manifest.json" "$X/manifest.json"
trap - ERR
touch "$BK/INSTALLED"
echo "installed; waiting for confirmation (auto-revert in ${REVERT_AFTER}s)"
echo "$BK"
