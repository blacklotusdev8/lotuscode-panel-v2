import crypto from "node:crypto";
import { safeEqual } from "./util";

export const SESSION_COOKIE = "oc_panel_session";

function signature(expiresAt: number, secret: string): string {
  return crypto.createHmac("sha256", secret).update(`panel-session:${expiresAt}`).digest("base64url");
}

export function createSessionToken(secret: string, ttlMs: number, now = Date.now()): { token: string; expiresAt: number } {
  const expiresAt = now + ttlMs;
  return { token: `${expiresAt}.${signature(expiresAt, secret)}`, expiresAt };
}

export function verifySessionToken(token: string | undefined, secret: string, now = Date.now()): boolean {
  if (!token) return false;
  const dot = token.indexOf(".");
  if (dot <= 0) return false;
  const rawExpiry = token.slice(0, dot);
  const provided = token.slice(dot + 1);
  if (!/^\d{10,16}$/u.test(rawExpiry)) return false;
  const expiresAt = Number(rawExpiry);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return false;
  return safeEqual(provided, signature(expiresAt, secret));
}

export class LoginLimiter {
  private failures = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly maxFailures = 8,
    private readonly windowMs = 10 * 60 * 1000,
  ) {}

  check(key: string, now = Date.now()): { allowed: boolean; retryAfterSec: number } {
    this.cleanup(now);
    const entry = this.failures.get(key);
    if (!entry) return { allowed: true, retryAfterSec: 0 };
    if (entry.resetAt <= now) {
      this.failures.delete(key);
      return { allowed: true, retryAfterSec: 0 };
    }
    if (entry.count < this.maxFailures) return { allowed: true, retryAfterSec: 0 };
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
  }

  recordFailure(key: string, now = Date.now()): void {
    const entry = this.failures.get(key);
    if (!entry || entry.resetAt <= now) {
      this.failures.set(key, { count: 1, resetAt: now + this.windowMs });
    } else {
      entry.count += 1;
    }
  }

  reset(key: string): void {
    this.failures.delete(key);
  }

  private cleanup(now: number): void {
    if (this.failures.size < 500) return;
    for (const [key, entry] of this.failures) {
      if (entry.resetAt <= now) this.failures.delete(key);
    }
  }
}
