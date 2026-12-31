# RideRelay sync core

`await createSyncService({ dataDir?, garmin, demo? })` creates the shared CLI
and desktop service. It never scans automatically at construction. Configure
folders with `saveSettings`, then `scan`, `snapshot`, `sync(id?)` or
`watch(signal)`. `close()` releases SQLite after background work has stopped.

Settings are JSON; history is SQLite with WAL and atomic upload claims. The
macOS default points to MyWhoosh's app container. Windows uses a best-effort
AppData location and should be configured to the actual installation directory.

Discovery waits for stable file size/modification time and backs up original
bytes by SHA-256 before decoding. Atomic hard-link publication prevents two
processes from observing a partial backup or overwriting an existing backup. The
backup folder must support hard links (ordinary local macOS/Windows filesystems
do). Unreadable files and failed backups are reported as `snapshot().problems`,
stay out of history and are retried by the next scan. A FIT file that is shorter
than its header declares is treated as still being written until it has been
unchanged for five minutes. FIT signature, CRC and decoder errors are checked.
No FIT fields are rewritten, so unknown and developer fields remain intact.
Missing summary metrics stay null.

Exact hashes and session identity (start, sport, duration, distance) prevent
repeated uploads. Unknown network outcomes become `uncertain` and are never
replayed on their own. `sync(id, { resendUncertain: true })` is the deliberate
manual way out: it checks Garmin first and stops if that check fails.
Interrupted claims become uncertain after ten minutes. An adapter marks a
rejected request `{ definite: true }`; the ride fails with that cause and can be
retried by ID. Adding `account: true` (sign-in, network, quota) leaves the ride
unchanged, ends the run and rejects `sync`. Watch then waits 30 seconds,
doubling up to five minutes, or resumes right after a new sign-in. A failed
reconciliation is reported as a problem and changes no ride. Unknown IDs match
nothing. Invalid discovered files cannot be retried. Watch polls every two
seconds, survives failures and reports them as problems, picks up settings
changes, always scans and uploads only when `autoSync` is enabled. Demo mode
never uploads. Notifications are settings for the UI host to act upon.

Tests use generated FIT files and temporary databases with no Garmin network:

```sh
deno test --allow-read --allow-write --allow-env packages/core
```
