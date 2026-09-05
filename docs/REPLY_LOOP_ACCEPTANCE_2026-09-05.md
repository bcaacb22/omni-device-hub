# TikTok Reply Loop Acceptance Record — 2026-09-05

This record closes the "first production vertical" gap: an operator-approved reply, sent from Omni through the real TikTok app on a ReDroid device, verified in TikTok's own message database, and persisted in Omni. Before this session the reply executor had never run (zero action receipts).

## Result

| Item | Value |
|---|---|
| Action receipt | `177584ad-ea53-4e3d-8d62-cc8396e237cc`, approved → succeeded |
| Thread | catturd_officiall → shuttheflopup (both our own accounts; no external recipient) |
| Binding | assignment 37: account 29 (`tiktok/catturd`, profile A11) → device 25 (`omni-device-2`, Android 12, TikTok 42.4.3) → proxy 15 (verified exit `9.142.30.88`) |
| Gate | proxy re-checked and Android safety re-inspected by the server before execution; `READY` |
| Execution time | 50 seconds from approval to verified |
| Verification | `native-tiktok-im-db`: outbound message `4670067b-…` found in TikTok's IM database, sent 03:31:45Z |
| Omni persistence | `platform_messages` row, direction outbound, source `native-redroid` |
| Device after | launcher; lockdown `1`; assignment 37 still `READY` |
| Deployed commit | `0ceb83d` on `feat/tiktok-follower-discovery`, fast-forwarded to `main` |
| Backups before deploys | `state-20260905T032649Z`, `state-20260905T032937Z` |

Two earlier receipts for the same thread are recorded as `failed`; they were the discovery of the defects below and sent nothing.

## Defects found and fixed in the executor (all in `scripts/worker/omni-tiktok-native.py`)

1. **Wrong navigation.** The chat route typed the recipient into the Inbox header search, which is TikTok's global video search. Replaced with: launcher → profile deep link → the profile's **Message** control → composer, with the recipient verified in the thread header before returning.
2. **Friend "wave" control.** Mutual-follow profiles show "Send a 👋" instead of "Message"; tapping it sends a wave. The route now refuses it and opens the existing thread from the Inbox list, failing closed if the thread is not listed. One wave was sent to shuttheflopup while this was being discovered (our own account).
3. **Screen-time lock.** The profile's own in-app daily screen-time page (passcode printed on screen, in-app keypad) blocked everything; it is now cleared by tapping the displayed passcode.
4. **Promo sheets.** One-time sticker/avatar bottom sheets covered the composer; dismissed through the sheet's Close control (its confirm button sits under the navigation bar).
5. **Swallowed deep links.** A windowless link-handler activity left in front made TikTok ignore further links; retries now force-stop the app first.
6. **Unquoted message text.** Message bodies were passed unquoted to the device shell, so parentheses broke `input text` after the thread was open. Quoted now.
7. **Transient device errors.** UI dumps and activity launches retry transient failures.

## Device changes made to reach a stable proof

- **Android 15 canary (device 27) is not suitable for capture-based automation.** Its surfaceflinger aborts in the screen-capture path (`renderScreenImpl` → `createScreenCaptureOutput`, Skia texture) whenever a video layer is on screen, restarting Android's userspace. Reproduced under the default (threaded Skia) and under `debug.renderengine.backend=skiagl`; with no captures it runs indefinitely. Android 12 devices show zero such aborts. See `REDROID15_RENDERER_NOTES.md` in Sol's package for the ranked candidates; none of the runtime flags fix this.
- **Profile A11 (catturd) moved from device 27 to device 25.** Its TikTok build (42.4.3) keeps a plaintext IM database, which native inbox reading and send verification require. TikTok 45.3.2 (profiles A2, A5) keeps an encrypted IM database, so those profiles cannot be verified natively on any device.
- **Profile A5 was loaded on device 25 first** (TikTok card4life38 + Instagram meetspeedyy sessions) and then displaced by A11 for this proof; it remains validated and can be loaded again.
- **Super Proxy edit fixed for Android 12** (`edit-visible-superproxy.sh`, `switch-duoplus-profile-canary.sh`): the old select-all key combination does not exist below Android 13, so edits appended text and silently failed while reporting success; the free edition also shows an ad after Stop, and the VPN guard restarts the old profile unless paused. The edit now clears with end-of-line backspacing, verifies the saved endpoint, and is skipped when the visible profile already matches.
- Account 40 `meetspeedyy` (Instagram) imported from Sol's file with credentials.

## Boundaries that remain

- Proven on one thread between our own accounts on device 25. Not yet exercised against an external recipient.
- Device 27 keeps its VPN lockdown and profile data but has no active assignment; do not run capture-based automation on it until the renderer is fixed at the image level.
- One DuoPlus profile carries a TikTok and an Instagram account, but Omni assignments bind one account per device and proxy, so the Instagram account of a loaded profile cannot get its own assignment without a conflict override. Needs a model decision.
- Device 25's uiautomator was intermittently empty while the feed autoplayed; the routes avoid the feed.
