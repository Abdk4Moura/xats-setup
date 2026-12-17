// overlay-trust-detect.mjs — does an overlay here answer membership questions?
// Used by setup to turn the peer service on with no pairing (zero config).
import { loadPeerConfig, effectiveOverlay } from './peer-config.mjs';
import { TunlionClient, TunlionMembership } from './tunlion.mjs';
import { TailscaleClient, TailscaleMembership } from './tailscale.mjs';

export async function overlayMembershipAnswers(peerStateDir, { env = process.env, tunlionClient = null, tailscaleClient = null } = {}) {
  const config = loadPeerConfig(peerStateDir);
  if (config.autoApprove !== 'auto' && config.autoApprove !== 'overlay-members') return { answers: false };
  const overlay = effectiveOverlay(env, config);
  const tunlion = tunlionClient || new TunlionClient({ env });
  const tailscale = tailscaleClient || new TailscaleClient({ env });
  const providers = [];
  if ((overlay === 'auto' || overlay === 'tunlion') && tunlion.available()) providers.push(new TunlionMembership({ client: tunlion }));
  if ((overlay === 'auto' || overlay === 'tailscale') && tailscale.available()) providers.push(new TailscaleMembership({ client: tailscale, restrict: config.overlayRestrict }));
  for (const provider of providers) {
    try {
      await provider.refresh();
      return { answers: true, provider: provider.name, self: provider.self() };
    } catch { /* next */ }
  }
  const hint = providers.some((p) => p.name === 'tunlion')
    ? 'tunlion is installed but did not answer for this user. If its daemon runs as another user, allow `sudo -n <tunlion> devices --json` and `sudo -n <tunlion> addr --json` for this user, then rerun setup.'
    : null;
  return { answers: false, hint };
}
