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

// Lockdown-safe bridge (5556), container adbd (5555), Windows SSH tunnel (5557).
export const DEFAULT_ADB_ENDPOINTS = (process.env.OMNI_ADB_ENDPOINTS || '127.0.0.1:5556,127.0.0.1:5555,127.0.0.1:5557')
  .split(',')
  .map(value => value.trim())
  .filter(Boolean);

export const WORKER_SERIALS = new Set(DEFAULT_ADB_ENDPOINTS);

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
  return value === WORKER.tunnelSerial || isWorkerSerial(value);
}

export function classifyAdbDevice(device) {
  const serial = String(device?.serial || '').trim();
  if (!serial || isEmulatorSerial(serial)) return null;
  const details = device.details || {};
  const fingerprint = `${details.product || ''} ${details.model || ''} ${details.device || ''}`.toLowerCase();
  if (fingerprint.includes('redroid')) return OPERATIONAL_PROVIDER;
  return null;
}

export function acceptLiveAdbDevice(device, registeredSerials = []) {
  const serial = String(device?.serial || '').trim();
  if (!serial || isEmulatorSerial(serial)) return false;
  const registered = new Set((registeredSerials || []).map(value => String(value || '').trim()).filter(Boolean));
  if (registered.has(serial)) return true;
  if (isWorkerSerial(serial) && [...registered].some(value => isWorkerSerial(value))) return true;
  return classifyAdbDevice(device) === OPERATIONAL_PROVIDER;
}

export function preferredWorkerDevice(devices) {
  const aliases = (devices || []).filter(device => isWorkerSerial(device.serial));
  const others = (devices || []).filter(device => !isWorkerSerial(device.serial));
  if (!aliases.length) return devices || [];
  const preferred = DEFAULT_ADB_ENDPOINTS
    .map(serial => aliases.find(device => device.serial === serial))
    .find(Boolean);
  return preferred ? [preferred, ...others] : [...aliases, ...others];
}
