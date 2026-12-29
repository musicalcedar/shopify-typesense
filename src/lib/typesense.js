import Typesense from 'typesense';
import { config } from './config.js';
import { productRefs } from './refs.js';

const COLLECTION_NAME = 'products';

// Tope de ids por filter_by en un delete, para no armar una URL desmedida.
const DELETE_BATCH_SIZE = 100;

// Borrados permitidos sin importar el tamaño del índice, para que la
// salvaguarda por porcentaje no estorbe en índices chicos de desarrollo.
const MIN_SAFE_DELETES = 50;

// Partes de la referencia sin su prefijo; ver refs.js.
const REFS_FIELD = { name: 'refs', type: 'string[]', optional: true };

const SCHEMA = {
  name: COLLECTION_NAME,
  fields: [
    { name: 'id',              type: 'string'   },
    { name: 'title',           type: 'string'   },
    { name: 'handle',          type: 'string'   },
    { name: 'vendor',          type: 'string',  facet: true  },
    { name: 'product_type',    type: 'string',  facet: true  },
    { name: 'price',           type: 'int64'    },
    { name: 'price_max',       type: 'int64'    },
    { name: 'compare_at_price',type: 'int64',   optional: true },
    { name: 'price_range',     type: 'string',  facet: true  },
    { name: 'tags',            type: 'string[]', facet: true  },
    { name: 'sku',             type: 'string[]', optional: true },
    REFS_FIELD,
    { name: 'url',             type: 'string',  index: false },
    { name: 'image',           type: 'string',  index: false },
    { name: 'description',     type: 'string',  optional: true },
    { name: 'available',       type: 'bool',    facet: true  },
    { name: 'inventory',       type: 'int32'    },
    { name: 'rating',          type: 'float',   optional: true },
    { name: 'reviews_count',   type: 'int32',   optional: true },
    { name: 'created_at',      type: 'int64'    },
    { name: 'updated_at',      type: 'int64'    },
  ],
  default_sorting_field: 'created_at',
};

let _client;

export function getClient() {
  if (!_client) {
    _client = new Typesense.Client({
      nodes: [{
        host:     config.typesense.host,
        port:     config.typesense.port,
        protocol: config.typesense.protocol,
      }],
      apiKey: config.typesense.apiKey,
      connectionTimeoutSeconds: 10,
    });
  }
  return _client;
}

export async function ensureCollection({ drop = false } = {}) {
  const client = getClient();

  if (drop) {
    try {
      await client.collections(COLLECTION_NAME).delete();
    } catch {
      // No existía, ok
    }
  }

  try {
    await client.collections(COLLECTION_NAME).retrieve();
  } catch {
    // No existe, crearla
    await client.collections().create(SCHEMA);
  }
}

export async function importDocuments(documents, { onProgress, action = 'upsert' } = {}) {
  const client = getClient();
  const batchSize = 200;
  let imported = 0;
  let failed = 0;

  for (let i = 0; i < documents.length; i += batchSize) {
    const batch = documents.slice(i, i + batchSize);

    const results = await client
      .collections(COLLECTION_NAME)
      .documents()
      .import(batch, { action });

    results.forEach(r => {
      if (r.success) imported++;
      else failed++;
    });

    if (onProgress) onProgress(imported, failed, documents.length);

    await new Promise(r => setTimeout(r, 100));
  }

  return { imported, failed };
}

export async function getCollectionStats() {
  const client = getClient();
  return client.collections(COLLECTION_NAME).retrieve();
}

export async function healthCheck() {
  const client = getClient();
  return client.health.retrieve();
}

/**
 * Devuelve los ids de todos los documentos del índice.
 * Usa export en vez de search para no toparse con el límite de paginación.
 */
export async function getAllDocumentIds() {
  const client = getClient();

  let jsonl;
  try {
    jsonl = await client.collections(COLLECTION_NAME).documents().export({ include_fields: 'id' });
  } catch (err) {
    if (err.name === 'ObjectNotFound') return [];
    throw err;
  }

  if (!jsonl) return [];

  return jsonl
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const { id } = JSON.parse(line);
      if (typeof id !== 'string' || !/^\d+$/.test(id)) throw new Error('ID inválido en la exportación de Typesense');
      return id;
    });
}

/**
 * Borra solo los IDs que Shopify confirmó como no publicados o inexistentes.
 * Conserva el límite de seguridad para retiradas masivas.
 */
export async function purgeStaleDocuments(stale, indexed, { maxDeleteRatio = 0.03, force = false } = {}) {
  if (stale.length === 0) {
    return { deleted: 0, stale: 0, indexed };
  }

  const limit = Math.max(MIN_SAFE_DELETES, Math.floor(indexed * maxDeleteRatio));
  if (!force && stale.length > limit) {
    return {
      deleted: 0,
      stale: stale.length,
      indexed,
      aborted: true,
      reason: `${stale.length} borrados supera el límite de ${limit} (${maxDeleteRatio * 100}% del índice). Revisa que el fetch de Shopify haya sido completo; usa force para saltarte esto.`,
    };
  }

  const client = getClient();
  let deleted = 0;
  for (let i = 0; i < stale.length; i += DELETE_BATCH_SIZE) {
    const batch = stale.slice(i, i + DELETE_BATCH_SIZE);
    const result = await client
      .collections(COLLECTION_NAME)
      .documents()
      .delete({ filter_by: `id:=[${batch.join(',')}]` });
    if (!Number.isInteger(result?.num_deleted) || result.num_deleted < 0 || result.num_deleted > batch.length) {
      throw new Error('Typesense devolvió un recuento de borrado inválido');
    }
    deleted += result.num_deleted;
    await new Promise(r => setTimeout(r, 100));
  }

  return { deleted, stale: stale.length, indexed, ids: stale };
}

/** Lee todo lo necesario para reconstruir el índice. No escribe en Typesense. */
export async function backupIndex() {
  const client = getClient();
  const collection = client.collections(COLLECTION_NAME);
  const [schema, documents, synonyms, overrides, presets, stopwords] = await Promise.all([
    collection.retrieve(),
    collection.documents().export(),
    collection.synonyms().retrieve(),
    collection.overrides().retrieve(),
    client.presets().retrieve(),
    client.stopwords().retrieve(),
  ]);
  const count = documents.split('\n').filter(Boolean).length;
  // El catálogo puede moverse durante la lectura, pero nunca quedar vacío o a medias.
  if (!count || count < schema.num_documents * 0.99) {
    throw new Error(`copia incompleta: ${count} de ${schema.num_documents} documentos`);
  }
  const json = value => JSON.stringify(value, null, 2);
  return {
    'schema.json': json(schema),
    'documents.jsonl': documents,
    'synonyms.json': json(synonyms),
    'overrides.json': json(overrides),
    'presets.json': json(presets),
    'stopwords.json': json(stopwords),
  };
}

/**
 * Agrega `refs` a la colección existente y lo llena desde los títulos ya
 * indexados. No recrea la colección ni borra documentos, y se puede repetir.
 */
export async function migrateRefs({ apply = false } = {}) {
  const client = getClient();
  const collection = client.collections(COLLECTION_NAME);
  const schema = await collection.retrieve();
  const hadField = schema.fields.some(field => field.name === REFS_FIELD.name);

  const jsonl = await collection.documents().export({ include_fields: 'id,title,refs' });
  const docs = jsonl.split('\n').filter(Boolean).map(line => JSON.parse(line));
  const updates = docs
    .map(doc => ({ id: doc.id, refs: productRefs(doc.title), current: doc.refs }))
    .filter(({ refs, current }) => JSON.stringify(refs) !== JSON.stringify(current || []))
    .map(({ id, refs }) => ({ id, refs }));

  const result = {
    hadField, total: docs.length, pending: updates.length,
    withRefs: docs.filter(doc => productRefs(doc.title).length).length,
    updated: 0, failed: 0,
  };
  if (!apply) return result;

  if (!hadField) await collection.update({ fields: [REFS_FIELD] });
  // `update` solo toca documentos existentes: no revive los que el cron retire.
  const { imported, failed } = await importDocuments(updates, { action: 'update' });
  return { ...result, updated: imported, failed };
}
