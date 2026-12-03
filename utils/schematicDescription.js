const MAX_DESCRIPTION_LENGTH = 5000;

function schematicDescription(value) {
  if (typeof value !== 'string' || value.length > MAX_DESCRIPTION_LENGTH) {
    throw Object.assign(new Error(`Description must be text of at most ${MAX_DESCRIPTION_LENGTH} characters.`), { status: 400, code: 'INVALID_SCHEMATIC_DESCRIPTION' });
  }
  return value.trim();
}

module.exports = { MAX_DESCRIPTION_LENGTH, schematicDescription };
