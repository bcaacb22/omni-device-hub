// HTTP routing for /api/inventory/*.
//
// Transport-agnostic on purpose: handle() takes a plain request description and
// returns { status, body }. server.mjs adapts node:http to it, and the tests call it
// directly without opening a socket.

import { createRepository } from './repository.mjs';
import { createInventoryService } from './service.mjs';
import { xlsxBase64ToCsv } from './xlsx.mjs';

const ROUTES = [
  ['GET', /^\/api\/inventory$/],
  ['POST', /^\/api\/inventory\/devices\/sync$/],
  ['POST', /^\/api\/inventory\/devices\/([^/]+)\/safety\/inspect$/],
  ['POST', /^\/api\/inventory\/devices\/([^/]+)\/apps\/([^/]+)\/launch$/],
  ['GET', /^\/api\/inventory\/devices\/([^/]+)\/screen$/],
  ['POST', /^\/api\/inventory\/devices\/([^/]+)\/input$/],
  ['POST', /^\/api\/inventory\/proxies\/import$/],
  ['POST', /^\/api\/inventory\/accounts\/import$/],
  ['PUT', /^\/api\/inventory\/accounts\/([^/]+)\/credentials$/],
  ['POST', /^\/api\/inventory\/accounts\/([^/]+)\/credentials\/type$/],
  ['POST', /^\/api\/inventory\/accounts\/([^/]+)\/session\/verification-required$/],
  ['POST', /^\/api\/inventory\/accounts\/([^/]+)\/session\/confirm$/],
  ['DELETE', /^\/api\/inventory\/accounts\/([^/]+)\/session$/],
  ['POST', /^\/api\/inventory\/profiles\/register$/],
  ['POST', /^\/api\/inventory\/profiles\/([^/]+)\/load$/],
  ['POST', /^\/api\/inventory\/assignments$/],
  ['DELETE', /^\/api\/inventory\/assignments\/([^/]+)$/],
  ['POST', /^\/api\/inventory\/proxies\/([^/]+)\/check$/]
];

export function createInventoryRouter({
  db, liveDevices, inspectDeviceSafety, inspectDevicePackage, launchDeviceApp,
  captureDeviceScreen, controlDeviceInput, loadAccountProfile, checkVesselReadiness,
  checker, clock, actor = 'operator',
  governance = null
}) {
  const repository = createRepository(db);
  const service = createInventoryService({
    repository, checker, clock, inspectDeviceSafety, inspectDevicePackage, launchDeviceApp,
    captureDeviceScreen, controlDeviceInput, loadAccountProfile, checkVesselReadiness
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

  async function dispatch({ method, path, body = {}, actor: requestActor }) {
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

    const screenMatch = path.match(/^\/api\/inventory\/devices\/([^/]+)\/screen$/);
    if (method === 'GET' && screenMatch) {
      const id = asId(screenMatch[1]);
      if (!id) return { status: 400, body: { error: 'That device id is not valid.' } };
      const result = await service.captureScreen(id);
      if (!result.ok) return fail(result);
      return { status: 200, body: result };
    }

    const inputMatch = path.match(/^\/api\/inventory\/devices\/([^/]+)\/input$/);
    if (method === 'POST' && inputMatch) {
      const id = asId(inputMatch[1]);
      if (!id) return { status: 400, body: { error: 'That device id is not valid.' } };
      const result = await service.controlScreen(id, body);
      if (!result.ok) return fail(result);
      return { status: 200, body: result };
    }

    if (method === 'POST' && path === '/api/inventory/proxies/import') {
      let text = typeof body.text === 'string' ? body.text : '';
      if (body.fileBase64) {
        if (!/\.xlsx$/i.test(String(body.fileName || ''))) return { status: 400, body: { error: 'Only .xlsx workbooks are accepted as binary uploads.' } };
        try { text = xlsxBase64ToCsv(body.fileBase64, 'Proxies'); }
        catch (error) { return { status: 400, body: { error: error.message } }; }
      }
      if (!text.trim()) return { status: 400, body: { error: 'Paste proxy rows or upload an XLSX/CSV file first.' } };
      const result = service.importProxies({
        text,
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
      let text = typeof body.text === 'string' ? body.text : '';
      if (body.fileBase64) {
        if (!/\.xlsx$/i.test(String(body.fileName || ''))) return { status: 400, body: { error: 'Only .xlsx workbooks are accepted as binary uploads.' } };
        try { text = xlsxBase64ToCsv(body.fileBase64, 'Accounts'); }
        catch (error) { return { status: 400, body: { error: error.message } }; }
      }
      if (!text.trim()) return { status: 400, body: { error: 'Paste account rows or upload an XLSX/CSV file first.' } };
      const result = service.importAccounts({
        text,
        commit: body.commit === true,
        defaultPlatform: body.defaultPlatform || null,
        defaultStatus: body.defaultStatus || 'unknown',
        actor: who
      });
      if (!result.ok) return fail(result);
      return { status: 200, body: result };
    }

    const credentialMatch = path.match(/^\/api\/inventory\/accounts\/([^/]+)\/credentials$/);
    if (method === 'PUT' && credentialMatch) {
      const id = asId(credentialMatch[1]);
      if (!id) return { status: 400, body: { error: 'That account id is not valid.' } };
      const result = service.setAccountCredentials(id, {
        password: body.password, totp: body.totp, actor: who
      });
      if (!result.ok) return fail(result);
      return { status: 200, body: { ok: true, account: result.account } };
    }

    const credentialTypeMatch = path.match(/^\/api\/inventory\/accounts\/([^/]+)\/credentials\/type$/);
    if (method === 'POST' && credentialTypeMatch) {
      const id = asId(credentialTypeMatch[1]);
      if (!id) return { status: 400, body: { error: 'That account id is not valid.' } };
      const result = await service.typeAccountCredential(id, body.field, { actor: who });
      if (!result.ok) return fail(result);
      return { status: 200, body: { ok: true, field: result.field, typed: result.typed } };
    }

    const verificationMatch = path.match(/^\/api\/inventory\/accounts\/([^/]+)\/session\/verification-required$/);
    if (method === 'POST' && verificationMatch) {
      const id = asId(verificationMatch[1]);
      if (!id) return { status: 400, body: { error: 'That account id is not valid.' } };
      const result = service.markAccountVerificationRequired(id, { actor: who });
      if (!result.ok) return fail(result);
      return { status: 200, body: { ok: true, account: result.account } };
    }

    const confirmMatch = path.match(/^\/api\/inventory\/accounts\/([^/]+)\/session\/confirm$/);
    if (method === 'POST' && confirmMatch) {
      const id = asId(confirmMatch[1]);
      if (!id) return { status: 400, body: { error: 'That account id is not valid.' } };
      const result = await service.confirmAccountSession(id, { actor: who });
      if (!result.ok) return fail(result);
      return { status: 200, body: { ok: true, account: result.account } };
    }

    if (method === 'POST' && path === '/api/inventory/profiles/register') {
      const result = service.registerAccountProfile(body, { actor: who });
      if (!result.ok) return fail(result);
      return { status: 200, body: result };
    }

    const loadProfileMatch = path.match(/^\/api\/inventory\/profiles\/([^/]+)\/load$/);
    if (method === 'POST' && loadProfileMatch) {
      const id = asId(loadProfileMatch[1]);
      const deviceId = asId(body.deviceId);
      if (!id || !deviceId) return { status: 400, body: { error: 'Choose a valid profile and ReDroid device.' } };
      const result = await service.loadProfile(id, deviceId, { override: body.override === true, actor: who });
      if (!result.ok) return fail(result);
      return { status: 200, body: result };
    }

    const clearSessionMatch = path.match(/^\/api\/inventory\/accounts\/([^/]+)\/session$/);
    if (method === 'DELETE' && clearSessionMatch) {
      const id = asId(clearSessionMatch[1]);
      if (!id) return { status: 400, body: { error: 'That account id is not valid.' } };
      const result = service.clearAccountSession(id, { actor: who });
      if (!result.ok) return fail(result);
      return { status: 200, body: { ok: true, account: result.account } };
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

  // Authority envelope (ADR 001 §5): when governance is wired, EVERY call is
  // classified server-side. Agent actors on GATED routes need an approved,
  // unexpired, single-use approval card; without one the call never reaches
  // dispatch and is recorded as blocked. Every agent call — executed, failed,
  // blocked, denied — lands in agent_audit with the actual contract result and
  // evidence. Results are never invented: only real returns are recorded.
  async function handle(request) {
    if (!governance) return dispatch(request);
    const { method, path, body = {} } = request;
    const who = request.actor || actor;
    const gate = governance.checkAccess({
      actor: who, method, path, body,
      approvalId: request.approvalId || body.approvalId || null
    });
    if (!gate.allowed) {
      const message = gate.reason === 'unknown_route'
        ? 'That capability does not exist in the action contract.'
        : gate.decision === 'denied'
          ? 'The operator denied that action.'
          : gate.decision === 'expired'
            ? 'The approval for that action expired.'
            : 'That action requires an approved action card and none was presented.';
      // checkAccess already recorded the blocked/denied/expired attempt.
      return { status: gate.decision === 'denied' ? 403 : 428, body: { error: message, blocked: true, reason: gate.reason } };
    }
    const { approvalId: _approvalId, ...bodyForDispatch } = body || {};
    const result = await dispatch({ ...request, body: bodyForDispatch, actor: who });
    // recordExecution is a no-op for non-agent actors, so the operator path is
    // untouched; every agent execution/failure is captured with its real result.
    governance.recordExecution({
      actor: who, method, path, body, approvalId: gate.approvalId || null,
      routeClass: gate.routeClass, status: result.status, responseBody: result.body
    });
    return result;
  }

  return { handle, dispatch, service, repository };
}

export const isInventoryPath = path => path === '/api/inventory' || path.startsWith('/api/inventory/');
