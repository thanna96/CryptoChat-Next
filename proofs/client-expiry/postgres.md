# Offline reads from IndexedDB to PostgreSQL

[Issue #55](https://github.com/thanna96/CryptoChat-Next/issues/55) · [Lifetime requirements #19](https://github.com/thanna96/CryptoChat-Next/issues/19) · [Browser and simulator checks](README.md) · [Service rules](../postgres/expiry.md)

**The local handoff passed after three fixes.** Sending a read could lose its timestamp before the service received it. A slow browser could apply a late read to a copy whose unread lifetime had already ended. Converting a timestamp through fractional hours could also change an integer second. All three failures reproduced in Chromium and WebKit. Neither test used a live account or the messenger.

## Reproduce

Use the [pinned install](../../docs/verification.md#clean-checkout), Playwright browsers and [PostgreSQL 16 binaries](../postgres/README.md#reproduce). From the repository root, run as a non-root user.

```sh
node --test tests/client-expiry.test.mjs
node --test --test-concurrency=1 proofs/client-expiry/postgres.test.mjs
```

The first command runs four policy checks included in the standard source job. The second is an opt-in [integration test](postgres.test.mjs). Each case uses a new PostgreSQL cluster with a private Unix socket. Each installation has a separate persistent browser profile. Test cleanup closes the contexts, stops the cluster and removes the temporary files. The browser driver intercepts fixture URLs locally and blocks other requests.

## Where each observation comes from

The driver gives the browser a synthetic envelope from the role's actual `inbox()` result. The existing [page](page.js) runs the [expiry policy](policy.js) before rendering and again after checking visibility. Each step compares the rendered body, preview, deadline and emitted events with the expected result. A new IndexedDB connection inspects the stored copy and retirement marker. A cold start checks the previous records before the page runs.

The harness passes the event's ID and original timestamp to `report_read` under the installation's database role. It reads the deadline through `sync`, observes the sender's `status` and separately inspects the service row as the operator. The operator supplies identity, a controlled clock, installation generation and the current account preference. No client receives a database connection. A missing request means the harness does not call the database. A missing reply means the call committed but the harness does not return the result to the browser.

The browser now retains a pending read after dispatch. A reply must match its generation, message ID and original time, and report `recorded`, `kept` or `expired`. Another installation's earlier confirmed read can supersede a later local report. Deleting the text keeps only the ID, retirement cutoff and any outstanding read time. These expire at acceptance plus 336 hours. The [standalone suspension driver](run.mjs) explicitly simulates immediate successful delivery.

A service timestamp establishes a lower bound for the browser's clock on reconnect. The browser checks the existing copy against that bound **before** applying a shared read or rendering the stored content. A device that read locally before the unread limit still has its own remaining window, subject to any earlier shared read.

PostgreSQL returns the elapsed seconds for acceptance, read and service time directly. A round trip through floating-point hours turned an exact one-second read into a noninteger, which the policy rejected. An inexact service clock also aborted the IndexedDB transaction at second 57.

## Results

On 16 December 2026 UTC, Node 24.18.1, npm 11.16.0, PostgreSQL 16.16 and Playwright 1.66.0 on macOS 27.3. All seven cases passed separately on Chromium 160.0.8195.19 and WebKit 27.2 after the change to a seven-day lifetime after reading. Times below are hours from acceptance.

| Case                             | Observation                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Request lost, then reply lost    | Read offline at 1 and stay offline past the unread limit, deleting at 169. The original behavior discarded the time on dispatch while the database still said 168. After the fix a cold retry at 171 set deadline 169, cleared the envelope and removed the sender's copy on sync. Losing the reply caused a second retry at 172. The service answered `expired`. The local time was removed and the marker was gone at 336. |
| Exact seconds                    | A read at second 1 reached the sender with deadline 604801. Synchronizing at seconds 56 and 57 preserved that deadline. A newly linked browser received the original read time. At 604801 the text was gone.                                                                                                                                                                                                                 |
| Live copy and stale replies      | After an offline read while indicators were off, turning them back on before upload left the sender's status at `sent`. Wrong generation, ID, timestamp or a denial did not erase the report. A cold retry returned `kept` with the same deadline of 169 and no public indicator.                                                                                                                                            |
| Slow sender                      | Before the fix a sender 90 seconds behind still rendered text when the service had purged at 168 and learned a late read at 167. After the fix the sender's body, preview and stored payload were gone on reconnect. The reader retained its own copy until 335.                                                                                                                                                             |
| Reads reported in order 166, 167 | After purge at 168, the report at 166 set deadline 334. The later read could not extend it. Both browsers showed a deadline of 334 after restart. Neither a stale grant nor a restart revived the sender's copy.                                                                                                                                                                                                             |
| Reads reported in order 167, 166 | The first report set deadline 335. The earlier read shortened it to 334. Both browser stores applied the earlier time on a cold start, with no service payload, delivery or indicator restored.                                                                                                                                                                                                                              |
| In-time report and new link      | The read at 167 reached the service before 168. The sender learned 335 in time. A new browser linked at 169 imported the read-based deadline. Opening it at 170 did not change the deadline. All three clients and service access expired at 335.                                                                                                                                                                            |

## Limits

These tests control the delivery order and time explicitly. The synthetic roles named for phones also run in browser profiles. They establish no native network, physical device, desktop Safari, protected storage, authorization or clock authenticity result. The SQL fixture uses a single message in each case. The standard tests exercise two outstanding reports and separate replies. A fully rolled-back store, a disconnected device that missed a read and a service restored without the last commit remain separate risks. See the [backup experiment](../postgres/recovery.md). Keep #19 open.
