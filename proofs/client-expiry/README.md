# Local expiry across suspension and restart

[Client check #39](https://github.com/thanna96/CryptoChat-Next/issues/39) · [Expiry #19](https://github.com/thanna96/CryptoChat-Next/issues/19) · [Tracker #27](https://github.com/thanna96/CryptoChat-Next/issues/27) · [Decisions](../../docs/decisions.md) · [PostgreSQL round trip](postgres.md)

**Local checks passed. Keep #19 open.** The [runner](run.mjs) exercises one invented message at a time in disposable stores. The [same expiry rules](policy.js) run in a browser and in JavaScriptCore inside a Swift simulator app. The demo, messaging SDKs and service database are independent of this experiment. The fixtures contain readable text. Never use these stores for real messages.

## Reproduce

Start at the repository root with Node.js 24.18.1 and npm 11.16.0. The native command requires an Apple silicon Mac, Xcode and a compatible iPhone 17 simulator runtime.

```sh
npm ci --ignore-scripts --engine-strict --no-audit --no-fund
npm exec --no -- playwright install chromium webkit
node proofs/client-expiry/run.mjs chromium
node proofs/client-expiry/run.mjs webkit
node proofs/client-expiry/tab.mjs
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer node proofs/client-expiry/run.mjs simulator
```

[Playwright](browser.mjs) intercepts fixture requests locally and blocks other routes. It reopens the same temporary profile between cold starts. [The simulator driver](simulator.mjs) compiles for the simulator alone, creates a fresh device and installs the [probe](Probe.swift) and a blank foreground app. No account, signing identity, permissions or network service are needed. Each command removes its temporary resources on normal exit. If interrupted, check for leftovers from that run only. Keep simulator logs and profiles local.

## What happened on 16 December 2026 UTC

Tested on macOS 27.3 with Playwright 1.66.0, Xcode 27.2 (27B52) and Swift 6.4.2. Three background or navigation checks covered an unexpired recipient view, a known deadline and a shorter deadline supplied during inactivity. The body and preview had to be blank on return before the first storage check.

| Client and store                                                | Observed lifecycle                                                                                                                                                                                             | Decision                                                                                                          |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Chromium 160.0.8195.19, persistent IndexedDB                    | Navigating away froze the document in the back-forward cache. The same document returned with trusted hidden, freeze, resume and visible events.                                                               | Passed cache and tab checks below. Eviction and long suspension remain unverified.                                |
| Playwright WebKit 27.2, persistent IndexedDB                    | Trusted pagehide and pageshow events. Back navigation created a fresh document each time.                                                                                                                      | Passed reload. A preserved sleeping tab and desktop Safari remain unverified.                                     |
| iOS 27.2 (24B8117) on an iPhone 17 simulator, application files | UIKit reported inactive and background. RunningBoard logged task suspension for the launched process and a suspended state before the clock advanced. The same process returned through foreground and active. | Passed simulator suspension. Require physical iPhone evidence, including app-switcher snapshots and process loss. |

A separate forced pause crossed a shorter deadline. A modal dialog stopped an already ticking JavaScript interval in both engines. The [page](page.js) explicitly hides both fields before the dialog and rechecks on dismissal. On the simulator the driver verified the probe's executable, sent `SIGSTOP`, checked the stopped process state and continued it with `SIGCONT`. These controls are distinct from the lifecycle observations above.

The [separate tab check](tab.mjs) starts the Playwright-installed Chromium directly in silent headless mode with a disposable profile and a loopback server. Four real switches to a second tab produced trusted hidden and visible transitions in the original document. The foreground tab sampled the hidden one twice, 250 ms apart. Text and preview were blank and its animation frame counter did not advance between samples. The same document restored an unexpired copy, removed it at the known deadline, then removed a second copy on learning an earlier read. Each return checked the actual IndexedDB row. All four switches passed in three successive runs. This shows a pause in rendering, with no claim of process suspension.

In the ordinary Playwright driver a tab switch left the original document visible and focused in both engines. To test a return without `pageshow`, the browser driver temporarily overrides document visibility and focus and dispatches untrusted events. Both engines restored unexpired text and preview on visibility alone, visibility followed by focus, and focus alone. The first visible recipient read started expiry once. Both fields stayed blank across a known deadline and a shorter deadline learned on return. These controls exercise callbacks in a running page. Genuine WebKit tab sleep remains unverified.

Chromium, Playwright WebKit and the iOS simulator passed the offline deletion and cold reconnect cases, including receipt of another message during reconnect.

## Clock and storage checks

The driver supplies integer seconds relative to service acceptance. It advances time without changing the host clock or sending another message. Each step compares actual DOM text or UIKit label values, emitted events and a fresh [IndexedDB inspection](store.js) or direct file read. Cold starts inspect the store before the app can modify it.

- **Idle deadlines.** The unread copy survived second 604799 and was absent at 604800 and 604801. A message first read at second 4 survived through 86403 and was gone at 86404 and 86405. The preview and body disappeared together. The payload row or file was deleted.
- **First display.** A list preview, obscured recipient view and sender view left the message unread. A visible recipient view on resume started expiry with indicators disabled. An enabled online control emitted both events. Equal and later reads, a repeated import, wrong message, unknown source, pre-acceptance and future timestamps could not reset the deadline.
- **Link and restore.** Import one second before a read deadline preserved it. An import at the unread cutoff failed. Restoring an elapsed copy, replaying a stale payload against a deletion marker and rolling the clock back all kept both fields empty. The browser also lost its IndexedDB database and web storage. After loss, a newer installation generation supplied by the driver rejected an old grant and a full stale snapshot.
- **Two reports on one reconnect.** After the hour-1 read and hour-25 deletion, a different unread message arrived during the cold reconnect. The original time was sent once whether the old copy had been removed offline or was first retired during reconnect. If the new message was also read, the report contained both IDs and their separate times. A later check emitted neither again. The browser and simulator first prepare the copy to render, then report all pending events together after checking visibility.
- **Disconnected copies.** A read at hour 167 received before hour 168 moved the deadline to hour 191. In a separate case the simulated service purged its unread copy at hour 168. Delivering the offline read to that empty store restored nothing. The reader kept its remaining 23 hours and deleted its copy at hour 191. Its cached preference still allowed indicators when the account had turned them off. Reconnection emitted only expiry metadata. Re-enabling indicators emitted nothing retroactively.
- **Offline deletion before reconnect.** A recipient read at hour 1 and stayed offline. At hour 25 the body, preview and payload row were gone. A cold restart preserved the pending time on the deletion marker. At hour 26 the reader sent only the original expiry event, once. Relaying it immediately retired both the service's unread copy and a companion's hour-4 read. A stale grant restored neither. Reconnecting for the first time after the local deadline also worked without an intervening deletion check. Restoring the pending marker at or beyond day eight or under a new installation generation emitted nothing.
- **Earlier read.** A clean second store read at hour 167, then received the first store's hour-166 event after the unread cutoff. The deadline moved to hour 190. A later event could not extend it. Another case learned an already elapsed deadline on wake and showed neither field.

## What would stop adoption

A sleeping process can retain its last payload on disk. The tests observe deletion when the client runs again. They cannot establish punctual scheduling, physical erasure, journal or backup cleanup, crash consistency across files, or what a compositor captured. Stop if an expired label appears even briefly, an idle payload remains after reconciliation, or a restored record bypasses eligibility.

Each installation's deletion marker records the message ID and a cutoff eight days after acceptance. An unsent read adds just its timestamp until synchronization. This standalone runner treats a sync step as successful delivery. The [combined browser and database test](postgres.md) separately drops requests and replies and checks the stored timestamps. At the first check at or beyond the cutoff, the client discards the marker and any pending time before it can send an event. The clock high-water mark, installation generation and preference remain.

Offline reads queue expiry metadata only. Disappearance can reveal approximate read time. A disconnected installation cannot know an earlier read until it receives it. A compromised endpoint can retain its own copy. The runner switches snapshots sequentially to model a service and linked installations. It supplies the clock, source labels, generation and preferences. A complete rollback without independent current state can hide a deletion. Require a trusted recovery check before showing restored history.

Keep these local stores out of production. These runs establish no authenticated events, protected history transfer, durable synchronization, concurrent-tab coordination or encrypted storage. The [messaging stack decision](../../docs/messaging-stacks.md) still applies. The tested Synapse retention configuration remains rejected. CoreCrypto requires separate evidence for selective deletion and recovery. Combine service, restore and real-device evidence in #19 before selecting a candidate.
