const Schematic = require('../models/schematic');
const Collection = require('../models/collection');
const PersonalState = require('../models/schematicPersonalState');
const { objectId, editableCollection } = require('./collectionMembership');
const { tagFilterIds, tagSearchCondition, resolveAssetTags } = require('./studioTags');
const {
  captureActor, personalStorageReady, requirePersonalStorage,
  personalReadTransaction, publicPersonalState,
} = require('./schematicPersonalState');

const SCHEMATIC_LIST_PROJECTION = {
  _id: 1, name: 1, description: 1, tag_ids: 1, created_at: 1, last_updated: 1,
  project_id: 1, __v: 1,
  original_file_name: 1, 'image.key': 1,
  'blur_hash.hash': 1, 'blur_hash.width': 1, 'blur_hash.height': 1,
};
const PERSONAL_PROJECTION = {
  schematic_id: 1, is_favorite: 1, favorited_at: 1,
  retrieval_count: 1, last_retrieved_at: 1, revision: 1, _id: 0,
};
const PERSONAL_VIEWS = {
  favorites: {
    match: { is_favorite: true }, sort: { favorited_at: -1, schematic_id: 1 },
    index: 'personal_actor_favorites',
  },
  'frequently-used': {
    match: { retrieval_count: { $gt: 0 } },
    sort: { retrieval_count: -1, last_retrieved_at: -1, schematic_id: 1 }, index: 'personal_actor_usage',
  },
};

function badQuery(message) { return Object.assign(new Error(message), { status: 400 }); }

function parseSchematicListQuery(query) {
  const view = query.view === undefined ? 'library' : query.view;
  if (view !== 'library' && view !== 'favorites' && view !== 'frequently-used') throw badQuery('Unsupported schematic view.');
  for (const key of ['page', 'pageSize', 'search', 'collections', 'ids', 'project']) {
    if (query[key] !== undefined && typeof query[key] !== 'string') throw badQuery(`Invalid ${key} query.`);
  }
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const pageSize = Math.min(100, Math.max(1, parseInt(query.pageSize, 10) || 100));
  if (!Number.isSafeInteger(page * pageSize)) throw badQuery('Invalid page query.');
  const collectionIds = (query.collections || '').split(',').map((value) => value.trim()).filter(Boolean).map(objectId);
  let ids;
  if (query.ids !== undefined) {
    const values = query.ids.split(',');
    if (!values.length || values.length > 100 || new Set(values).size !== values.length) throw badQuery('Request 1–100 unique schematic IDs.');
    ids = values.map(objectId);
  }
  const projectFilter = query.project === undefined ? undefined : require('./schematicProjects').parseProjectFilter(query.project);
  return { view, page, pageSize, search: query.search?.trim() || '', collectionIds, ...(ids ? { ids } : {}),
    ...(projectFilter ? { projectFilter } : {}) };
}

async function schematicListFilter(studioId, readableIds, query, parsed, session) {
  const filter = { studio_id: studioId, ...parsed.projectFilter };
  if (parsed.collectionIds.length) {
    const readable = new Set((readableIds || []).map((value) => String(value).toLowerCase()));
    const ids = parsed.collectionIds.filter((id) => readable.has(String(id)));
    const collections = await Collection.find({ _id: { $in: ids } }).select('schematics').session(session ?? null).lean();
    const members = new Map();
    for (const collection of collections) {
      for (const value of collection.schematics || []) {
        const id = objectId(String(value));
        members.set(String(id), id);
      }
    }
    filter._id = { $in: [...members.values()] };
  }
  if (parsed.search) Object.assign(filter, await tagSearchCondition(studioId, parsed.search, session));
  if (parsed.ids) {
    const members = filter._id?.$in;
    filter._id = { $in: members ? parsed.ids.filter((id) => members.some((member) => String(member) === String(id))) : parsed.ids };
  }
  const tagIds = await tagFilterIds(studioId, query, session);
  if (tagIds !== undefined) filter.tag_ids = { $in: tagIds };
  return filter;
}

function actorScope(context) {
  return { studio_id: context.studio._id, actor_kind: context.kind, actor_id: context.actorId };
}

function listMetadata(id, row) {
  const metadata = publicPersonalState(id, row);
  delete metadata.schematic_id;
  return metadata;
}

async function personalRows(scope, ids, session) {
  if (ids.length > 100) throw badQuery('Request at most 100 personal states.');
  if (!ids.length) return new Map();
  const rows = await PersonalState.find({ ...scope, schematic_id: { $in: ids } })
    .select(PERSONAL_PROJECTION).session(session ?? null).lean();
  return new Map(rows.map((row) => [String(row.schematic_id), row]));
}

async function enrichPersonalPage(req, assets, studioId, session) {
  if (!personalStorageReady(req) || !assets.length) return assets;
  const captured = captureActor(req);
  const rows = await personalRows({ studio_id: studioId, actor_kind: captured.kind, actor_id: captured.actorId }, assets.map((asset) => asset._id), session);
  return assets.map((asset) => ({ ...asset, ...listMetadata(asset._id, rows.get(String(asset._id))) }));
}

async function signSchematicPage(assets) {
  return Promise.all(assets.map(async (asset) => {
    asset = { ...asset, project_id: asset.project_id ?? null, __v: asset.__v ?? 0 };
    if (!asset.image?.key) return asset;
    const { generatePresignedGetUrl } = require('./S3');
    return { ...asset, image: { key: asset.image.key, url: await generatePresignedGetUrl(asset.image.key) } };
  }));
}

function personalListPipeline(scope, filter, { view, page, pageSize }) {
  const definition = PERSONAL_VIEWS[view];
  if (!definition) throw badQuery('Unsupported personal schematic view.');
  return [
    { $match: { ...scope, ...definition.match } },
    { $sort: definition.sort },
    { $project: PERSONAL_PROJECTION },
    { $lookup: {
      from: Schematic.collection.name, localField: 'schematic_id', foreignField: '_id',
      pipeline: [{ $match: filter }, { $project: SCHEMATIC_LIST_PROJECTION }], as: 'asset',
    } },
    { $unwind: '$asset' },
    { $facet: {
      totalCount: [{ $count: 'value' }],
      schematics: [
        { $skip: (page - 1) * pageSize }, { $limit: pageSize },
        { $replaceRoot: { newRoot: { $mergeObjects: ['$asset', {
          is_favorite: { $ifNull: ['$is_favorite', false] }, favorited_at: { $ifNull: ['$favorited_at', null] },
          retrieval_count: { $ifNull: ['$retrieval_count', 0] }, last_retrieved_at: { $ifNull: ['$last_retrieved_at', null] },
          personal_revision: { $ifNull: ['$revision', 0] },
        }] } } },
      ],
    } },
  ];
}

async function getPersonalSchematics(req, parsed = parseSchematicListQuery(req.query)) {
  requirePersonalStorage(req);
  const result = await personalReadTransaction(req, async (context, session) => {
    await require('./schematicProjects').authorizeProjectQuery(req, parsed, context, session);
    const filter = await schematicListFilter(context.studio._id, context.owner.collections, req.query, parsed, session);
    let members;
    if (req.query.membershipCollectionId !== undefined) {
      const { collection } = await editableCollection({ user: context.actor }, req.query.membershipCollectionId, {
        context: { ownerUser: context.owner, studio: context.studio }, includeMembers: true, session,
      });
      members = new Set((collection.schematics || []).map(String));
    }
    async function read(page) {
      const [result] = await PersonalState.aggregate(personalListPipeline(actorScope(context), filter, { ...parsed, page }))
        .hint(PERSONAL_VIEWS[parsed.view].index).session(session).option({ maxTimeMS: 10000 });
      return { schematics: result.schematics, totalCount: result.totalCount[0]?.value || 0, page, pageSize: parsed.pageSize };
    }
    let data = await read(parsed.page);
    const lastPage = Math.max(1, Math.ceil(data.totalCount / parsed.pageSize));
    if (data.page > lastPage) data = await read(lastPage);
    data.schematics = await resolveAssetTags(data.schematics, context.studio._id, session);
    if (members) data.schematics = data.schematics.map((asset) => ({ ...asset, isInCollection: members.has(String(asset._id)) }));
    return data;
  });
  return { ...result, schematics: await signSchematicPage(result.schematics) };
}

async function getScopedLibrarySchematics(req, parsed) {
  require('./schematicProjects').requireSchematicProjects(req);
  const result = await personalReadTransaction(req, async (context, session) => {
    await require('./schematicProjects').authorizeProjectQuery(req, parsed, context, session);
    const filter = await schematicListFilter(context.studio._id, context.owner.collections, req.query, parsed, session);
    const totalCount = await Schematic.countDocuments(filter).session(session);
    const rows = await Schematic.find(filter).select(SCHEMATIC_LIST_PROJECTION)
      .sort({ created_at: -1, _id: -1 }).skip((parsed.page - 1) * parsed.pageSize).limit(parsed.pageSize).session(session).lean();
    const enriched = await enrichPersonalPage(req, rows, context.studio._id, session);
    const schematics = await resolveAssetTags(enriched, context.studio._id, session);
    if (req.query.membershipCollectionId !== undefined) {
      const { collection } = await editableCollection({ user: context.actor }, req.query.membershipCollectionId, {
        context: { ownerUser: context.owner, studio: context.studio }, includeMembers: true, session,
      });
      const members = new Set((collection.schematics || []).map(String));
      for (const row of schematics) row.isInCollection = members.has(String(row._id));
    }
    return { schematics, totalCount, page: parsed.page, pageSize: parsed.pageSize };
  });
  return { ...result, schematics: await signSchematicPage(result.schematics) };
}

async function getPersonalMetadata(req, values) {
  requirePersonalStorage(req);
  if (!Array.isArray(values) || !values.length || values.length > 100) throw badQuery('Request between 1 and 100 unique schematic IDs.');
  const ids = values.map(objectId);
  if (new Set(ids.map(String)).size !== ids.length) throw badQuery('Schematic IDs must be unique.');
  return personalReadTransaction(req, async (context, session) => {
    const assets = await Schematic.find({ studio_id: context.studio._id, _id: { $in: ids } }).select('_id').session(session).lean();
    const available = new Set(assets.map((asset) => String(asset._id)));
    const accessible = ids.filter((id) => available.has(String(id)));
    const rows = await personalRows(actorScope(context), accessible, session);
    return {
      personalStates: accessible.map((id) => publicPersonalState(id, rows.get(String(id)))),
      unavailableIds: ids.filter((id) => !available.has(String(id))).map(String),
    };
  });
}

module.exports = {
  SCHEMATIC_LIST_PROJECTION, PERSONAL_VIEWS, parseSchematicListQuery, schematicListFilter,
  enrichPersonalPage, signSchematicPage, personalListPipeline, getPersonalSchematics, getPersonalMetadata,
  getScopedLibrarySchematics,
};
