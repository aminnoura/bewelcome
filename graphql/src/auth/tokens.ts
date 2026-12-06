import { SignJWT, jwtVerify } from "jose";
import { config } from "../config.ts";

const ISSUER = "bewelcome-graphql";
const AUDIENCE = "bewelcome";

export interface TokenClaims {
  memberId: number;
  /** passwordFingerprint() of the hash at login time. */
  pwf: string;
}

export async function issueToken(claims: TokenClaims): Promise<{ token: string; expiresAt: Date }> {
  const token = await new SignJWT({ pwf: claims.pwf })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(String(claims.memberId))
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(config.jwtTtl)
    .sign(config.jwtSecret);
  const { payload } = await jwtVerify(token, config.jwtSecret);
  return { token, expiresAt: new Date((payload.exp ?? 0) * 1000) };
}

/** Returns null for any invalid, expired or malformed token. */
export async function readToken(token: string): Promise<TokenClaims | null> {
  try {
    const { payload } = await jwtVerify(token, config.jwtSecret, {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ["HS256"],
    });
    const memberId = Number(payload.sub);
    if (!Number.isSafeInteger(memberId) || memberId <= 0 || typeof payload.pwf !== "string") return null;
    return { memberId, pwf: payload.pwf };
  } catch {
    return null;
  }
}
