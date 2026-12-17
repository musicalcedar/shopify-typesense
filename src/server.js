import 'dotenv/config';
import { createServer } from 'node:http';
import { config, validateConfig, isRailway } from './lib/config.js';
import { transformProduct } from './lib/transform.js';
import { ensureCollection, importDocuments, getCollectionStats } from './lib/typesense.js';
import { prepareProductSync, purgeUnpublishedProducts } from './lib/sync-products.js';
import { getAllReviews } from './lib/judgeme.js';

let syncing = false;

async function runSync({ incremental = false, drop = false, purge = true, force = false } = {}) {
  if (syncing) return { error: 'Sync already running', status: 409 };
  syncing = true;
  incremental = incremental && !drop;

  try {
    validateConfig();

    console.log('[sync] Starting', incremental ? 'incremental' : 'full', 'sync', drop ? '(dropping collection)' : '');
    console.log('[sync] Typesense:', config.typesense.protocol + '://' + config.typesense.host + ':' + config.typesense.port);

    const updatedAfter = incremental ? new Date(Date.now() - 2 * 60 * 60 * 1000) : null;
    const [snapshot, ratingsMap] = await Promise.all([
      prepareProductSync({ updatedAfter, purge, drop }),
      getAllReviews(),
    ]);
    const { products } = snapshot;
    console.log('[sync] Fetched', products.length, 'products from Shopify');

    const transformed = products.map(p => transformProduct(p, ratingsMap)).filter(Boolean);
    if (drop && (transformed.length === 0 || transformed.length !== snapshot.publishedIds.size)) {
      throw new Error('Shopify no devolvió todos los documentos necesarios para recrear la colección');
    }
    await ensureCollection({ drop });
    const { imported, failed } = await importDocuments(transformed);

    let purgeResult = null;
    if (purge && !drop && failed === 0) {
      purgeResult = await purgeUnpublishedProducts(snapshot, { force });
      if (purgeResult.aborted) {
        console.warn('[sync] Purge skipped:', purgeResult.reason);
      } else if (purgeResult.deleted > 0) {
        console.log('[sync] Purged', purgeResult.deleted, 'stale docs:', purgeResult.ids.join(', '));
      }
    }

    const stats = await getCollectionStats();

    console.log('[sync] Done — imported:', imported, 'failed:', failed, 'total:', stats.num_documents);

    return {
      status: 200,
      result: {
        mode: incremental ? 'incremental' : 'full',
        fetched: products.length,
        imported,
        failed,
        purged: purgeResult ? purgeResult.deleted : null,
        purgeSkipped: purge && failed > 0 ? 'document import failed' : purgeResult?.reason,
        totalIndexed: stats.num_documents,
      },
    };
  } catch (err) {
    console.error('[sync] Failed:', err.message);
    return { status: 500, error: err.message };
  } finally {
    syncing = false;
  }
}

function json(res, statusCode, data) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function authenticate(req) {
  const secret = config.server.syncSecret;
  if (!secret) return false;
  const auth = req.headers['authorization'];
  return auth === `Bearer ${secret}`;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const path = url.pathname;

  try {
    if (path === '/health' && req.method === 'GET') {
      json(res, 200, { status: 'ok' });
      return;
    }

    if (path === '/status' && req.method === 'GET') {
      try {
        const stats = await getCollectionStats();
        json(res, 200, {
          typesense: 'connected',
          collection: 'products',
          documents: stats.num_documents,
          created: new Date(stats.created_at * 1000).toISOString(),
        });
      } catch (err) {
        json(res, 503, { typesense: 'error', message: err.message });
      }
      return;
    }

    if (path === '/sync' && req.method === 'POST') {
      if (!authenticate(req)) {
        json(res, 401, { error: 'Unauthorized' });
        return;
      }

      if (url.searchParams.get('reset') === 'true') {
        syncing = false;
        json(res, 200, { message: 'Lock reset' });
        return;
      }

      const incremental = url.searchParams.get('mode') === 'watch';
      const drop = url.searchParams.get('drop') === 'true';
      const purge = url.searchParams.get('purge') !== 'false';
      const force = url.searchParams.get('force') === 'true';
      const syncResult = await runSync({ incremental, drop, purge, force });
      json(res, syncResult.status || 200, syncResult.error ? { error: syncResult.error } : syncResult.result);
      return;
    }

    json(res, 404, { error: 'Not found' });
  } catch (err) {
    console.error('Request error:', err.message);
    json(res, 500, { error: 'Internal server error' });
  }
});

const PORT = config.server.port;

server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  if (isRailway) console.log('Railway environment detected');
});
