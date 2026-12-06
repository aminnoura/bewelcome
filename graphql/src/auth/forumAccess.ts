/**
 * Who reads which forum threads and posts (rox: Security/ForumVoter.php, GroupVoter.php), as
 * Prisma wheres so they apply everywhere: the generic queries, relations and the forum fields.
 *
 * - Deleted and moderator-only threads and posts: moderators only.
 * - Group-only threads and posts: the group's members. The agora (group 0) is everybody's.
 * - Forums of members-only groups: their members.
 * Moderators (ForumModerator right) and admins read everything; the Group right reads every group forum.
 */
import type { Viewer } from "./viewer.ts";

export const AGORA_GROUP = 0;
/** rox's Group::APPROVED: the only state in which a group is everybody's. */
export const GROUP_APPROVED = 1;

/**
 * rox's GROUP_VIEW: approved groups for every member; the others (waiting for approval, in
 * discussion, dismissed) for the group admin team (Group right) and admins, and here also for the
 * group's own members (its admins, who in rox see it through their GroupOwner scope, are members).
 */
export function groupScope(v: Viewer): Record<string, unknown> {
  if (v.isAdmin || v.rights.includes("Group")) return {};
  return { OR: [{ approved: GROUP_APPROVED }, { group_membership: { some: { member_id: v.id } } }] };
}

export const isForumModerator = (v: Viewer) => v.isAdmin || v.rights.includes("ForumModerator");

const memberOfThreadGroup = (v: Viewer) => ({
  group: { group_membership: { some: { member_id: v.id, status: "In" } } },
});

export function threadScope(v: Viewer): Record<string, unknown> {
  if (isForumModerator(v)) return {};
  const groupForum = v.rights.includes("Group")
    ? []
    : [{ OR: [{ IdGroup: AGORA_GROUP }, { group: { members_only: 0 } }, memberOfThreadGroup(v)] }];
  return {
    ThreadDeleted: "NotDeleted",
    ThreadVisibility: { not: "ModeratorOnly" },
    AND: [{ OR: [{ ThreadVisibility: { not: "GroupOnly" } }, { IdGroup: AGORA_GROUP }, memberOfThreadGroup(v)] }, ...groupForum],
  };
}

export function postScope(v: Viewer): Record<string, unknown> {
  if (isForumModerator(v)) return {};
  return {
    PostDeleted: "NotDeleted",
    PostVisibility: { not: "ModeratorOnly" },
    forum_thread_forum_post_threadidToforum_thread: threadScope(v),
    AND: [
      {
        OR: [
          { PostVisibility: { not: "GroupOnly" } },
          { forum_thread_forum_post_threadidToforum_thread: { OR: [{ IdGroup: AGORA_GROUP }, memberOfThreadGroup(v)] } },
        ],
      },
    ],
  };
}
