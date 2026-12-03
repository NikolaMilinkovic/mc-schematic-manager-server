const multer = require('multer');
const { body, validationResult } = require('express-validator');

const maxFileBytes = Number(process.env.SCHEMATIC_MAX_FILE_BYTES || 10 * 1024 * 1024);
if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1) {
  throw new Error('SCHEMATIC_MAX_FILE_BYTES must be a positive integer.');
}
// Busboy marks a stream truncated when it reaches its byte limit. Reserve one
// byte so a file exactly at the advertised maximum remains valid.
const receive = multer({ limits: { fileSize: maxFileBytes + 1 } }).single('schematicFile');
let busy = false;

// Admit before Multer starts buffering. A disconnected client does not release
// the slot while its handler is still doing external work.
function schematicUpload(req, res, next) {
  if (busy) {
    res.set('Retry-After', '2');
    return res.status(503).json({ code: 'SCHEMATIC_BUSY', message: 'Another schematic is being processed. Try again shortly.' });
  }
  busy = true;
  let received = false;
  let responseFinished = false;
  let handlerFinished = false;
  let released = false;
  let aborted = false;
  const release = () => {
    if (!released && received && (handlerFinished || responseFinished)) {
      released = true;
      busy = false;
    }
  };
  res.once('finish', () => { responseFinished = true; release(); });
  req.finishSchematicOperation = () => { handlerFinished = true; release(); };
  req.once('aborted', () => {
    aborted = true;
    if (!received) {
      received = true;
      req.finishSchematicOperation();
    }
  });
  receive(req, res, (error) => {
    received = true;
    if (aborted || req.aborted) { req.finishSchematicOperation(); return; }
    if (error || req.file?.size > maxFileBytes) {
      req.finishSchematicOperation();
      const oversized = error?.code === 'LIMIT_FILE_SIZE' || req.file?.size > maxFileBytes;
      return res.status(oversized ? 413 : 400).json({
        code: oversized ? 'SCHEMATIC_TOO_LARGE' : 'INVALID_MULTIPART',
        message: oversized ? `Schematic file exceeds the ${maxFileBytes}-byte limit.` : 'Invalid upload form.',
      });
    }
    release();
    next();
  });
}

const uploadValidation = [
  body('schematicName').notEmpty().withMessage('Schematic name is required!').escape(),
  body('image').notEmpty().withMessage('Image is required!'),
  (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      req.finishSchematicOperation?.();
      return res.status(400).json({ message: 'Please provide a name, tags, and image.', errors: errors.array() });
    }
    next();
  },
];

function schematicHandler(handler) {
  return (req, res, next) => {
    Promise.resolve().then(() => handler(req, res, next))
      .catch(next).finally(() => req.finishSchematicOperation?.());
  };
}

module.exports = { schematicUpload, uploadValidation, schematicHandler };
