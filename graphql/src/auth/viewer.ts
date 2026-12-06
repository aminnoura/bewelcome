import type { Db } from "../db.ts";
import { loginRefusal } from "./memberStatus.ts";
import { passwordFingerprint } from "./passwords.ts";
import { readToken } from "./tokens.ts";

/** The authenticated member behind a request. */
export interface Viewer {
  id: number;
  username: string;
  /** Names of rights held with a level above 0 (rights / rightsvolunteers). */
  rights: string[];
  /** Holds the "Admin" right: full read access and the generic write mutations. */
  isAdmin: boolean;
  /** member.Status at the start of the request. */
  status: string;
}

export async function loadViewer(db: Db, memberId: number): Promise<(Viewer & { passwordHash: string | null }) | null> {
  const member = await db.member.findUnique({
    where: { id: memberId },
    select: {
      id: true,
      Username: true,
      Status: true,
      PassWord: true,
      rightsvolunteers: { where: { Level: { gt: 0 } }, select: { rights: { select: { Name: true } } } },
    },
  });
  if (!member) return null;
  const rights = [...new Set(member.rightsvolunteers.flatMap((rv) => (rv.rights ? [rv.rights.Name] : [])))].sort();
  return {
    id: member.id,
    username: member.Username,
    rights,
    isAdmin: rights.includes("Admin"),
    passwordHash: member.PassWord,
    status: member.Status,
  };
}

/**
 * Resolves the viewer from an Authorization header. A token is only honoured while the
 * member may still log in and the password it was issued for is unchanged.
 */
export async function viewerFromAuthorization(db: Db, header: string | null): Promise<Viewer | null> {
  const match = header?.match(/^Bearer\s+(\S+)$/i);
  if (!match?.[1]) return null;
  const claims = await readToken(match[1]);
  if (!claims) return null;
  const loaded = await loadViewer(db, claims.memberId);
  if (!loaded || loginRefusal(loaded.status) !== null) return null;
  if (passwordFingerprint(loaded.passwordHash) !== claims.pwf) return null;
  const { passwordHash: _p, ...viewer } = loaded;
  return viewer;
}
