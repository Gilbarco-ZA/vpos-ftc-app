# JPL transaction-integrity hotfix (candidate)

Keep the compliance baseline. Special-record automatic drains now stop if either
the durable inbox write or clear-attempt write fails. They re-read the head after
ambiguous clear results; no saved sequence number is blindly replayed. A bounded
BOR continuation and periodic head read avoid dependence on FcStatus transitions.
Do not issue manual clear commands during recovery. Use one authorized BOR consumer
per controller. The transport sequence rolls over; it is not a sale identifier.

Abort invalid bootstrap before publishing online, cancel queued requests on
disconnect, wait for the failed startup to unwind before reconnect, and cancel
startup buffer reconciliation when the session ends. Preserve existing POS lease
and native suspension ownership contracts.

This is a review candidate, not a field-qualified package. Test database outage,
disconnect during every bootstrap stage, disconnect during transaction-buffer
reconciliation, clear response loss, sequence wrap, backlog >10 records, concurrent
live sales, native stop/resume, and repeated recovery. No JPL dependency downgrade.
