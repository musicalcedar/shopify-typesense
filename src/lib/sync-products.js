import { confirmUnpublishedIds, getProductCatalog, getPublishedProductDetails, isPublished } from './shopify.js';
import { getAllDocumentIds, purgeStaleDocuments } from './typesense.js';

export async function prepareProductSync({ updatedAfter, purge = true, drop = false, onProgress } = {}) {
  const catalog = await getProductCatalog({ onProgress, checkCount: drop });
  const indexedIds = !drop && (purge || updatedAfter) ? await getAllDocumentIds() : [];
  const indexed = new Set(indexedIds);
  const publishedIds = new Set();
  const toImport = [];

  for (const [id, product] of catalog) {
    if (isPublished(product)) {
      publishedIds.add(id);
      if (!updatedAfter || Date.parse(product.updatedAt) >= updatedAfter || !indexed.has(id)) {
        toImport.push(id);
      }
    }
  }

  const products = await getPublishedProductDetails(toImport, { incremental: !!updatedAfter });
  return { products, indexedIds, publishedIds, catalogSize: catalog.size };
}

export async function purgeUnpublishedProducts({ indexedIds, publishedIds, catalogSize }, { force } = {}) {
  if (catalogSize === 0) {
    return { deleted: 0, aborted: true, reason: 'Catálogo de Shopify vacío — no se purga nada' };
  }

  const candidates = indexedIds.filter(id => !publishedIds.has(id));
  // Una omisión del catálogo no basta para borrar un documento.
  const stale = await confirmUnpublishedIds(candidates);
  return purgeStaleDocuments(stale, indexedIds.length, { force });
}
