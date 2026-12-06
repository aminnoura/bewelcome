import { createHash, timingSafeEqual } from "node:crypto";
import bcrypt from "bcryptjs";
import { verify as argon2Verify } from "@node-rs/argon2";

/**
 * Verifies a password against a hash stored in member.PassWord by rox:
 * - bcrypt ($2y$/$2a$/$2b$): Symfony's "auto" hasher
 * - argon2i/argon2id: Symfony's "auto"/sodium hasher on some PHP builds
 * - "*" + upper(sha1(sha1(raw))): rox's legacy hasher (MySQL PASSWORD())
 */
export async function verifyPassword(hash: string | null | undefined, plain: string): Promise<boolean> {
  if (!hash || plain.length === 0 || plain.length > 4096) return false;

  if (/^\$2[aby]\$/.test(hash)) return bcrypt.compare(plain, hash);

  if (hash.startsWith("$argon2")) {
    try {
      return await argon2Verify(hash, plain);
    } catch {
      return false;
    }
  }

  if (hash.startsWith("*") && hash.length === 41) {
    const inner = createHash("sha1").update(plain, "utf8").digest();
    const legacy = "*" + createHash("sha1").update(inner).digest("hex").toUpperCase();
    return safeEqual(legacy, hash);
  }

  return false;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** Short fingerprint of the stored hash: tokens stop working once the password changes. */
export function passwordFingerprint(hash: string | null | undefined): string {
  return createHash("sha256").update(hash ?? "").digest("base64url").slice(0, 16);
}
