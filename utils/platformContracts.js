const ASSET_TYPES = Object.freeze(['schematic', 'model_entity']);
const PLATFORM_CONTRACT_VERSION = 1;
const MiB = 1024 * 1024;
const LIMITS = Object.freeze({
  max_file_bytes: ['ASSET_MAX_FILE_BYTES', 50 * MiB],
  max_files_per_asset: ['ASSET_MAX_FILES_PER_ASSET', 100],
  max_asset_bytes: ['ASSET_MAX_TOTAL_BYTES', 500 * MiB],
  max_pending_uploads_per_actor: ['ASSET_MAX_PENDING_UPLOADS_PER_ACTOR', 10],
  upload_concurrency_per_studio: ['ASSET_UPLOAD_CONCURRENCY_PER_STUDIO', 2],
  upload_concurrency_per_process: ['ASSET_UPLOAD_CONCURRENCY_PER_PROCESS', 4],
  max_zip_bytes: ['ASSET_MAX_ZIP_BYTES', 500 * MiB],
  max_copy_assets: ['ASSET_MAX_COPY_ASSETS', 100],
  max_copy_bytes: ['ASSET_MAX_COPY_BYTES', 1024 * MiB],
  signed_url_seconds: ['ASSET_SIGNED_URL_SECONDS', 300],
  cleanup_grace_seconds: ['ASSET_CLEANUP_GRACE_SECONDS', 900],
});
const PERMISSIONS = Object.freeze({
  project: Object.freeze(['read', 'create', 'edit', 'delete']),
  model_entity: Object.freeze(['read', 'create', 'edit', 'delete', 'download', 'copy']),
});

function contractError(message) {
  return Object.assign(new Error(message), { status: 400, code: 'INVALID_PLATFORM_INPUT' });
}

function objectId(value) {
  if (typeof value !== 'string' || !/^[a-f\d]{24}$/i.test(value)) {
    throw contractError('A valid asset or project ID is required.');
  }
  return value.toLowerCase();
}

function assetReference(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== 2 || !Object.hasOwn(value, 'type') ||
      !Object.hasOwn(value, 'id') || !ASSET_TYPES.includes(value.type)) {
    throw contractError('An asset reference requires a supported type and ID.');
  }
  return Object.freeze({ type: value.type, id: objectId(value.id) });
}

// Omitted/all means every project; null matches both null and missing legacy fields.
function projectFilterQuery(value) {
  if (value === undefined || value === 'all') return {};
  if (value === 'none') return { project_id: null };
  return { project_id: objectId(value) };
}

function readPlatformLimits(env = process.env) {
  const limits = {};
  for (const [key, [name, fallback]] of Object.entries(LIMITS)) {
    const raw = env[name];
    const value = raw === undefined ? fallback : Number(raw);
    if ((raw !== undefined && (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw))) ||
        !Number.isSafeInteger(value) || value < 1) {
      throw new Error(`${name} must be a positive safe integer.`);
    }
    limits[key] = value;
  }
  if (limits.max_file_bytes > limits.max_asset_bytes) {
    throw new Error('ASSET_MAX_FILE_BYTES must not exceed ASSET_MAX_TOTAL_BYTES.');
  }
  if (limits.upload_concurrency_per_studio > limits.upload_concurrency_per_process) {
    throw new Error('ASSET_UPLOAD_CONCURRENCY_PER_STUDIO must not exceed ASSET_UPLOAD_CONCURRENCY_PER_PROCESS.');
  }
  if (limits.signed_url_seconds > 3600) {
    throw new Error('ASSET_SIGNED_URL_SECONDS must not exceed 3600.');
  }
  return Object.freeze(limits);
}

function hasPlatformPermission(actor, group, action) {
  if (!Object.hasOwn(PERMISSIONS, group) || !PERMISSIONS[group].includes(action)) return false;
  const model = actor?.constructor?.modelName;
  if (model === 'User' && actor.role === 'owner') return true;
  return model === 'StudioUser' && actor.role === 'studio_user' &&
    actor.permissions?.[group]?.[action] === true;
}

function platformCapabilities(env = process.env, projectCatalog) {
  return {
    contract_version: PLATFORM_CONTRACT_VERSION,
    enabled_asset_types: ['schematic'],
    // No environment flag can advertise a feature before its services are ready.
    features: { projects: require('./projectReadiness').schematicProjectsAvailable(projectCatalog), model_entities: false, asset_files: false, asset_copy: false,
      project_catalog: require('./projectReadiness').projectCatalogAvailable(projectCatalog) },
    limits: readPlatformLimits(env),
  };
}

module.exports = {
  ASSET_TYPES, PLATFORM_CONTRACT_VERSION, PERMISSIONS,
  assetReference, projectFilterQuery, readPlatformLimits,
  hasPlatformPermission, platformCapabilities,
};
