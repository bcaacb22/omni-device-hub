// HTTP routing for /api/inventory/*.
//
// Transport-agnostic on purpose: handle() takes a plain request description and
// returns { status, body }. server.mjs adapts node:http to it, and the tests call it
// directly without opening a socket.

import { createRepository } from './repository.mjs';
import { createInventoryService } from './service.mjs';

const ROUTES = [
  ['GET', /^\/api\/inventory$/],
  ['POST', /^\/api\/inventory\/devices\/sync$/],
  ['POST', /^\/api\/inventory\/devices\/([^/]+)\/safety\/inspect$/],
  ['POST', /^\/api\/inventory\/devices\/([^/]+)\/apps\/([^/]+)\/launch$/],
  ['POST', /^\/api\/inventory\/proxies\/import$/],
  ['POST', /^\/api\/inventory\/accounts\/import$/],
  ['POST', /^\/api\/inventory\/assignments$/],
  ['DELETE', /^\/api\/inventory\/assignments\/([^/]+)$/],
  ['POST', /^\/api\/inventory\/proxies\/([^/]+)\/check$/]
];

export function createInventoryRouter({ db, liveDevices, inspectDeviceSafety, inspectDevicePackage, launchDeviceApp, checker, clock, actor = 'operator' }) {
  const repository = createRepository(db);
  const service = createInventoryService({
    repository, checker, clock, inspectDeviceSafety, inspectDevicePackage, launchDeviceApp
  });

  function fail(result) {
    const body = { error: result.error };
    if (result.conflicts) body.conflicts = result.conflicts;
    if (result.blockers) body.blockers = result.blockers;
    if (result.invalidRows) body.invalidRows = result.invalidRows;
    if (result.summary) body.summary = result.summary;
    return { status: result.status || 400, body };
  }

  const asId = value => {
    const id = Number(value);
    return Number.isInteger(id) && id > 0 ? id : null;
  };

  async function handle({ method, path, body = {}, actor: requestActor }) {
    const who = requestActor || actor;

    if (method === 'GET' && path === '/api/inventory') {
      return { status: 200, body: service.buildInventory() };
    }

    if (method === 'POST' && path === '/api/inventory/devices/sync') {
      // Live device data is supplied by the caller so sync stays deterministic and testable.
      const live = Array.isArray(body.adbDevices)
        ? {
            adbDevices: body.adbDevices,
            sources: { adb: true }
          }
        : await (liveDevices ? liveDevices() : { adbDevices: [], sources: { adb: false } });
      const summary = service.syncDevices({ ...live, actor: who });
      return { status: 200, body: { ok: true, summary, inventory: service.buildInventory() } };
    }

    const safetyMatch = path.match(/^\/api\/inventory\/devices\/([^/]+)\/safety\/inspect$/);
    if (method === 'POST' && safetyMatch) {
      const id = asId(safetyMatch[1]);
      if (!id) return { status: 400, body: { error: 'That device id is not valid.' } };
      const result = await service.inspectSafety(id, { actor: who });
      if (!result.ok) return fail(result);
      return { status: 200, body: { ok: true, safety: result.safety, device: result.device } };
    }

    const launchMatch = path.match(/^\/api\/inventory\/devices\/([^/]+)\/apps\/([^/]+)\/launch$/);
    if (method === 'POST' && launchMatch) {
      const id = asId(launchMatch[1]);
      if (!id) return { status: 400, body: { error: 'That device id is not valid.' } };
      const result = await service.launchApp(id, launchMatch[2], { actor: who });
      if (!result.ok) return fail(result);
      return {
        status: 200,
        body: {
          ok: true, packageName: result.packageName, assignmentId: result.assignmentId,
          launchState: result.launchState, launch: result.launch
        }
      };
    }

    if (method === 'POST' && path === '/api/inventory/proxies/import') {
      if (typeof body.text !== 'string' || !body.text.trim()) {
        return { status: 400, body: { error: 'Paste proxy rows or upload a CSV first.' } };
      }
      const result = service.importProxies({
        text: body.text,
        commit: body.commit === true,
        defaultProtocol: body.defaultProtocol || 'http',
        defaultCountry: body.defaultCountry || null,
        defaultStatus: body.defaultStatus || 'unknown',
        actor: who
      });
      if (!result.ok) return fail(result);
      return { status: 200, body: result };
    }

    if (method === 'POST' && path === '/api/inventory/accounts/import') {
      if (typeof body.text !== 'string' || !body.text.trim()) {
        return { status: 400, body: { error: 'Paste account rows or upload a CSV first.' } };
      }
      const result = service.importAccounts({
        text: body.text,
        commit: body.commit === true,
        defaultPlatform: body.defaultPlatform || null,
        defaultStatus: body.defaultStatus || 'unknown',
        actor: who
      });
      if (!result.ok) return fail(result);
      return { status: 200, body: result };
    }

    if (method === 'POST' && path === '/api/inventory/assignments') {
      const result = service.createAssignment({
        accountId: asId(body.accountId),
        deviceId: body.deviceId === null || body.deviceId === undefined || body.deviceId === '' ? null : asId(body.deviceId),
        proxyId: body.proxyId === null || body.proxyId === undefined || body.proxyId === '' ? null : asId(body.proxyId),
        notes: typeof body.notes === 'string' ? body.notes.slice(0, 500) : null,
        override: body.override === true,
        actor: who
      });
      if (!result.ok) return fail(result);
      return { status: result.status, body: { ok: true, assignment: result.assignment, overrode: result.overrode } };
    }

    const releaseMatch = path.match(/^\/api\/inventory\/assignments\/([^/]+)$/);
    if (method === 'DELETE' && releaseMatch) {
      const id = asId(releaseMatch[1]);
      if (!id) return { status: 400, body: { error: 'That assignment id is not valid.' } };
      const result = service.releaseAssignment(id, { actor: who });
      if (!result.ok) return fail(result);
      return { status: 200, body: { ok: true, released: result.released, assignment: result.assignment, message: result.message } };
    }

    const checkMatch = path.match(/^\/api\/inventory\/proxies\/([^/]+)\/check$/);
    if (method === 'POST' && checkMatch) {
      const id = asId(checkMatch[1]);
      if (!id) return { status: 400, body: { error: 'That proxy id is not valid.' } };
      const result = await service.checkProxy(id, { actor: who });
      if (!result.ok) return fail(result);
      return { status: 200, body: { ok: true, check: result.check, proxy: result.proxy } };
    }

    // A known path with the wrong verb should say so rather than look missing.
    const pathExists = ROUTES.some(([, pattern]) => pattern.test(path));
    if (pathExists) return { status: 405, body: { error: `${method} is not allowed on ${path}.` } };
    return { status: 404, body: { error: 'That inventory endpoint does not exist.' } };
  }

  return { handle, service, repository };
}

export const isInventoryPath = path => path === '/api/inventory' || path.startsWith('/api/inventory/');
