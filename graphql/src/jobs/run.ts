/** The jobs by name, each under its lock (src/jobs/jobs.ts). */
import type { Db } from "../db.ts";
import {
  browserPushRetention,
  lockForumEdits,
  runDataRetention,
  sendActivityDigests,
  sendForumNotifications,
  sendTripDigests,
  withLock,
  type DigestFrequency,
} from "./jobs.ts";
import { cleanupNearby } from "../nearby/rooms.ts";

const frequencyOf = (job: string, frequency?: string) => {
  if (!["daily", "weekly", "monthly"].includes(frequency ?? "")) throw new Error(`${job} needs daily, weekly or monthly`);
  return frequency as DigestFrequency;
};

export const JOBS = {
  "forum-notifications": async (db: Db) => {
    const r = await sendForumNotifications(db);
    return `sent ${r.sent} forum notification mails, skipped ${r.skipped}`;
  },
  "trip-digests": async (db: Db, frequency?: string) =>
    `sent ${await sendTripDigests(db, frequencyOf("trip-digests", frequency))} ${frequency} trip digests`,
  "activity-digests": async (db: Db, frequency?: string) =>
    `sent ${await sendActivityDigests(db, frequencyOf("activity-digests", frequency))} ${frequency} activity digests`,
  "browser-push-retention": async (db: Db) => {
    const r = await browserPushRetention(db);
    return `removed ${r.notifications} browser push notifications and ${r.subscriptions} inactive subscriptions`;
  },
  "forum-lock-edit": async (db: Db) => `ended editing of ${await lockForumEdits(db)} posts`,
  "data-retention": async (db: Db) => `removed the private data of ${await runDataRetention(db)} members`,
  "nearby-cleanup": async (db: Db) => {
    const r = await cleanupNearby(db);
    return `took ${r.evicted} inactive members out of their rooms, closed ${r.closed} empty rooms, removed ${r.presences} old positions and ${r.requests} requests of closed rooms`;
  },
} as const;

export type JobName = keyof typeof JOBS;

/** Runs a job unless another run holds its lock; returns what it did. */
export async function runJob(db: Db, name: JobName, arg?: string): Promise<string> {
  const lock = arg ? `${name}:${arg}` : name;
  const result = await withLock(db, lock, () => JOBS[name](db, arg));
  return result ?? `${lock}: another run is at work`;
}
