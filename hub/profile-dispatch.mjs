// Profile discharge dispatch: decides HOW a registered account profile is
// chambered into an execution slot, and builds the exact profile-worker payload.
//
// Two enforcement models exist and they are not interchangeable:
//
//   canary (x86 ReDroid slots 25/27): egress is bound INSIDE Android by Super
//     Proxy as an always-on VPN. The worker drives switch-duoplus-profile-canary.sh.
//
//   arm (host-enforcer vessels, e.g. omni-phone-a11): egress is bound OUTSIDE
//     the app by the host-side egress enforcer sharing the vessel's network
//     namespace, with host-guard nftables default-deny. The worker drives
//     switch-duoplus-profile-arm.sh. The enforcer needs upstream credentials, so
//     the ARM payload carries proxyUser/proxyPass, opened at the moment of use
//     exactly like checkProxy does. Credentials travel over the root-owned
//     0660 unix socket and into the switch script via environment, never argv.
//
// Vessel identity is configuration, never a hardcoded device id: a device is an
// ARM vessel iff its ADB serial appears in the vessel-readiness map
// (OMNI_VESSEL_READINESS), which already resolves serial -> phone name.

export const CANARY_DEVICE_IDS = [25, 27];

export const CANARY_FIELDS = [
  'profile', 'extractDir', 'proxyId', 'proxyHost', 'proxyPort',
  'proxyProtocol', 'expectedExitIp', 'tiktokVersionCode', 'deviceId'
];

export const ARM_FIELDS = [
  ...CANARY_FIELDS, 'vessel', 'adbSerial', 'proxyUser', 'proxyPass'
];

const VESSEL_PATTERN = /^omni-phone-[a-z0-9_-]{1,48}$/;
const SERIAL_PATTERN = /^[A-Za-z0-9._:-]{6,64}$/;
const IPV4_PATTERN = /^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/;

function assertExitIp(value) {
  if (!IPV4_PATTERN.test(String(value || ''))) {
    throw new Error('The preferred proxy has no verified exit IP.');
  }
}

// vesselEntry: { target, phone } from the readiness map, or null when the serial
// is not an ARM vessel. proxySecret: the plaintext proxy password (may be '').
export function buildProfileWorkerPayload({ profile, device, proxy, vesselEntry = null, proxySecret = '' }) {
  const tiktokVersionCode = Number(profile?.metadata?.tiktokVersionCode);
  if (!Number.isInteger(tiktokVersionCode) || tiktokVersionCode <= 0) {
    throw new Error(`${profile?.sourceLabel || 'The profile'} is missing its verified TikTok package version.`);
  }
  const base = {
    profile: profile.sourceLabel,
    extractDir: profile.extractDir,
    proxyId: proxy.id,
    proxyHost: proxy.host,
    proxyPort: proxy.port,
    proxyProtocol: proxy.protocol === 'socks5' ? 'socks5' : 'http',
    expectedExitIp: proxy.verifiedExitIp,
    tiktokVersionCode,
    deviceId: device.id
  };

  if (vesselEntry) {
    const vessel = vesselEntry.phone;
    const adbSerial = device.adbSerial || device.adb_serial;
    if (!VESSEL_PATTERN.test(String(vessel || ''))) {
      throw new Error(`Vessel name ${vessel || '(none)'} is not a valid ARM phone identity.`);
    }
    if (!SERIAL_PATTERN.test(String(adbSerial || ''))) {
      throw new Error(`Device ${device.id} has no usable ADB serial for vessel discharge.`);
    }
    assertExitIp(base.expectedExitIp);
    return {
      schema: 'arm',
      payload: { ...base, vessel, adbSerial, proxyUser: proxy.username || '', proxyPass: String(proxySecret || '') }
    };
  }

  if (!CANARY_DEVICE_IDS.includes(Number(device.id))) {
    throw new Error('Profile discharge requires an ARM vessel (vessel-readiness map) or ReDroid execution slots 25 and 27.');
  }
  assertExitIp(base.expectedExitIp);
  return { schema: 'canary', payload: base };
}
