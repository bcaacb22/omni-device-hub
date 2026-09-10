// RealOmni GCP product policy: the control plane manages only GCP ReDroid devices.
// Legacy DuoPlus / LDPlayer / physical-computer records are retained as retired history.

export const OPERATIONAL_PROVIDER = 'redroid';
export const LEGACY_PROVIDERS = ['duoplus', 'ldplayer', 'physical'];
export const LEGACY_PROVIDER_SET = new Set(LEGACY_PROVIDERS);

export const PILOT_CONTAINER = process.env.OMNI_CONTAINER || 'omni-device-1';

export const WORKER = {
  name: process.env.OMNI_WORKER_NAME || 'omni-android-worker-1',
  address: process.env.OMNI_WORKER_ADDRESS || '34.26.65.147',
  dataPath: process.env.OMNI_REDROID_DATA_PATH || '/srv/redroid/device-1',
  tunnelSerial: process.env.OMNI_WORKER_ADB_SERIAL || '127.0.0.1:5557'
};

// Every worker-local ADB endpoint the Hub should connect to. Additional ReDroid
// devices belong here (for example device 2 on the lockdown-safe bridge at 5558).
export const DEFAULT_ADB_ENDPOINTS = (process.env.OMNI_ADB_ENDPOINTS || '127.0.0.1:5556,127.0.0.1:5555,127.0.0.1:5557,127.0.0.1:5558,127.0.0.1:5561')
  .split(',')
  .map(value => value.trim())
  .filter(Boolean);

export const WORKER_SERIALS = new Set(DEFAULT_ADB_ENDPOINTS);

// Device 1 has three transport aliases: its lockdown-safe bridge, the container's
// published adbd port, and the Windows SSH tunnel. They must collapse to one
// inventory identity. Other worker endpoints are separate devices and must never
// be folded into this alias group.
export const PILOT_ADB_ENDPOINTS = (process.env.OMNI_PILOT_ADB_ALIASES || '127.0.0.1:5556,127.0.0.1:5555,127.0.0.1:5557')
  .split(',')
  .map(value => value.trim())
  .filter(Boolean);
export const PILOT_SERIALS = new Set(PILOT_ADB_ENDPOINTS);

const DEVICE_RUNTIME_MAP = new Map(
  (process.env.OMNI_REDROID_DEVICE_MAP || '127.0.0.1:5558|omni-device-2|/srv/redroid/device-2')
    .split(';')
    .map(value => value.trim())
    .filter(Boolean)
    .map(entry => {
      const [serial, container, dataPath] = entry.split('|').map(value => value?.trim());
      return [serial, { container: container || null, dataPath: dataPath || null }];
    })
    .filter(([serial]) => Boolean(serial))
);

export function isEmulatorSerial(serial) {
  return /^emulator-\d+$/i.test(String(serial || '').trim());
}

export function isLegacyProvider(provider) {
  return LEGACY_PROVIDER_SET.has(String(provider || '').trim());
}

export function isRetiredDevice(device) {
  if (!device) return false;
  return device.status === 'retired' || isLegacyProvider(device.provider);
}

export function isWorkerSerial(serial) {
  return WORKER_SERIALS.has(String(serial || '').trim());
}

export function isPilotSerial(serial) {
  const value = String(serial || '').trim();
  return value === WORKER.tunnelSerial || PILOT_SERIALS.has(value);
}

export function runtimeForSerial(serial) {
  const value = String(serial || '').trim();
  if (isPilotSerial(value)) return { container: PILOT_CONTAINER, dataPath: WORKER.dataPath };
  return DEVICE_RUNTIME_MAP.get(value) || { container: null, dataPath: null };
}

export function classifyAdbDevice(device) {
  const serial = String(device?.serial || '').trim();
  if (!serial || isEmulatorSerial(serial)) return null;
  const details = device.details || {};
  const fingerprint = `${details.product || ''} ${details.model || ''} ${details.device || ''}`.toLowerCase();
  if (fingerprint.includes('redroid')) return OPERATIONAL_PROVIDER;
  // Identity-spoofed vessels deliberately do NOT announce redroid -- that is the
  // whole point of the ARM Pixel 6 build, which reports oriole/Pixel 6. Falling
  // back to the fingerprint alone would make a correctly disguised phone
  // unenrollable. Trust the transport instead: ADB endpoints are configured by the
  // operator and reached over worker loopback or an SSH tunnel, never discovered.
  if (isWorkerSerial(serial)) return OPERATIONAL_PROVIDER;
  return null;
}

export function acceptLiveAdbDevice(device, registeredSerials = []) {
  const serial = String(device?.serial || '').trim();
  if (!serial || device?.state !== 'device' || isEmulatorSerial(serial) || !isWorkerSerial(serial)) return false;
  const registered = new Set((registeredSerials || []).map(value => String(value || '').trim()).filter(Boolean));
  if (registered.has(serial)) return true;
  if (isWorkerSerial(serial) && [...registered].some(value => isWorkerSerial(value))) return true;
  return classifyAdbDevice(device) === OPERATIONAL_PROVIDER;
}

export function preferredWorkerDevice(devices) {
  const aliases = (devices || []).filter(device => isPilotSerial(device.serial));
  const others = (devices || []).filter(device => !isPilotSerial(device.serial));
  if (!aliases.length) return devices || [];
  const preferred = PILOT_ADB_ENDPOINTS
    .map(serial => aliases.find(device => device.serial === serial))
    .find(Boolean);
  return preferred ? [preferred, ...others] : [...aliases, ...others];
}
