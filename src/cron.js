import 'dotenv/config';
import { validateConfig } from './lib/config.js';
import { transformProduct } from './lib/transform.js';
import { ensureCollection, importDocuments, getCollectionStats } from './lib/typesense.js';
import { prepareProductSync, purgeUnpublishedProducts } from './lib/sync-products.js';
import { getAllReviews } from './lib/judgeme.js';

// Cada ciclo comprueba la publicación. El full vuelve a importar todo el
// catálogo publicado, por defecto a las 00, 06, 12 y 18 UTC.
// Poner FULL_SYNC_EVERY_HOURS en 0 desactiva el full automático.
const FULL_EVERY_HOURS = parseInt(process.env.FULL_SYNC_EVERY_HOURS || '6', 10);

const forcedFull = process.argv.includes('--full') || process.env.SYNC_MODE === 'full';
const scheduledFull = FULL_EVERY_HOURS > 0 && new Date().getUTCHours() % FULL_EVERY_HOURS === 0;
const FULL = forcedFull || scheduledFull;

async function cronSync() {
  const start = Date.now();
  const reason = FULL ? (forcedFull ? 'forced' : `every ${FULL_EVERY_HOURS}h`) : 'hourly';
  console.log(`[cron] ${FULL ? 'Full' : 'Incremental'} sync (${reason}) started at ${new Date().toISOString()}`);

  validateConfig();

  const updatedAfter = FULL ? null : new Date(Date.now() - 2 * 60 * 60 * 1000);
  await ensureCollection();

  const [snapshot, ratingsMap] = await Promise.all([
    prepareProductSync({ updatedAfter }),
    getAllReviews(),
  ]);
  const { products } = snapshot;
  const transformed = products.map(p => transformProduct(p, ratingsMap)).filter(Boolean);
  const { imported, failed } = await importDocuments(transformed);

  if (failed === 0) {
    const purge = await purgeUnpublishedProducts(snapshot);
    if (purge.aborted) {
      console.warn('[cron] Purge skipped:', purge.reason);
    } else if (purge.deleted > 0) {
      console.log(`[cron] Purged ${purge.deleted} stale docs:`, purge.ids.join(', '));
    }
  } else {
    console.warn('[cron] Purge skipped: document import failed');
  }

  const stats = await getCollectionStats();
  const elapsed = ((Date.now() - start) / 1000).toFixed(1);
  console.log(`[cron] Done in ${elapsed}s — fetched: ${products.length}, imported: ${imported}, failed: ${failed}, total: ${stats.num_documents}`);
}

cronSync()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[cron] Sync failed:', err.message);
    process.exit(1);
  });
