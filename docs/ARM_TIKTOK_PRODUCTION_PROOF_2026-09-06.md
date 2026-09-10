# ARM TikTok production proof — 2026-09-06

Phone `omni-phone-a11` on `omni-android-worker-2` (n4a-standard-4, ARM64 Axion, us-east1-b).
Gate: `omni-ready.sh omni-phone-a11` → **OMNI_READY=1**.

## The decisive evidence: TikTok geolocated the device itself

TikTok's own sign-in screen rendered:

> "By continuing with an account located in **Canada**, you agree to our Terms of Service..."

That is TikTok's servers placing the device, not our assertion.

| | Value | Verdict |
|---|---|---|
| TikTok's own verdict | account located in **Canada** | matches proxy |
| Proxy `82.23.103.150` | Canada / Ontario / Toronto / **Rogers Communications** / `proxy:false` `hosting:false` | residential consumer line |
| Real host `35.237.99.252` | US / South Carolina / **Google Cloud us-east1** / `hosting:true` | never seen by TikTok |

A leak of even one byte would have produced a United States banner and a `hosting:true` datacenter IP.

## Measured

```
OMNI_READY=1
android_exit_ip = 82.23.103.150      <- assigned proxy
host_real_ip    = 35.237.99.252      <- never egressed
quic_udp443     = BLOCKED            <- QUIC cannot bypass the TCP redirect
ipv6            = BLOCKED            <- no unproxied v6 path
```

Device identity presented:
```
model=Pixel 6  hw=oriole  tags=release-keys  serial=f9662a2d
fingerprint=google/oriole_beta/oriole:15/AP31.240617.015/12207491:user/release-keys
```

App: `com.zhiliaoapp.musically` **42.4.3**, `primaryCpuAbi=arm64-v8a`, launched and rendering
its real sign-in UI (`I18nSignUpActivity`); its CDN/API traffic (Akamai, Fastly, Meta) and all
159 DNS queries were observed transiting the proxy in the enforcer log.

## APK provenance (do not substitute)

`/srv/redroid/apks/tiktok-42.4.3-arm64.apk`, sha256
`3b46273417fd2473cfe84d98ba46bdca075f4ceb2fd806f9113ec6ca072e6023`, a SINGLE universal apk
(no ABI splits), extracted from **DuoPlus A1's own installed package** (phone Qg56Y) — the exact
binary the live accounts already run. Source of record: `omni-arm-lab:/home/ogt/2024204030/`.

**Must stay on 42.4.3 (versionCode 2024204030).** Its IM database is plaintext, which is what the
proven native reply-loop verification reads. TikTok 45.x encrypts that database and kills native
verification. "Update to latest" silently breaks the working reply loop.

**x86 APKs cannot be reused on ARM**: they are split APKs whose native code ships only in
`split_config.x86_64.apk`, and the base manifest hard-requires the matching ABI split
(`INSTALL_FAILED_MISSING_SPLIT`).

## Scope — what this does NOT prove

- No account is logged in. This proves the vessel, its identity, its egress and the app.
- Instagram on ARM is still blocked: **no arm64 Instagram APK exists on any of our hosts.**
- Screenshot artifact: `tmp/tiktok-proof.png` (not committed).
