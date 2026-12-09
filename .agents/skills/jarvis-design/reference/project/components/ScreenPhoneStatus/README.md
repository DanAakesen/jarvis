# iPhone: Status

Service status on iPhone, reached from More. The tabs are in the floating bar over the navigation, where the thumb reaches; the list scrolls behind it. The header keeps the title and how fresh the data is. Three tabs that fit without scrolling: Services, Vault mirror, Smoke checks. There is no Incidents view; Dan dropped it. "Check again" stays in the header.

- **Services:** how many are healthy, one mark per service, then the services that need attention and the healthy ones. A row shows the state, the reason and when it was last checked; it opens in place to the detail the app has (time, attempts, region, deployment, reason).
- **Vault mirror:** the state, the last successful sync and the last run, what changed, was deleted and was held back on each side, then the last run in numbers (approved, pushed, written back, deleted, skipped, conflicts, credential matches, waiting, failures in a row), the guards and the files in conflict.
- **Smoke checks:** how many passed and when they ran, the ones that need attention opened in place with the reason, then the ones that passed.

All of it is in today's status answer (services with details, smoke entries with status, time and reason, the mirror with its counts, guard reasons and conflict paths).

Today's functions kept: the summary, issues first, check details, the mirror with its counts and guard reasons, smoke checks, refresh, and the stale and partial notices (the dot in the header).

Guesses, not from Dan: the three tabs in place of "All services / Needs attention"; the names of the smoke checks; a smoke check linking to its service.

All content is made up.
