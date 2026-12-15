import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createApiHandler } from '../../apps/api/server.mjs';

const userId = '123e4567-e89b-42d3-a456-426614174020';
const principal = {
  userId, deviceId: '123e4567-e89b-42d3-a456-426614174021',
  role: 'admin', appCode: 'web', permissionCodes: ['users.manage', 'devices.manage']
};
const env = {
  MADAR_V3_MODE: 'local-test', MADAR_V3_HOST: '127.0.0.1',
  MADAR_V3_API_PORT: '4174', MADAR_V3_WEB_PORT: '4173', MADAR_V3_DATA_ROOT: './.local-data'
};

async function call(handler, method, url, body = null, authenticated = true) {
  const encoded = body === null ? '' : JSON.stringify(body);
  const request = Readable.from(encoded ? [Buffer.from(encoded)] : []);
  request.method = method;
  request.url = url;
  request.headers = {
    ...(authenticated ? { authorization: 'Bearer synthetic-token' } : {}),
    ...(body === null ? {} : { 'content-type': 'application/json' })
  };
  const response = {
    writeHead(statusCode, headers) { this.statusCode = statusCode; this.headers = headers; },
    end(content) { this.body = content; }
  };
  await handler(request, response);
  return response;
}

test('admin access APIs authenticate, validate filters, and delegate safe account and device operations', async () => {
  const calls = [];
  const handler = createApiHandler(env, {
    resolvePrincipal: async (request) => request.headers.authorization ? principal : null,
    listAdminUsers: async (actor, filters) => { calls.push(['list', actor, filters]); return { users: [], hasMore: false, nextCursor: null }; },
    listLinkableEmployees: async (actor, filters) => { calls.push(['employees', actor, filters]); return { employees: [], hasMore: false, nextCursor: null }; },
    createAdminUser: async (actor, input) => { calls.push(['create', actor, input]); return { status: 'created', userId }; },
    changeAdminUserStatus: async (actor, target, input) => { calls.push(['status', actor, target, input]); return { status: 'changed', version: 2 }; },
    listAdminDevices: async (actor, filters) => { calls.push(['devices', actor, filters]); return { devices: [], hasMore: false, nextCursor: null }; }
  });

  const list = await call(handler, 'GET', '/api/v3/admin/users?role=rep&limit=7');
  assert.equal(list.statusCode, 200);
  assert.deepEqual(calls.at(-1), ['list', principal, { role: 'rep', limit: 7 }]);
  assert.equal((await call(handler, 'GET', '/api/v3/admin/users?limit=2&limit=3')).statusCode, 400);
  assert.equal((await call(handler, 'GET', '/api/v3/admin/users?role=rep&debug=1')).statusCode, 400);
  assert.equal((await call(handler, 'GET', '/api/v3/admin/users', null, false)).statusCode, 401);

  const employees = await call(handler, 'GET', '/api/v3/admin/employees/options?search=rep&limit=4');
  assert.equal(employees.statusCode, 200);
  assert.deepEqual(calls.at(-1), ['employees', principal, { search: 'rep', limit: 4 }]);
  assert.equal((await call(handler, 'GET', '/api/v3/admin/employees/options?search=rep&search=admin')).statusCode, 400);

  const input = {
    login: 'synthetic.rep', password: 'synthetic-rep-password',
    passwordConfirmation: 'synthetic-rep-password', role: 'rep', employeeId: userId
  };
  assert.equal((await call(handler, 'POST', '/api/v3/admin/users', input)).statusCode, 201);
  assert.deepEqual(calls.at(-1), ['create', principal, input]);

  const statusInput = { status: 'disabled', reason: 'Synthetic disable', baseVersion: 1 };
  assert.equal((await call(handler, 'PATCH', '/api/v3/admin/users/' + userId + '/status', statusInput)).statusCode, 200);
  assert.deepEqual(calls.at(-1), ['status', principal, userId, statusInput]);
  assert.equal((await call(handler, 'PATCH', '/api/v3/admin/users/not-a-uuid/status', statusInput)).statusCode, 404);

  const devices = await call(handler, 'GET', '/api/v3/admin/devices?status=pending&limit=4');
  assert.equal(devices.statusCode, 200);
  assert.deepEqual(calls.at(-1), ['devices', principal, { status: 'pending', limit: 4 }]);
  assert.equal((await call(handler, 'GET', '/api/v3/admin/devices?status=pending&status=approved')).statusCode, 400);
  assert.equal((await call(handler, 'GET', '/api/v3/admin/devices?installationId=secret')).statusCode, 400);
});



