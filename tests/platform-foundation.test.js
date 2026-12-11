const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const {
  assetReference, projectFilterQuery, readPlatformLimits,
  hasPlatformPermission, platformCapabilities,
} = require('../utils/platformContracts');
const { auditPlatformStorage } = require('../scripts/audit-platform-storage');

test('typed IDs reject paths, unknown types, malformed and ambiguous references', () => {
  const id = 'ABCDEF0123456789ABCDEF01';
  assert.deepEqual(assetReference({ type: 'schematic', id }), { type: 'schematic', id: id.toLowerCase() });
  assert.equal(assetReference({ type: 'model_entity', id }).type, 'model_entity');
  for (const value of [null, [], { type: 'User', id }, { type: 'schematic', id: '../file' },
    { type: 'schematic', id, studio_id: id }, { type: 'schematic', id: { $ne: null } },
    Object.assign(Object.create({ type: 'schematic', id }), { first: 1, second: 2 })]) {
    assert.throws(() => assetReference(value), { code: 'INVALID_PLATFORM_INPUT' });
  }
});

test('all, No project and specific project filters remain distinct; reject query injection', () => {
  assert.deepEqual(projectFilterQuery(undefined), {});
  assert.deepEqual(projectFilterQuery('all'), {});
  assert.deepEqual(projectFilterQuery('none'), { project_id: null });
  const id = '0123456789abcdef01234567';
  assert.deepEqual(projectFilterQuery(id), { project_id: id });
  for (const input of [null, '', [], { $ne: null }, 'missing', '0'.repeat(25)]) {
    assert.throws(() => projectFilterQuery(input));
  }
});

test('new limits are strict and independent of schematic configuration', () => {
  const defaults = readPlatformLimits({ SCHEMATIC_MAX_FILE_BYTES: '1' });
  assert.equal(defaults.max_file_bytes, 50 * 1024 * 1024);
  assert.equal(Object.isFrozen(defaults), true);
  assert.equal(readPlatformLimits({ ASSET_MAX_FILE_BYTES: '123' }).max_file_bytes, 123);
  for (const raw of ['', '0', '-1', '1.5', '1e3', ' 2 ', '9007199254740992', 4]) {
    assert.throws(() => readPlatformLimits({ ASSET_MAX_FILE_BYTES: raw }));
  }
  assert.throws(() => readPlatformLimits({ ASSET_MAX_TOTAL_BYTES: '1' }));
  assert.throws(() => readPlatformLimits({ ASSET_UPLOAD_CONCURRENCY_PER_STUDIO: '5' }));
  assert.throws(() => readPlatformLimits({ ASSET_SIGNED_URL_SECONDS: '3601' }));
});

test('new permissions deny legacy flags and role-only owner escalation', () => {
  const owner = { constructor: { modelName: 'User' }, role: 'owner' };
  const member = { constructor: { modelName: 'StudioUser' }, role: 'studio_user',
    permissions: { schematic: { edit_schematic: true } } };
  assert.equal(hasPlatformPermission(owner, 'project', 'create'), true);
  assert.equal(hasPlatformPermission(owner, 'model_entity', 'copy'), true);
  assert.equal(hasPlatformPermission(member, 'model_entity', 'edit'), false);
  member.permissions.model_entity = { edit: true, read: 'true' };
  assert.equal(hasPlatformPermission(member, 'model_entity', 'edit'), true);
  assert.equal(hasPlatformPermission(member, 'model_entity', 'read'), false);
  assert.equal(hasPlatformPermission({ ...member, role: 'owner' }, 'project', 'create'), false);
  assert.equal(hasPlatformPermission({ role: 'owner' }, 'project', 'create'), false);
  assert.equal(hasPlatformPermission(owner, 'project', '__proto__'), false);
  assert.equal(hasPlatformPermission(owner, '__proto__', 'create'), false);
});

test('unimplemented capabilities cannot be enabled by environment flags', () => {
  const result = platformCapabilities({ PLATFORM_PROJECTS_ENABLED: 'true', ASSET_FILES_ENABLED: 'true' });
  assert.deepEqual(result.enabled_asset_types, ['schematic']);
  assert.deepEqual(Object.values(result.features), [false, false, false, false, false]);
  assert.equal(platformCapabilities({}, { enabled: true, storageReady: true, apiReady: true }).features.project_catalog, true);
  assert.equal(platformCapabilities({}, { enabled: true, storageReady: false, apiReady: true }).features.project_catalog, false);
  assert.equal(platformCapabilities({}, { enabled: true, storageReady: true, apiReady: true }).features.projects, false);
  assert.equal(platformCapabilities({}, { enabled: true, storageReady: true, apiReady: true, schematicScopeReady: true }).features.projects, true);
});

test('capability HTTP route requires authentication and prevents caching', async t => {
  const app = express();
  app.use((req, _res, next) => {
    if (req.headers.authorization === 'test-session') req.user = { role: 'owner' };
    next();
  });
  app.use('/platform', require('../routers/platform_router'));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}/platform/capabilities`;
  const denied = await fetch(url);
  assert.equal(denied.status, 401);
  const accepted = await fetch(url, { headers: { authorization: 'test-session' } });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.headers.get('cache-control'), 'no-store');
  assert.equal((await accepted.json()).features.asset_files, false);
  const previous = process.env.ASSET_MAX_FILE_BYTES;
  process.env.ASSET_MAX_FILE_BYTES = 'invalid';
  try {
    const invalid = await fetch(url, { headers: { authorization: 'test-session' } });
    assert.equal(invalid.status, 503);
    assert.equal((await invalid.json()).code, 'PLATFORM_CONFIG_INVALID');
    assert.equal((await fetch(url)).status, 401);
  } finally {
    if (previous === undefined) delete process.env.ASSET_MAX_FILE_BYTES;
    else process.env.ASSET_MAX_FILE_BYTES = previous;
  }
});

test('storage audit only issues bucket metadata reads and never claims readiness', async () => {
  const seen = [];
  const report = await auditPlatformStorage({ bucket: 'private-test-name', client: {
    async send(command) { seen.push(command.constructor.name); return {}; },
  } });
  assert.deepEqual(seen.sort(), [
    'GetPublicAccessBlockCommand', 'GetBucketPolicyStatusCommand', 'GetBucketAclCommand',
    'GetBucketEncryptionCommand', 'GetBucketVersioningCommand', 'GetBucketLifecycleConfigurationCommand',
    'GetBucketCorsCommand', 'GetBucketOwnershipControlsCommand',
  ].sort());
  assert.equal(report.inspection_complete, true);
  assert.equal(report.ready_for_file_uploads, false);
  assert.equal(JSON.stringify(report).includes('private-test-name'), false);
});

test('denied audit reads remain unknown; AWS error messages and credentials are not logged', async () => {
  const report = await auditPlatformStorage({ bucket: 'test', client: {
    async send(command) {
      throw Object.assign(new Error('credential-secret-test'), {
        name: command.constructor.name === 'GetBucketCorsCommand' ? 'NoSuchCORSConfiguration' : 'AccessDenied',
      });
    },
  } });
  assert.equal(report.inspection_complete, false);
  assert.equal(report.checks.cors.status, 'absent');
  assert.equal(report.checks.acl.status, 'unknown');
  assert.equal(JSON.stringify(report).includes('credential-secret-test'), false);
  await assert.rejects(() => auditPlatformStorage({ bucket: '', client: {} }));
});

test('audit flags public grants and active expiration for operator review', async () => {
  const report = await auditPlatformStorage({ bucket: 'test', client: {
    async send(command) {
      if (command.constructor.name === 'GetBucketAclCommand') return {
        Grants: [{ Grantee: { URI: 'http://acs.amazonaws.com/groups/global/AllUsers' } }],
      };
      if (command.constructor.name === 'GetBucketPolicyStatusCommand') return { PolicyStatus: { IsPublic: true } };
      if (command.constructor.name === 'GetBucketLifecycleConfigurationCommand') return {
        Rules: [{ Status: 'Enabled', Expiration: { Days: 1 } }],
      };
      return {};
    },
  } });
  assert.equal(report.checks.acl.public_grants, 1);
  assert.equal(report.checks.policy_status.is_public, true);
  assert.equal(report.checks.lifecycle.expiration_review_required, true);
  assert.equal(report.ready_for_file_uploads, false);
});
