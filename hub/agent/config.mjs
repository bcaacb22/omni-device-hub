// Hermes-endpoint configuration for the Omni agent runtime (ADR 001 §3).
//
// The endpoint the agent speaks to is Thomas's Hermes chat-completions config,
// read at runtime. Nothing here is ever hardcoded, committed, logged, or
// exposed through an HTTP surface: base_url/model are private details, and the
// API key is resolved from the environment variable that config.yaml's
// model.key_env names. Persistence across restarts comes from re-reading the
// source on every boot — the Agnes failure mode (key living only in hub
// memory) is structurally impossible here.
//
// Resolution order (first hit wins):
//   1. OMNI_HERMES_CONFIG env var (explicit override path)
//   2. ~/.hermes/config.yaml (portable / Unix hosts, incl. the GCP worker)
//   3. %LOCALAPPDATA%/hermes/config.yaml (Windows worker)

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function candidateConfigPaths(env = process.env) {
  const paths = [];
  const explicit = String(env.OMNI_HERMES_CONFIG || '').trim();
  if (explicit) paths.push(explicit);
  // env-injectable home so tests can isolate from the real ~/.hermes.
  const home = String(env.USERPROFILE || env.HOME || '').trim() || homedir();
  paths.push(join(home, '.hermes', 'config.yaml'));
  const localAppData = String(env.LOCALAPPDATA || '').trim();
  if (localAppData) paths.push(join(localAppData, 'hermes', 'config.yaml'));
  return paths;
}

export function resolveHermesConfigPath(env = process.env) {
  for (const path of candidateConfigPaths(env)) {
    if (path && existsSync(path)) return path;
  }
  return null;
}

// Minimal targeted YAML reader: extracts the top-level `model:` block's scalar
// fields. The hub has no dependency manifest (plain node: builtins only), so
// this parses exactly the shape config.yaml is documented to have — a top-level
// mapping key followed by more-deeply-indented `key: value` lines — instead of
// pulling in a YAML library. Quoted scalars and trailing comments are handled;
// nested structures inside the block are ignored.
export function parseModelSection(yamlText) {
  const lines = String(yamlText || '').replace(/\r\n?/g, '\n').split('\n');
  const start = lines.findIndex(line => /^model:\s*(#.*)?$/.test(line));
  if (start === -1) return null;
  const fields = {};
  for (const line of lines.slice(start + 1)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (!/^\s/.test(line)) break; // left the model block
    const match = line.match(/^\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/);
    if (!match) continue;
    const [, key, rawValue] = match;
    if (!['base_url', 'default', 'api_mode', 'key_env', 'provider'].includes(key)) continue;
    let value = rawValue.trim();
    const commentCut = value.match(/^("([^"]*)"|'([^']*)')\s*(#.*)?$/);
    if (commentCut) value = commentCut[2] ?? commentCut[3] ?? '';
    else value = value.replace(/\s+#.*$/, '').trim();
    if (/^"([^"]*)"$/.test(value)) value = value.slice(1, -1);
    else if (/^'([^']*)'$/.test(value)) value = value.slice(1, -1);
    if (value) fields[key] = value;
  }
  return Object.keys(fields).length ? fields : null;
}

// Full endpoint resolution. The returned object is for in-process use only;
// `describe()` is the ONLY shape that may reach logs, the UI, or audit rows,
// and it deliberately carries no base_url, model name, or key material.
export function loadAgentEndpointConfig({ env = process.env, read = path => readFileSync(path, 'utf8') } = {}) {
  const path = resolveHermesConfigPath(env);
  if (!path) {
    return { configured: false, reason: 'no hermes config.yaml found', describe: () => ({ configured: false, state: 'not configured' }) };
  }
  let model;
  try { model = parseModelSection(read(path)); }
  catch { model = null; }
  if (!model?.base_url || !model?.default) {
    return { configured: false, reason: 'config.yaml has no usable model section', describe: () => ({ configured: false, state: 'not configured' }) };
  }
  const keyEnv = String(model.key_env || '').trim();
  const apiKey = keyEnv ? String(env[keyEnv] || '').trim() : '';
  if (!apiKey) {
    return { configured: false, reason: 'endpoint key env var is not set', describe: () => ({ configured: false, state: 'not configured' }) };
  }
  const baseUrl = model.base_url.replace(/\/+$/, '');
  const config = {
    configured: true,
    configPath: path,
    baseUrl,
    model: model.default,
    apiMode: model.api_mode || 'chat_completions',
    keyEnv,
    apiKey
  };
  // State descriptor: booleans and non-secret diagnostics only.
  config.describe = () => ({ configured: true, state: config.selfCheckState || 'ready', apiMode: config.apiMode });
  return config;
}

export function createEndpointCompleter(config, { fetchImpl = fetch, timeoutMs = 60000 } = {}) {
  return async function complete(messages) {
    if (!config?.configured) throw new Error('The agent endpoint is not configured.');
    const response = await fetchImpl(`${config.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${config.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: config.model, temperature: 0.15, messages }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await response.text();
    let data;
    try { data = JSON.parse(text); } catch { data = null; }
    if (!response.ok) {
      // Surface the endpoint's own error text; never echo request headers/key.
      const detail = data?.error?.message || data?.error || data?.message || `endpoint responded ${response.status}`;
      throw new Error(`The agent endpoint rejected the request (${String(detail).slice(0, 300)}).`);
    }
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw new Error('The agent endpoint returned no message content.');
    return content;
  };
}

// Startup self-check (ADR §3.4): one minimal chat-completions call. Failure is
// a degraded state, never a crash and never silent.
export async function endpointSelfCheck(complete, { timeoutMs = 20000 } = {}) {
  try {
    await Promise.race([
      complete([{ role: 'user', content: 'Reply with the single word: ready' }]),
      new Promise((_, reject) => setTimeout(() => reject(new Error('self-check timed out')), timeoutMs).unref?.())
    ]);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String(error?.message || error).slice(0, 300) };
  }
}
