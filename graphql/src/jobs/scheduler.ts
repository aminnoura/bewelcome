/**
 * With RUN_JOBS=true the server runs the jobs itself, instead of cron:
 * forum notifications and the forum edit lock every 5 minutes; the nearby rooms clean-up every 10; the daily trip and activity digests,
 * the data retention and the browser push clean-up once a day (03:00 UTC), the weekly digests on
 * Mondays and the monthly ones on the 1st.
 * The jobs' locks keep several servers from running the same job at once.
 */
import type { Db } from "../db.ts";
import { runJob, type JobName } from "./run.ts";

const timers: NodeJS.Timeout[] = [];

function run(db: Db, name: JobName, arg?: string): void {
  runJob(db, name, arg)
    .then((what) => console.info(`[jobs] ${what}`))
    .catch((err) => console.error(`[jobs] ${name} failed:`, err));
}

export function startScheduler(db: Db): void {
  const everyFive = () => {
    run(db, "forum-notifications");
    run(db, "forum-lock-edit");
  };
  timers.push(setInterval(everyFive, 5 * 60_000));
  everyFive();

  // nearby rooms: members whose app went away, empty rooms
  timers.push(setInterval(() => run(db, "nearby-cleanup"), 10 * 60_000));

  // daily work at 03:00 UTC: check every minute whether that minute has come
  let lastDay = "";
  timers.push(
    setInterval(() => {
      const now = new Date();
      const day = now.toISOString().slice(0, 10);
      if (now.getUTCHours() !== 3 || day === lastDay) return;
      lastDay = day;
      for (const digest of ["trip-digests", "activity-digests"] as const) {
        run(db, digest, "daily");
        if (now.getUTCDay() === 1) run(db, digest, "weekly");
        if (now.getUTCDate() === 1) run(db, digest, "monthly");
      }
      run(db, "data-retention");
      run(db, "browser-push-retention");
    }, 60_000),
  );
  console.info("[jobs] scheduler started");
}

export function stopScheduler(): void {
  for (const t of timers.splice(0)) clearInterval(t);
}
