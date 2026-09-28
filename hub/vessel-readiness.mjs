// Vessel readiness transport: run the ARM host's readiness switch (omni-ready.sh)
// for host-enforcer vessels and return its binary verdict.
//
// The switch itself lives on the vessel host (worker-2 / us-east4 worker) and is
// authoritative for everything ADB cannot see: the nft host guard, the enforcer
// container attachment, the in-phone gost policy chains, and the observed exit
// IP. The hub reaches it over SSH with a dedicated key whose authorized_keys
// entry forces a single-purpose wrapper command — no shell, no forwarding, no
// exposed ports. Fail-closed: a missing verdict, an unparsable verdict, or a
// transport failure are all "not ready".
//
// Configuration (operator-owned, never committed):
//   OMNI_VESSEL_READINESS  "<adb-serial>|<ssh-target>|<phone-name>[;...]"
//   OMNI_VESSEL_GATE_SSH_KEY  path to the restricted private key on the hub host

import { spawn } from 'node:child_process';

const PHONE_PATTERN = /^omni-phone-[a-z0-9_-]{1,48}$/;
const REASON_PATTERN = /^[a-z0-9_]{1,64}$/;

export function parseReadinessMap(spec) {
  const map = new Map();
  for (const entry of String(spec || '').split(';')) {
    const parts = entry.split('|').map(value => value.trim());
    if (parts.length !== 3) continue;
    const [serial, target, phone] = parts;
    if (!serial || !/^[\w.-]+(@[\w.-]+)?$/.test(target)) continue;
    if (!PHONE_PATTERN.test(phone)) continue;
    map.set(serial, { target, phone });
  }
  return map;
}

// The switch prints exactly one verdict line. Anything else is no-go: a partial
// answer, extra prose, or a reason with unexpected characters never becomes "ready".
export function parseReadinessOutput(stdout) {
  const lines = String(stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const verdict = lines.find(line => line.startsWith('OMNI_READY='));
  if (!verdict) return { ready: false, reason: 'readiness_unparsable' };
  if (verdict === 'OMNI_READY=1') return { ready: true, reason: null };
  const match = verdict.match(/^OMNI_READY=0 reason=([a-z0-9_]{1,64})$/);
  return { ready: false, reason: match ? match[1] : 'readiness_unparsable' };
}

function runSshCommand({ keyPath, target, command, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const args = [
      '-i', keyPath,
      '-o', 'BatchMode=yes',
      '-o', 'StrictHostKeyChecking=yes',
      '-o', 'ConnectTimeout=10',
      '-o', 'ServerAliveInterval=5',
      '-o', 'ServerAliveCountMax=2',
      target, command
    ];
    const child = spawn('ssh', args, { windowsHide: true });
    const stdout = [];
    const stderr = [];
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error('readiness_ssh_timeout'));
    }, timeoutMs);
    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.on('data', chunk => stderr.push(chunk));
    child.on('error', error => finish(error));
    child.on('close', code => {
      finish(null, { code, stdout: Buffer.concat(stdout).toString('utf8') });
    });
  });
}

export function createVesselReadiness({
  spec = process.env.OMNI_VESSEL_READINESS || '',
  keyPath = process.env.OMNI_VESSEL_GATE_SSH_KEY || null,
  timeoutMs = 120000,
  runSsh = runSshCommand
} = {}) {
  const map = parseReadinessMap(spec);

  // { applicable, ready, reason }. applicable=false means this vessel has no
  // host-side readiness switch configured (x86 pilot path) and the caller's
  // existing gates stand alone. applicable=true always carries a real verdict
  // or a fail-closed transport reason.
  async function check(serial) {
    const entry = map.get(String(serial || '').trim());
    if (!entry) return { applicable: false, ready: false, reason: null };
    if (!keyPath) return { applicable: true, ready: false, reason: 'readiness_key_missing' };
    if (!PHONE_PATTERN.test(entry.phone)) {
      return { applicable: true, ready: false, reason: 'readiness_config_invalid' };
    }
    try {
      const { code, stdout } = await runSsh({
        keyPath, target: entry.target,
        command: `omni-ready ${entry.phone}`, timeoutMs
      });
      const parsed = parseReadinessOutput(stdout);
      if (code === 0 && parsed.ready) return { applicable: true, ready: true, reason: null };
      return {
        applicable: true, ready: false,
        reason: parsed.ready ? `readiness_exit_${code}` : (parsed.reason || `readiness_exit_${code}`)
      };
    } catch {
      // Transport failure (host down, tunnel broken, timeout) is never a pass.
      return { applicable: true, ready: false, reason: 'readiness_transport_failed' };
    }
  }

  return { check, has: serial => map.has(String(serial || '').trim()), map };
}

export { REASON_PATTERN };
