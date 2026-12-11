#!/usr/bin/env node
const {
  S3Client, GetPublicAccessBlockCommand, GetBucketPolicyStatusCommand,
  GetBucketAclCommand, GetBucketEncryptionCommand, GetBucketVersioningCommand,
  GetBucketLifecycleConfigurationCommand, GetBucketCorsCommand,
  GetBucketOwnershipControlsCommand,
} = require('@aws-sdk/client-s3');

const CHECKS = [
  ['public_access_block', GetPublicAccessBlockCommand, data => ({
    all_blocks_enabled: ['BlockPublicAcls', 'IgnorePublicAcls', 'BlockPublicPolicy', 'RestrictPublicBuckets']
      .every(key => data.PublicAccessBlockConfiguration?.[key] === true),
  })],
  ['policy_status', GetBucketPolicyStatusCommand, data => ({ is_public: data.PolicyStatus?.IsPublic ?? null })],
  ['acl', GetBucketAclCommand, data => ({
    public_grants: (data.Grants || []).filter(grant =>
      /\/groups\/global\/(AllUsers|AuthenticatedUsers)$/.test(grant.Grantee?.URI || '')).length,
  })],
  ['encryption', GetBucketEncryptionCommand, data => ({
    algorithms: (data.ServerSideEncryptionConfiguration?.Rules || [])
      .map(rule => rule.ApplyServerSideEncryptionByDefault?.SSEAlgorithm).filter(Boolean),
  })],
  ['versioning', GetBucketVersioningCommand, data => ({ state: data.Status || 'not_enabled' })],
  ['lifecycle', GetBucketLifecycleConfigurationCommand, data => ({
    enabled_rules: (data.Rules || []).filter(rule => rule.Status === 'Enabled').length,
    // Full filter/policy interpretation is deliberately left to operator review.
    expiration_review_required: (data.Rules || []).some(rule => rule.Status === 'Enabled' &&
      (rule.Expiration || rule.NoncurrentVersionExpiration)),
  })],
  ['cors', GetBucketCorsCommand, data => ({
    get_rules: (data.CORSRules || []).filter(rule => rule.AllowedMethods?.includes('GET')).length,
    // Rule presence alone does not prove the actual frontend origin can fetch.
    browser_origin_test_required: true,
  })],
  ['ownership', GetBucketOwnershipControlsCommand, data => ({
    modes: (data.OwnershipControls?.Rules || []).map(rule => rule.ObjectOwnership),
  })],
];
const ABSENT_ERRORS = new Set([
  'NoSuchPublicAccessBlockConfiguration', 'NoSuchBucketPolicy',
  'ServerSideEncryptionConfigurationNotFoundError', 'NoSuchLifecycleConfiguration',
  'NoSuchCORSConfiguration', 'OwnershipControlsNotFoundError',
]);

async function auditPlatformStorage({ client, bucket }) {
  if (typeof bucket !== 'string' || !bucket.trim()) throw new Error('AWS_BUCKET is required.');
  const entries = await Promise.all(CHECKS.map(async ([name, Command, summarize]) => {
    try {
      const data = await client.send(new Command({ Bucket: bucket }), { abortSignal: AbortSignal.timeout(8000) });
      return [name, { status: 'read', ...summarize(data) }];
    } catch (error) {
      return [name, {
        status: ABSENT_ERRORS.has(error.name) ? 'absent' : 'unknown',
        // Do not log AWS messages, policies, identity, keys or credential material.
        error: error.name || 'UnknownError',
      }];
    }
  }));
  const checks = Object.fromEntries(entries);
  return {
    inspection_complete: entries.every(([, result]) => result.status !== 'unknown'),
    ready_for_file_uploads: false,
    checks,
    remaining: [
      'Review effective prefix policy, account settings, IAM and lifecycle filters.',
      'Verify new-prefix private access, signed GET and frontend-origin CORS with disposable test objects.',
      'Verify checksum, conditional writes and cleanup before enabling file capabilities.',
    ],
  };
}

async function main(args) {
  if (args.length) throw new Error('Usage: node scripts/audit-platform-storage.js');
  require('dotenv').config();
  if (!process.env.AWS_REGION) throw new Error('AWS_REGION is required.');
  const client = new S3Client({ region: process.env.AWS_REGION, maxAttempts: 1 });
  try {
    const report = await auditPlatformStorage({ client, bucket: process.env.AWS_BUCKET });
    console.log(JSON.stringify(report, null, 2));
    if (!report.inspection_complete) process.exitCode = 2;
  } finally {
    client.destroy();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(() => {
    console.error('Storage audit could not run. Check AWS_REGION, AWS_BUCKET and AWS credential availability.');
    process.exitCode = 1;
  });
}

module.exports = { auditPlatformStorage };
