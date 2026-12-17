import { createHmac, timingSafeEqual } from "node:crypto";

/** Checks Gitea's X-Gitea-Signature header: hex HMAC-SHA256 of the raw body. */
export function isValidSignature(rawBody: string, signature: string | undefined, secret: string): boolean {
  if (!signature) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature.trim().toLowerCase());
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Returns the repo name if the event is "a repo was created in our org", else null. */
export function createdRepoName(event: string | undefined, payload: unknown, org: string): string | null {
  if (event !== "repository") return null;
  const p = payload as { action?: string; repository?: { name?: string; owner?: { username?: string; login?: string } } };
  if (p?.action !== "created") return null;
  const owner = p.repository?.owner?.username ?? p.repository?.owner?.login;
  if (owner !== org || !p.repository?.name) return null;
  return p.repository.name;
}
