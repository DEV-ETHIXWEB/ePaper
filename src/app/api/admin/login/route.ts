import { NextResponse } from "next/server";
import { SESSION_COOKIE, adminConfigured, createSession, safeEqual } from "@/lib/auth";
import { clientIp } from "@/lib/client-ip";
import { env } from "@/lib/env";

export const runtime = "nodejs";

/** Attempts per IP per minute. Enough for a newsroom, hopeless for a script. */
const LIMIT = 10;
const WINDOW_MS = 60_000;
const attempts = new Map<string, { n: number; resetAt: number }>();

/**
 * Failed sign-ins per minute across every address. The per-IP limit alone is
 * only as good as the address, and that can be forged when Next is reached
 * directly; this one cannot be dodged by changing headers.
 */
const GLOBAL_FAIL_LIMIT = 30;
let globalFails = { n: 0, resetAt: 0 };

function rateLimited(ip: string): boolean {
  const now = Date.now();
  // Drop expired buckets so a stream of one-off addresses cannot grow the map
  // without bound.
  if (attempts.size > 1000) {
    for (const [k, v] of attempts) if (v.resetAt <= now) attempts.delete(k);
  }
  if (globalFails.resetAt > now && globalFails.n >= GLOBAL_FAIL_LIMIT) return true;
  const rec = attempts.get(ip);
  if (!rec || rec.resetAt <= now) {
    attempts.set(ip, { n: 1, resetAt: now + WINDOW_MS });
    return false;
  }
  rec.n += 1;
  return rec.n > LIMIT;
}

function recordFailure(): void {
  const now = Date.now();
  if (globalFails.resetAt <= now) globalFails = { n: 0, resetAt: now + WINDOW_MS };
  globalFails.n += 1;
}

export async function POST(request: Request) {
  const ip = clientIp(request);
  if (rateLimited(ip)) {
    return NextResponse.json({ error: "Too many attempts. Wait a minute." }, { status: 429 });
  }

  if (!adminConfigured()) {
    return NextResponse.json(
      { error: "Admin sign-in is not configured on this deployment." },
      { status: 500 },
    );
  }

  let body: { username?: string; password?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }

  // Both comparisons always run, so a wrong username takes the same time as a
  // wrong password and cannot be told apart.
  const userOk = safeEqual(body.username ?? "", env.ADMIN_USERNAME!);
  const passOk = safeEqual(body.password ?? "", env.ADMIN_PASSWORD!);
  if (!userOk || !passOk) {
    recordFailure();
    return NextResponse.json({ error: "Wrong username or password." }, { status: 401 });
  }

  const token = await createSession(env.ADMIN_USERNAME!, env.AUTH_SECRET!);
  const res = NextResponse.json({ ok: true });
  res.cookies.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    // The request URL alone is not enough: behind a TLS-terminating proxy Next
    // sees plain http, so the proxy's x-forwarded-proto is honoured too. A site
    // still served over plain http keeps a working (non-secure) cookie.
    secure:
      new URL(request.url).protocol === "https:" ||
      request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https",
    path: "/",
    maxAge: 60 * 60 * 12,
  });
  return res;
}
