/**
 * Runs one job, for cron: `npm run jobs -- <job> [daily|weekly|monthly]`.
 *
 *   forum-notifications           every few minutes
 *   forum-lock-edit               every few minutes
 *   trip-digests daily|weekly|monthly
 *   data-retention                at least daily
 */
import { prisma } from "../db.ts";
import { settleMail } from "../mail/notifications.ts";
import { JOBS, runJob, type JobName } from "./run.ts";

const [name, arg] = process.argv.slice(2);
if (!name || !(name in JOBS)) {
  console.error(`Usage: npm run jobs -- <${Object.keys(JOBS).join("|")}> [daily|weekly|monthly]`);
  process.exit(2);
}
try {
  console.log(await runJob(prisma, name as JobName, arg));
  await settleMail();
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
