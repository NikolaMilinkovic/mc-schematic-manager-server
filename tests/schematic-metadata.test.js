const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const axios = require('axios');
const { validateMetadataImages, validateMetadata, metadataSchema, generateSchematicMetadata } = require('../utils/schematicMetadata');
const { createMetadataHandler } = require('../controllers/schematics/methods/generateMetadata');
const { runOpenAIImageAnalysis } = require('../controllers/openai/openAI_Controller');

const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=';
const images = [image, image, image];
const tags = [{ _id: 'a'.repeat(24), name: 'Tree' }, { _id: 'b'.repeat(24), name: 'Forest' }];
const metadata = { name: 'Pine Tree', description: 'A tall tree with layered foliage.', tag_ids: [tags[0]._id] };
const match = (tag_name, describes_primary_subject = true, reason = 'Directly describes the main subject.') => ({ tag_name, reason, describes_primary_subject });
const modelMetadata = { name: metadata.name, description: metadata.description, tag_matches: [match('Tree')] };
const response = (result = modelMetadata, status = 'completed') => ({ data: { status, output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(result) }] }] } });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { resolve, promise }; };

test('requires exactly three bounded inline images; rejects URLs, bad MIME/signatures and malformed base64', () => {
  assert.equal(validateMetadataImages(images), images);
  for (const value of [null, [], [image], [...images, image], [image, image, null], [image, image, 'https://example.com/img.png'],
    [image, image, 'data:image/svg+xml;base64,PHN2Zz4='], [image, image, 'data:image/png;base64,YmFk'],
    [image, image, image + '='], [image, image, 'x'.repeat(1400000)]]) {
    assert.throws(() => validateMetadataImages(value), { status: 400 });
  }
});

test('maps exact tag names to studio IDs; empty vocabularies and no-match results remain valid', () => {
  assert.deepEqual(validateMetadata({ ...modelMetadata, name: ' Pine Tree ', tag_matches: [match('Tree'), match('Tree')] }, tags), metadata);
  assert.deepEqual(validateMetadata({ ...modelMetadata, tag_matches: [] }, []), { ...metadata, tag_ids: [] });
  assert.equal(metadataSchema([]).properties.tag_matches.maxItems, 0);
  for (const result of [null, {}, { ...modelMetadata, name: ' ' }, { ...modelMetadata, name: 'x'.repeat(121) },
    { ...modelMetadata, description: 'x'.repeat(201) }, { ...modelMetadata, tag_matches: [null] },
    { ...modelMetadata, tag_matches: [match('Tree', 'yes')] },
    { ...modelMetadata, tag_matches: [match('Tree', true, '')] },
    { ...modelMetadata, tag_matches: Array(4).fill(match('Tree')) }, metadata]) {
    assert.throws(() => validateMetadata(result, tags), { status: 502 });
  }
});

test('readable house/style labels map to their IDs even among unrelated tags with similar IDs', () => {
  const vocabulary = ['Demogorgon', 'Burned Tree', 'Miscellaneous', 'Bee', 'Modern', 'House']
    .map((name, index) => ({ _id: String(index + 1).padStart(24, '0'), name }));
  const result = validateMetadata({
    name: 'Modern House',
    description: 'Modern house with an angular roof, large glass windows, and a stone facade.',
    tag_matches: [match('House'), match('Modern'), match('Bee', false, 'A bee does not describe the house.')],
  }, vocabulary);
  assert.deepEqual(result.tag_ids, [vocabulary[5]._id, vocabulary[4]._id]);
  assert.equal(Object.hasOwn(result, 'tag_matches'), false);
  assert.deepEqual(validateMetadata({ ...modelMetadata, tag_matches: [match(vocabulary[0]._id)] }, vocabulary).tag_ids, []);
  assert.deepEqual(validateMetadata({ ...modelMetadata, tag_matches: [match('House'), match('Unlisted'), match('Modern')] }, vocabulary).tag_ids, result.tag_ids);
});

test('generated descriptions are bounded at 200 characters without truncating output', () => {
  assert.equal(validateMetadata({ ...modelMetadata, description: 'x'.repeat(200) }, tags).description.length, 200);
  assert.throws(() => validateMetadata({ ...modelMetadata, description: 'x'.repeat(201) }, tags), { status: 502 });
});

test('recognizes all three views before matching readable labels against only the primary-subject text', async (t) => {
  const signal = new AbortController().signal;
  let calls = 0;
  t.mock.method(axios, 'post', async (url, body, config) => {
    calls++;
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(body.model, 'gpt-6-luna');
    assert.equal(body.store, false);
    assert.equal(body.text.format.strict, true);
    assert.equal(config.signal, signal);
    if (calls === 1) {
      assert.equal(body.max_output_tokens, 2048);
      assert.equal(body.text.format.name, 'schematic_subject');
      assert.equal(body.text.format.schema.properties.description.maxLength, 200);
      assert.equal(body.text.format.schema.properties.tag_matches, undefined);
      assert.deepEqual(body.input[0].content.filter(item => item.type === 'input_image').map(item => item.image_url), images);
      for (const tag of tags) assert.ok(!body.input[0].content[0].text.includes(tag.name));
      assert.equal(config.timeout, 45000);
      return response({ name: metadata.name, description: metadata.description });
    }
    assert.equal(body.max_output_tokens, 1024);
    assert.equal(body.text.format.name, 'schematic_tag_selection');
    assert.equal(body.text.format.schema.properties.tag_matches.items.type, 'object');
    assert.equal(body.text.format.schema.properties.tag_matches.maxItems, 3);
    assert.equal(body.input[0].content.filter(item => item.type === 'input_image').length, 0);
    const context = JSON.parse(body.input[0].content[0].text.split('\n\n')[0]);
    assert.deepEqual(context.primary_subject, { name: metadata.name, description: metadata.description });
    assert.deepEqual(context.available_tag_names, tags.map(tag => tag.name));
    for (const tag of tags) assert.ok(!body.input[0].content[0].text.includes(tag._id));
    assert.ok(config.timeout > 0 && config.timeout <= 45000);
    // Even unexpected extra output from the second pass cannot rewrite identity.
    return response({ ...modelMetadata, name: 'Unrelated override', description: 'Unrelated text' });
  });
  assert.deepEqual(await generateSchematicMetadata({ images, tags, signal, apiKey: 'test', model: 'gpt-6-luna' }), { ...metadata, model: 'gpt-6-luna' });
  assert.equal(calls, 2);
});

test('catch-all labels cannot be selected automatically, including when no specific labels remain', async (t) => {
  const catchAll = ['Miscellaneous', 'Miscelaneous', 'Other', 'Uncategorized']
    .map((name, index) => ({ _id: String(index + 10).padStart(24, '0'), name }));
  const post = t.mock.method(axios, 'post', async (_url, body) => {
    if (body.text.format.name === 'schematic_subject') return response(modelMetadata);
    assert.equal(body.text.format.name, 'schematic_tag_selection');
    for (const tag of catchAll) assert.ok(!body.input[0].content[0].text.includes(`"${tag.name}"`));
    return response();
  });
  assert.deepEqual(await generateSchematicMetadata({ images, tags: [...tags, ...catchAll], apiKey: 'test' }), { ...metadata, model: 'gpt-6-luna' });
  post.mock.mockImplementation(async (_url, body) => {
    assert.equal(body.text.format.name, 'schematic_subject');
    return response({ ...modelMetadata, tag_matches: [] });
  });
  const callsBeforeEmptyVocabulary = post.mock.callCount();
  assert.deepEqual((await generateSchematicMetadata({ images, tags: catchAll, apiKey: 'test' })).tag_ids, []);
  assert.equal(post.mock.callCount() - callsBeforeEmptyVocabulary, 1);
});

test('cancellation after recognition prevents the tag-selection request', async (t) => {
  const controller = new AbortController();
  const post = t.mock.method(axios, 'post', async () => {
    controller.abort();
    return response(modelMetadata);
  });
  await assert.rejects(generateSchematicMetadata({ images, tags, apiKey: 'test', signal: controller.signal }), { name: 'AbortError' });
  assert.equal(post.mock.callCount(), 1);
});

test('refusal, incomplete output, hallucinated tags and malformed output do not produce suggestions', async (t) => {
  const post = t.mock.method(axios, 'post');
  for (const output of [response(modelMetadata, 'incomplete'), response({ ...modelMetadata, tag_matches: [null] }), response('not JSON'),
    { data: { status: 'completed', output: [{ content: [{ type: 'refusal', refusal: 'Cannot analyze' }] }] } }]) {
    post.mock.mockImplementation(async () => output);
    await assert.rejects(generateSchematicMetadata({ images, tags, apiKey: 'test' }), { status: 502 });
  }
});

test('provider auth errors remain generation failures; timeouts are bounded and sanitized', async (t) => {
  const post = t.mock.method(axios, 'post');
  const diagnostics = [];
  t.mock.method(console, 'error', (...args) => diagnostics.push(args));
  const providerError = (status, code) => Object.assign(new Error('secret provider detail'), {
    response: { status, data: { error: { code } } },
  });
  const cases = [
    [providerError(401, 'invalid_api_key'), 503, /API key/],
    [Object.assign(new Error('provider timeout'), { code: 'ECONNABORTED' }), 504, /timed out/],
    [providerError(429, 'credit_balance_exhausted'), 503, /credits are exhausted/],
    [providerError(403, 'model_not_found'), 503, /model "gpt-6-luna" is unavailable/],
    [providerError(403, 'permission_denied'), 503, /permissions/],
    [providerError(429, 'rate_limit_exceeded'), 503, /rate limit/],
    [providerError(500, 'server_error'), 502, /Could not generate/],
  ];
  for (const [error, expected, message] of cases) {
    post.mock.mockImplementation(async () => { throw error; });
    await assert.rejects(generateSchematicMetadata({ images, tags, apiKey: 'test', model: 'gpt-6-luna' }), (result) => {
      assert.equal(result.status, expected);
      assert.match(result.message, message);
      assert.ok(!result.message.includes('secret'));
      return true;
    });
  }
  assert.equal(diagnostics.length, cases.length);
  assert.ok(!JSON.stringify(diagnostics).includes('secret provider detail'));
});

test('existing single-image helper remains compatible', async (t) => {
  t.mock.method(axios, 'post', async (_url, body) => {
    assert.equal(body.input[0].content.filter(item => item.type === 'input_image').length, 1);
    assert.equal(body.input[0].content[1].image_url, image);
    return response(metadata);
  });
  const result = await runOpenAIImageAnalysis({ apiKey: 'test', imageBase64: image });
  assert.deepEqual(result.result, metadata);
});

test('provider throttling preserves Retry-After seconds/date and defaults to a minute', async (t) => {
  t.mock.method(console, 'error', () => {});
  const post = t.mock.method(axios, 'post');
  for (const [headers, minimum, maximum] of [
    [{ 'retry-after': '90' }, 90, 90],
    [{ 'retry-after': new Date(Date.now() + 120000).toUTCString() }, 118, 120],
    [{ 'retry-after-ms': '1250' }, 2, 2],
    [{}, 60, 60],
    [{ 'retry-after': 'invalid' }, 60, 60],
  ]) {
    post.mock.mockImplementation(async () => { throw Object.assign(new Error('throttled'), {
      response: { status: 429, headers, data: { error: { code: 'rate_limit_exceeded' } } },
    }); });
    await assert.rejects(generateSchematicMetadata({ images, tags, apiKey: 'test' }), error => {
      assert.equal(error.status, 503);
      assert.ok(error.retryAfterSeconds >= minimum && error.retryAfterSeconds <= maximum);
      return true;
    });
  }
});

function handler(overrides = {}) {
  return createMetadataHandler({
    resolveContext: async () => ({ studio: { _id: 'studio-a' } }),
    loadTags: async () => tags,
    validateTags: async () => {},
    generate: async () => metadata,
    getApiKey: () => 'test',
    ...overrides,
  });
}

function call(run, { body = { images }, user = { role: 'owner' } } = {}) {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.headers = {};
  res.status = (code) => { res.statusCode = code; return res; };
  res.set = (key, value) => { res.headers[key] = value; return res; };
  res.json = (data) => { res.data = data; res.writableFinished = true; return res; };
  return { res, done: run({ user, body }, res) };
}

test('auth, permissions, images, API configuration and studio checks precede paid generation', async () => {
  let calls = 0;
  const generate = async () => { calls++; return metadata; };
  const cases = [
    [handler({ generate }), { user: null }, 401],
    [handler({ generate }), { user: { role: 'studio_user', permissions: {} } }, 403],
    [handler({ generate }), { body: { images: [] } }, 400],
    [handler({ generate, getApiKey: () => '' }), {}, 503],
    [handler({ generate, resolveContext: async () => ({}) }), {}, 404],
  ];
  for (const [run, options, expected] of cases) {
    const { res, done } = call(run, options);
    await done;
    assert.equal(res.statusCode, expected);
  }
  assert.equal(calls, 0);
});

test('loads only authenticated studio vocabulary; ignores client model/tags; rechecks tag availability', async () => {
  let validated = false;
  const run = handler({
    loadTags: async (id) => { assert.equal(id, 'studio-a'); return tags; },
    generate: async (input) => { assert.deepEqual(input.tags, tags); assert.equal(input.model, undefined); return metadata; },
    validateTags: async (id, ids) => { assert.equal(id, 'studio-a'); assert.deepEqual(ids, metadata.tag_ids); validated = true; },
  });
  const { res, done } = call(run, { body: { images, model: 'expensive-model', tags: ['foreign'] }, user: { role: 'studio_user', permissions: { schematic: { edit_schematic: true } } } });
  await done;
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.data, metadata);
  assert.equal(validated, true);
});

test('one active generation per studio; rejected requests cannot release another request slot', async () => {
  const entered = deferred(), release = deferred();
  const run = handler({ generate: async () => { entered.resolve(); await release.promise; return metadata; } });
  const first = call(run);
  await entered.promise;
  for (let i = 0; i < 2; i++) {
    const blocked = call(run); await blocked.done;
    assert.equal(blocked.res.statusCode, 429);
    assert.equal(blocked.res.headers['Retry-After'], '5');
  }
  release.resolve(); await first.done;
  const next = call(run); await next.done;
  assert.equal(next.res.statusCode, 200);
});

test('metadata endpoint forwards provider retry delay without exposing provider data', async () => {
  const run = handler({ generate: async () => { throw Object.assign(new Error('OpenAI rate limit reached.'), {
    status: 503, retryAfterSeconds: 90, response: { headers: { authorization: 'secret' } },
  }); } });
  const { res, done } = call(run);
  await done;
  assert.equal(res.statusCode, 503);
  assert.equal(res.headers['Retry-After'], '90');
  assert.deepEqual(res.data, { code: 'SCHEMATIC_METADATA_FAILED', retryable: true, message: 'OpenAI rate limit reached.' });
});

test('paid generation is limited to ten attempts per minute per studio', async () => {
  let now = 0;
  const run = handler({ now: () => now });
  for (let i = 0; i < 10; i++) { const request = call(run); await request.done; assert.equal(request.res.statusCode, 200); }
  const limited = call(run); await limited.done;
  assert.equal(limited.res.statusCode, 429);
  now = 60000;
  const next = call(run); await next.done;
  assert.equal(next.res.statusCode, 200);
});

test('closing client aborts provider work and prevents a late response', async () => {
  const entered = deferred();
  let signal;
  const run = handler({ generate: async (input) => {
    signal = input.signal;
    entered.resolve();
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    return metadata;
  } });
  const pending = call(run);
  await entered.promise;
  pending.res.emit('close');
  await pending.done;
  assert.equal(signal.aborted, true);
  assert.equal(pending.res.data, undefined);
});
