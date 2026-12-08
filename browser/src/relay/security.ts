/**
 * The relay is a loopback endpoint that can drive the user's browser. These
 * checks are the whole perimeter, so they are small, pure, and tested.
 *
 * Three independent checks, each for a different attack:
 *
 *  1. Peer address   - only this machine (or, explicitly, a private network)
 *                      may connect. Kills tunnels that forward a remote
 *                      client onto 127.0.0.1.
 *  2. Forwarded headers - rejected outright. A proxy that sets X-Forwarded-For
 *                      is telling us the peer is not the real client.
 *  3. Origin         - the extension socket must come from an allowlisted
 *                      chrome-extension:// origin. Kills ordinary pages and
 *                      DNS rebinding, which cannot forge that Origin.
 */

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1", "0:0:0:0:0:0:0:1"]);

export function isLoopbackPeer(address: string | undefined): boolean {
  if (!address) return false;
  const a = address.trim().toLowerCase();
  if (LOOPBACK.has(a)) return true;
  // IPv4-mapped IPv6: ::ffff:127.0.0.1 (and the rest of 127/8).
  if (a.startsWith("::ffff:")) return a.slice(7).startsWith("127.");
  return a.startsWith("127.");
}

/** RFC1918 / CGNAT / link-local: a Docker-published port or a LAN relay. */
export function isPrivatePeer(address: string | undefined): boolean {
  if (!address) return false;
  if (isLoopbackPeer(address)) return true;
  const a = address.replace(/^::ffff:/, "");
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a);
  if (v4) {
    const [x, y] = [Number(v4[1]), Number(v4[2])];
    return (
      x === 10 ||
      (x === 172 && y >= 16 && y <= 31) ||
      (x === 192 && y === 168) ||
      (x === 169 && y === 254) ||
      (x === 100 && y >= 64 && y <= 127)
    );
  }
  const lower = a.toLowerCase();
  return lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80:");
}

export function hasForwardedHeaders(headers: Headers): boolean {
  return (
    headers.has("x-forwarded-for") ||
    headers.has("x-real-ip") ||
    headers.has("forwarded") ||
    headers.has("x-forwarded-host")
  );
}

export function parseExtensionId(origin: string | null): string | undefined {
  if (!origin) return undefined;
  const m = /^chrome-extension:\/\/([a-p]{32})$/.exec(origin);
  return m?.[1];
}

export function isAllowedExtensionOrigin(
  origin: string | null,
  allowedIds: string[],
  allowAny = false,
): boolean {
  const id = parseExtensionId(origin);
  if (id === undefined) return false;
  return allowAny || allowedIds.includes(id);
}

/**
 * Decide whether a peer may open the extension socket.
 *
 * `allowPrivatePeers` is what makes Docker work: a published port makes the
 * host browser look like the docker gateway (172.17.0.1), not loopback. It is
 * opt-in, and the Origin allowlist still applies.
 */
export function peerAllowed(
  address: string | undefined,
  opts: { allowPrivatePeers?: boolean } = {},
): boolean {
  if (isLoopbackPeer(address)) return true;
  return opts.allowPrivatePeers === true && isPrivatePeer(address);
}
