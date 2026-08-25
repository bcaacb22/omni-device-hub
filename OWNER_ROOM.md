# RealOmni Owner Room

The Owner Room is a separately authenticated private laboratory at:

`https://realomni.deadbread.space/owner/`

It is intentionally absent from the normal RealOmni navigation. Knowing the URL is not authorization: the public gateway login and a separate Owner Room login are both required.

## What it controls

- Home-PC connectors and LDPlayer devices
- Bounded LDPlayer actions: discover, screenshot, wake, Home, Back, and confirmed reboot
- Named, expiring emergency access
- Owner Room connector jobs and audit history

It does not add LDPlayer to the production ReDroid fleet, assignments, capacity counts, launch gate, or ordinary operator APIs. If the home PC is offline, production RealOmni continues normally.

## Security model

- Owner identities, sessions, connectors, jobs, and audit events live in a separate SQLite database: `/var/lib/omni-owner-room/owner-room.db`.
- Passwords use salted scrypt hashes. Raw passwords are never stored.
- Browser sessions are short-lived, HttpOnly, Secure, SameSite=Strict cookies.
- Mutations also require a per-session CSRF token.
- Login attempts are rate-limited.
- Connector tokens are 256-bit values, stored only as SHA-256 hashes by Omni, and shown once.
- The home connector dials outward over HTTPS. No LDPlayer or ADB port is opened to the Internet.
- Raw ADB shell and arbitrary commands are not supported.
- Every privileged action records its named actor.

Cloudflare Access should later protect a dedicated `owner.realomni.deadbread.space` self-hosted application as a second outer identity layer. That requires a fresh Cloudflare API token. The application-level Owner Room security described above is already independent of that follow-up.

## Initial owner login

`scripts/deploy-owner-room.ps1` creates a random 28-character owner password, installs only its scrypt bootstrap hash on GCP, and writes the plaintext once to:

`C:\Users\ogt\RealOmni\.tmp\realomni-owner-room-credentials.txt`

Move it into a password manager, verify login, and securely remove the note.

## Pair the home PC

1. Enter the Owner Room with the owner identity.
2. Open **Connector setup** and create a connector such as `Tim Home PC`.
3. Copy the connector token when shown. It cannot be retrieved later.
4. On the home PC, run PowerShell from the repository:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File `
  "C:\Users\ogt\RealOmni\omni-device-hub\scripts\home\install-owner-connector.ps1" `
  -Server "https://realomni.deadbread.space" `
  -Token "PASTE_ONE_TIME_CONNECTOR_TOKEN"
```

The installer stores its config under `%LOCALAPPDATA%\RealOmni\OwnerConnector`, restricts the config ACL to the current Windows user, and registers the scheduled task `RealOmni Owner Home Connector` at logon.

LDPlayer must have local ADB enabled and appear in `adb devices -l`. The connector reports only locally connected devices and accepts commands only for a serial it can currently verify.

## Emergency access

1. In **Emergency Access**, enter the person's name and a unique username.
2. Choose the shortest useful expiry: 1, 4, 12, 24, or 72 hours.
3. Grant only the capabilities they need.
4. Create access and copy the one-time password to a secure channel.
5. Revoke the identity as soon as the incident is over. Revocation immediately deletes its sessions.

Never share the owner credential. An emergency identity remains individually attributable in the Owner Room audit log.

## Recovery

- Lost owner password: generate a new bootstrap deliberately, stop the Hub, rotate the owner credential in the separate Owner Room database, and restart. Do not disable the gateway.
- Lost connector token: revoke the connector and pair a replacement. Tokens cannot be recovered.
- Home connector offline: confirm the Windows scheduled task, Node, ADB, and LDPlayer local ADB setting. Production ReDroid is unaffected.
- Suspicious access: revoke all emergency identities and connectors, rotate the owner password, then inspect `/var/lib/omni-owner-room/owner-room.db` audit records through the Owner Room UI.

