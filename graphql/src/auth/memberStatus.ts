// Mirrors backend/src/Doctrine/MemberStatusType.php and backend/src/Security/UserChecker.php.

/** Statuses that may log in (Member::isDeniedAccess). */
export const LOGIN_ALLOWED_STATUSES = ["Active", "OutOfRemind", "Activated", "MailConfirmed", "MailToConfirm"] as const;

/** Statuses whose profiles other members can see (MemberStatusType::ACTIVE_ALL_ARRAY). */
export const VISIBLE_MEMBER_STATUSES = ["ActiveHidden", "Active", "ChoiceInactive", "OutOfRemind", "Pending"] as const;

export type LoginRefusal = "BANNED" | "SUSPENDED" | "EXPIRED" | "DENIED";

/** Same order of checks as UserChecker (pre-auth, then post-auth). */
export function loginRefusal(status: string): LoginRefusal | null {
  if (status === "Banned") return "BANNED";
  if (status === "SuspendedBeta") return "SUSPENDED";
  if (!(LOGIN_ALLOWED_STATUSES as readonly string[]).includes(status)) {
    return status === "AskToLeave" ? "EXPIRED" : "DENIED";
  }
  return null;
}

/** Statuses that may write messages, requests and answers (Member::isActiveMember). */
export const ACTIVE_MEMBER_STATUSES = ["Active", "OutOfRemind"] as const;

export function isActiveMember(status: string): boolean {
  return (ACTIVE_MEMBER_STATUSES as readonly string[]).includes(status);
}
