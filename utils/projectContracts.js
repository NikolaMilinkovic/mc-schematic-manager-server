const MAX_PROJECT_NAME = 120;
const MAX_PROJECT_DESCRIPTION = 4000;

function projectError(message) {
  return Object.assign(new Error(message), { status: 400, code: 'INVALID_PROJECT_INPUT' });
}

function projectName(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > MAX_PROJECT_NAME ||
      /[\u0000-\u001f\u007f]/.test(value)) {
    throw projectError('Project names must contain 1–120 characters without control characters.');
  }
  return value.trim();
}

function projectDescription(value) {
  if (typeof value !== 'string' || value.trim().length > MAX_PROJECT_DESCRIPTION ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) {
    throw projectError('Project descriptions must contain at most 4000 characters without unsupported control characters.');
  }
  return value.trim();
}

function projectInput(body, { update = false } = {}) {
  const allowed = update ? ['name', 'description', 'is_pinned', 'expected_revision'] : ['name', 'description'];
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => !allowed.includes(key)) ||
      (!update && !Object.hasOwn(body, 'name'))) {
    throw projectError('Project payload contains unsupported fields.');
  }
  const fields = {};
  if (!update || Object.hasOwn(body, 'name')) fields.name = projectName(body.name);
  if (Object.hasOwn(body, 'description')) fields.description = projectDescription(body.description);
  else if (!update) fields.description = '';
  if (update) {
    if (Object.hasOwn(body, 'is_pinned')) {
      if (typeof body.is_pinned !== 'boolean') throw projectError('is_pinned must be a boolean.');
      fields.is_pinned = body.is_pinned;
    }
    if (!Number.isSafeInteger(body.expected_revision) || body.expected_revision < 0 ||
        !Object.hasOwn(body, 'expected_revision')) {
      throw projectError('A nonnegative expected_revision integer is required.');
    }
    if (!Object.keys(fields).length) throw projectError('At least one project field must change.');
    return { fields, expected_revision: body.expected_revision };
  }
  return fields;
}

function projectSearch(value) {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.trim().length > MAX_PROJECT_NAME || /[\u0000-\u001f\u007f]/.test(value)) {
    throw projectError('Project search must be at most 120 characters without control characters.');
  }
  return value.trim();
}

module.exports = {
  MAX_PROJECT_NAME, MAX_PROJECT_DESCRIPTION, projectName, projectDescription, projectInput, projectSearch, projectError,
};
