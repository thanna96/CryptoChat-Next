# Local expiry across suspension and restart

[Client check #39](https://github.com/thanna96/CryptoChat-Next/issues/39) · [Expiry #19](https://github.com/thanna96/CryptoChat-Next/issues/19) · [Tracker #27](https://github.com/thanna96/CryptoChat-Next/issues/27) · [Decisions](../../docs/decisions.md) · [PostgreSQL round trip](postgres.md)

**Local checks passed. Keep #19 open.** The [runner](run.mjs) exercises one invented message at a time in disposable stores. The [same expiry rules](policy.js) run in a browser and in JavaScriptCore inside a Swift simulator app. The demo, messaging SDKs and service database are independent of this experiment. The fixtures contain readable text. Never use these stores for real messages.

## Reproduce

Start at the repository root with Node.js 24.18.1 and npm 11.16.0. The simulator commands require an Apple silicon Mac, Xcode and a compatible iPhone 17 simulator runtime.

```sh
npm ci --ignore-scripts --engine-strict --no-audit --no-fund
npm exec --no -- playwright install chromium webkit
node proofs/client-expiry/run.mjs chromium
node proofs/client-expiry/run.mjs webkit
node proofs/client-expiry/tab.mjs
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer node proofs/client-expiry/run.mjs simulator
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer node proofs/client-expiry/safari.mjs
```

[Playwright](browser.mjs) intercepts fixture requests locally and blocks other routes. It reopens the same temporary profile between cold starts. [The simulator driver](simulator.mjs) compiles for the simulator alone, creates a fresh device and installs the [probe](Probe.swift) and a blank foreground app. No account, signing identity, permissions or network service are needed. Each command removes its temporary resources on normal exit. If interrupted, check for leftovers from that run only. Keep simulator logs and profiles local.

## What happened on 16 December 2026 UTC

Tested on macOS 27.3 with Playwright 1.66.0, Xcode 27.2 (27B52) and Swift 6.4.2. Three background or navigation checks covered an unexpired recipient view, a known deadline and a shorter deadline supplied during inactivity. The body and preview had to be blank on return before the first storage check.

| Client and store                                                | Observed lifecycle                                                                                                                                                                                             | Decision                                                                                                          |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Chromium 160.0.8195.19, persistent IndexedDB                    | Navigating away froze the document in the back-forward cache. The same document returned with trusted hidden, freeze, resume and visible events.                                                               | Passed cache and tab checks below. Eviction and long suspension remain unverified.                                |
| Playwright WebKit 27.2, persistent IndexedDB                    | Trusted pagehide and pageshow events. Back navigation created a fresh document each time.                                                                                                                      | Passed reload. A preserved sleeping tab and desktop Safari remain unverified.                                     |
| Safari on an iPhone 17 simulator, iOS 27.2, IndexedDB           | Trusted visibility changes returned to one preserved document after a short switch to another app.                                                                                                             | Passed the four return checks below. OS suspension unconfirmed.                                                   |
| iOS 27.2 (24B8117) on an iPhone 17 simulator, application files | UIKit reported inactive and background. RunningBoard logged task suspension for the launched process and a suspended state before the clock advanced. The same process returned through foreground and active. | Passed simulator suspension. Require physical iPhone evidence, including app-switcher snapshots and process loss. |

A separate forced pause crossed a shorter deadline. A modal dialog stopped an already ticking JavaScript interval in both engines. The [page](page.js) explicitly hides both fields before the dialog and rechecks on dismissal. On the simulator the driver verified the probe's executable, sent `SIGSTOP`, checked the stopped process state and continued it with `SIGCONT`. These controls are distinct from the lifecycle observations above.

The [separate tab check](tab.mjs) starts the Playwright-installed Chromium directly in silent headless mode with a disposable profile and a loopback server. Four real switches to a second tab produced trusted hidden and visible transitions in the original document. The foreground tab sampled the hidden one twice, 250 ms apart. Text and preview were blank and its animation frame counter did not advance between samples. The same document restored an unexpired copy, removed it at the known deadline, then removed a second copy on learning an earlier read. Each return checked the actual IndexedDB row. All four switches passed in three successive runs. This shows a pause in rendering, with no claim of process suspension.

In the ordinary Playwright driver a tab switch left the original document visible and focused in both engines. To test a return without `pageshow`, the browser driver temporarily overrides document visibility and focus and dispatches untrusted events. Both engines restored unexpired text and preview on visibility alone, visibility followed by focus, and focus alone. The first visible recipient read started expiry once. Both fields stayed blank across a known deadline and a shorter deadline learned on return. These controls exercise callbacks in a running page. Switching tabs within WebKit and a suspended WebKit content process remain unverified. The simulator Safari check below switches apps.

Chromium, Playwright WebKit and the iOS simulator passed the offline deletion and cold reconnect cases, including receipt of another message during reconnect.

### A preserved document in iOS simulator Safari

[Issue #60](https://github.com/thanna96/CryptoChat-Next/issues/60) tests putting **Safari itself** in the background. The [simulator driver](safari.mjs) creates a fresh iPhone 17 simulator, runs a loopback fixture in Safari, then brings the blank cover app to the foreground four times. It waits four seconds on each return path and samples a separate three-second RunningBoard log window. The command shuts down and deletes only the device it created. A readiness script may restart the disposable Safari instance once **before** opening the expiry page. No failed scenario is retried.

The [observer](safari.js) never dispatches a lifecycle event or calls the expiry policy. The driver requires one Safari process, one random in-memory document identifier, trusted hidden and visible events and no page navigation. The fixture withholds the clock response until the visible page has reported empty body and preview and the expected **previous** IndexedDB copy. After the real page reconciles, the [checks](safari-observations.mjs) require the correct text, preview, deadline and stored row. An expired case also requires a retirement marker for that ID and no nonempty label observed during the return. This distinguishes deletion by the policy from losing storage in the background.

| Return | Controlled time | Expected result                                                                                                 |
| ------ | --------------: | --------------------------------------------------------------------------------------------------------------- |
| 1      |          604799 | The first copy, read at second 0, returns with its original deadline of 604800.                                 |
| 2      |          604800 | That copy is still on disk before sync. No text or preview appears. The policy removes the copy.                |
| 3      |          604801 | A new grant accepted at second 604800 and read locally at 604801 appears with deadline 1209601.                 |
| 4      |         1209600 | An earlier read at second 604800 arrives on return. The second copy expires immediately with both labels empty. |

Two runs at `270c001` on 16 December 2026 UTC each passed four returns on fresh iPhone 17 simulators running iOS 27.2 (24B8117) with Xcode 27.2, under the earlier 24-hour read window. Each return used a trusted focus event in the same document. In each run the sampled application state was active in the background twice and unconfirmed twice. One run with the seven-day read window on the same day also passed all four returns. Its sampled state was active in the background three times and unconfirmed once. No return established OS suspension.

An early observer ran before the final report and mistook a valid first render for stale text. Waiting for a separate blank sample fixed the measurement. A 15-second trial did not confirm OS suspension. In a separate 40-second trial Safari returned with a different process ID, which failed the preservation check. That trial needed a readiness restart. The short-window check cannot establish longer survival. Independent review also found that checking only the final empty store could miss a lost copy. The revised check inspects storage on both sides of the clock response.

These are trusted visibility changes in a preserved Safari document. They do not establish a suspended WebKit content process, intra-browser tab switching, desktop Safari, physical hardware, or what the compositor or app switcher captured.

## Clock and storage checks

The driver supplies integer seconds relative to service acceptance. It advances time without changing the host clock or sending another message. Each step compares actual DOM text or UIKit label values, emitted events and a fresh [IndexedDB inspection](store.js) or direct file read. Cold starts inspect the store before the app can modify it.

- **Idle deadlines.** The unread copy survived second 604799 and was absent at 604800 and 604801. A message first read at second 4 survived through 604803 and was gone at 604804 and 604805. The preview and body disappeared together. The payload row or file was deleted.
- **First display.** A list preview, obscured recipient view and sender view left the message unread. A visible recipient view on resume started expiry with indicators disabled. An enabled online control emitted both events. Equal and later reads, a repeated import, wrong message, unknown source, pre-acceptance and future timestamps could not reset the deadline.
- **Link and restore.** Import one second before a read deadline preserved it. An import at the unread cutoff failed. Restoring an elapsed copy, replaying a stale payload against a deletion marker and rolling the clock back all kept both fields empty. The browser also lost its IndexedDB database and web storage. After loss, a newer installation generation supplied by the driver rejected an old grant and a full stale snapshot.
- **Two reports on one reconnect.** After the hour-1 read and hour-169 deletion, a different unread message arrived during the cold reconnect. The original time was sent once whether the old copy had been removed offline or was first retired during reconnect. If the new message was also read, the report contained both IDs and their separate times. A later check emitted neither again. The browser and simulator first prepare the copy to render, then report all pending events together after checking visibility.
- **Disconnected copies.** A read at hour 167 received before hour 168 moved the deadline to hour 335. In a separate case the simulated service purged its unread copy at hour 168. Delivering the offline read to that empty store restored nothing. The reader kept the rest of its week and deleted its copy at hour 335. Its cached preference still allowed indicators when the account had turned them off. Reconnection emitted only expiry metadata. Re-enabling indicators emitted nothing retroactively.
- **Offline deletion before reconnect.** A recipient read at hour 1 and stayed offline. At hour 169 the body, preview and payload row were gone. A cold restart preserved the pending time on the deletion marker. At hour 170 the reader sent only the original expiry event, once. Relayed before hour 168, it kept the service's unread copy past the unread limit until hour 169. Relayed at hour 170, it immediately retired a companion's hour-4 read. A stale grant restored neither. Reconnecting for the first time after the local deadline also worked without an intervening deletion check. Restoring the pending marker at or beyond day 14 or under a new installation generation emitted nothing.
- **Earlier read.** A clean second store read at hour 167, then received the first store's hour-166 event after the unread cutoff. The deadline moved to hour 334. A copy read locally can still be shortened by a companion's earlier read. A later event could not extend it. Another case learned an already elapsed deadline on wake and showed neither field.

## Untrusted device time

The policy keeps a high-water mark of the latest local or service time it has seen. When the device clock is more than five minutes behind it and no service time is available, the copy is **held**: kept on disk, not rendered, unable to start a read. A service time releases it after checking deadlines. A read on a clock more than five minutes fast is reported at the service time of that sync. The [combined test](postgres.md#untrusted-device-time-and-lost-storage) reproduced the failures and records what a disconnected installation can still show. Automatic send retries follow [retry.js](retry.js) and the same mark. The [retry-window comparison](../postgres/expiry.md#retry-window-comparison) measures both options for the owner.

On 16 December 2026 UTC both standalone runs above passed again with the revised policy in Chromium and Playwright WebKit. The simulator probe and simulator Safari load the same [policy](policy.js) but were **not rerun** in this round. Desktop Safari and a physical iPhone remain unverified.

## What would stop adoption

A sleeping process can retain its last payload on disk. The tests observe deletion when the client runs again. They cannot establish punctual scheduling, physical erasure, journal or backup cleanup, crash consistency across files, or what a compositor captured. Stop if an expired label appears even briefly, an idle payload remains after reconciliation, or a restored record bypasses eligibility.

Each installation's deletion marker records the message ID and a cutoff 14 days after acceptance, the longest possible lifetime. An unsent read adds just its timestamp until synchronization. This standalone runner treats a sync step as successful delivery. The [combined browser and database test](postgres.md) separately drops requests and replies and checks the stored timestamps. At the first check at or beyond the cutoff, the client discards the marker and any pending time before it can send an event. The clock high-water mark, installation generation and preference remain.

Offline reads queue expiry metadata only. Disappearance can reveal approximate read time. A disconnected installation cannot know an earlier read until it receives it. A compromised endpoint can retain its own copy. The runner switches snapshots sequentially to model a service and linked installations. It supplies the clock, source labels, generation and preferences. A complete rollback without independent current state can hide a deletion. Require a trusted recovery check before showing restored history.

Keep these local stores out of production. These runs establish no authenticated events, protected history transfer, durable synchronization, concurrent-tab coordination or encrypted storage. The [messaging stack decision](../../docs/messaging-stacks.md) still applies. The tested Synapse retention configuration remains rejected. CoreCrypto requires separate evidence for selective deletion and recovery. Combine service, restore and real-device evidence in #19 before selecting a candidate. Keep #19 open.
