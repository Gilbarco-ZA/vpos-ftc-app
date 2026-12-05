# JPL field qualification (FTC and library candidates)

## Safety

Use a test controller or isolated restored site database for fault injection.
Do not stop the live CPB, cut the controller network, issue manual clear/unlock,
or open a second JPL session using the same POS ID during trading. Production
baseline monitoring is passive. Do not turn on historical canonical imports
until the isolated database migration, fiscal hold and exact backup replay
pass. Keep both PRs unmerged until the release owner has qualified the actual
published dependency and built package.

## Observe

The hosted adapter state now includes bounded runtime monitoring counters
in its existing tmpfs file, sampled approximately every 5–10 seconds. This
does not add controller requests or database queries. With an older JPL
dependency the optional session counters are unavailable; pool and queue
counters still work. The monitor reads an allowlisted subset only, never
raw payloads, credentials or fiscal data.

Copy the provided standalone monitor script to a RAM directory and run
with the deployed Node 22 binary:

    node vpos-jpl-monitor.cjs --seconds 900 --interval 2

For a peak trading observation use `--seconds 7200` or a longer bounded
window. Default output is a new private NDJSON file on tmpfs. Copy it off
before reboot. If the snapshot is unavailable the monitor reports unknown,
not offline; socket counts alone do not prove a logon. Inspect the summary
and full timeline. Socket counts include all connections to configured
JPL ports on this device. A TIME_WAIT entry does not constitute a second
active POS session.

Optional read-only PostgreSQL evidence queries supplied separately should
be run before and after the isolated recovery (using existing local database
access). Do not perform repeated heavy table scans during trading.

## Acceptance tests

| Scenario | Required evidence |
| --- | --- |
| Idle / normal peak trading | Logged on and fresh; no duplicate active physical session; inbound age within 30s; outbound idle below 15s (allow sample granularity); no persistent pool or queue growth. |
| Simulator outage >30s then restore | Offline, old requests rejected, reconnect/backoff and fresh logon, startup buffer sweep; no false online. |
| Disconnect mid bootstrap | No online publication until successful fresh logon. |
| DB write failure before BOR commit | No clear command sent; controller head remains, then re-read/persist/clear after DB recovery. |
| Lost read or clear response | No blind clear retry; re-read live pointer and compare identity. |
| BOR backlog >10 | Continued bounded collection; live sales remain responsive. |
| Restore Makuyu backup | Expected 8848 parsed, 8765 exact matches, 83 unmatched; 4 error-bearing candidates quarantined; 79 eligible candidates subject to configuration and mapping. |
| Repeat same backup recovery | No new duplicate canonical rows, no changes to previously matched fiscalized records, no duplicate fiscal submissions. |
| Fiscal review hold | Zero queue entries, receipt/fiscal success artifacts for held transactions; no normal status promotion. |
| Native stop/resume | Old socket physically closed before lease release; no stale queued work after suspend; new logon and recovery resumes. |

No full application or library build has been executed by committing this
runbook. Use the existing Azure pipeline and the JPL integrity test suite.
