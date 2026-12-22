/**
 * The client address to key rate limits on.
 *
 * Never the FIRST X-Forwarded-For entry: that is whatever the client sent, so
 * rotating it gives every request a fresh bucket.
 *
 * How requests reach Next decides what can be trusted:
 *
 * - Behind a reverse proxy (nginx with `$proxy_add_x_forwarded_for` or
 *   `$remote_addr`, Caddy's default `reverse_proxy`): the proxy appends the
 *   address it actually saw, so the LAST entry is the real client.
 * - Directly on port 3000 with no proxy: Next fills X-Forwarded-For with the
 *   socket address only when the client did not send one, so the last entry is
 *   right for honest clients and still forgeable by a hostile one. The global
 *   caps in the login and clip routes are what hold in that case; bind the
 *   container to 127.0.0.1 behind a proxy to close it.
 * - Behind a CDN that puts the visitor in its own header (Cloudflare's
 *   `cf-connecting-ip`), set CLIENT_IP_HEADER to that header name, and only
 *   when the origin accepts traffic from that CDN alone.
 */
export function clientIp(request: Request): string {
  const custom = process.env.CLIENT_IP_HEADER?.trim().toLowerCase();
  if (custom) {
    const v = request.headers.get(custom)?.trim();
    if (v) return v;
  }
  const hops = request.headers.get("x-forwarded-for")?.split(",");
  const last = hops?.[hops.length - 1]?.trim();
  return last || "unknown";
}
