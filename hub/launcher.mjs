import { spawn } from 'node:child_process';

const root = new URL('.', import.meta.url).pathname.replace(/^\//, '');
const hub = { url: 'http://127.0.0.1:3036/api/ping', file: 'node', args: ['server.mjs'], cwd: root };
async function online(url) { try { return (await fetch(url, { signal: AbortSignal.timeout(1500) })).ok; } catch { return false; } }
function start(service) { const process = spawn(service.file, service.args, { cwd: service.cwd, detached: true, stdio: 'ignore', windowsHide: true, env: { ...globalThis.process.env } }); process.unref(); }
if (!(await online(hub.url))) start(hub);
for (let attempt = 0; attempt < 30 && !(await online(hub.url)); attempt++) await new Promise(resolve => setTimeout(resolve, 500));
if (!(await online(hub.url))) throw new Error('Omni Device Hub did not start.');
const browser = spawn('cmd.exe', ['/c', 'start', '', 'http://127.0.0.1:3036'], { detached: true, stdio: 'ignore', windowsHide: true }); browser.unref();
