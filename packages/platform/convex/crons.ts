import { cronJobs } from "convex/server";

import { internal } from "./_generated/api";

const crons = cronJobs();

crons.interval("sweep sign-in rows", { hours: 1 }, internal.core.auth.sweep.sweep, {});

crons.interval(
  "recover stalled account deletions and sweep old records",
  { hours: 1 },
  internal.core.accounts.deletion.recoverAndSweep,
  {},
);

crons.interval("forget spent sign-in passes", { minutes: 10 }, internal.core.auth.passes.sweep, {});

crons.interval(
  "release expired job leases",
  { hours: 1 },
  internal.core.jobs.leases.releaseExpired,
);

crons.interval(
  "mark silent group-session members away",
  { hours: 1 },
  internal.core.together.presence.sweep,
  {},
);

crons.interval(
  "wake waiting job retries and end job pauses",
  { hours: 1 },
  internal.core.jobs.leases.wakeDue,
  {},
);

crons.interval("delete week-old finished jobs", { hours: 1 }, internal.core.jobs.cleanup.sweep, {});

crons.interval(
  "forget expired movie playback starts",
  { hours: 1 },
  internal.movies.viewings.sweepPlaybackStarts,
  {},
);

crons.interval(
  "add plays stored before the listening stats to them",
  { minutes: 10 },
  internal.music.listening.catchUp,
  {},
);

crons.interval(
  "index movie metadata year overrides",
  { minutes: 10 },
  internal.movies.metadata.indexYearOverrides,
  {},
);

crons.daily(
  "request the nightly backup",
  { hourUTC: 3, minuteUTC: 0 },
  internal.core.backups.nightly,
  {},
);

crons.interval(
  "queue photos no job is reading and folders to delete",
  { hours: 1 },
  internal.photos.leftovers.sweep,
  {},
);

crons.daily(
  "delete photos whose time in the trash is over",
  { hourUTC: 4, minuteUTC: 0 },
  internal.photos.trash.sweep,
  {},
);

crons.interval(
  "count explicit songs in music totals",
  { hours: 1 },
  internal.music.explicitTotals.catchUp,
  {},
);

export default crons;
