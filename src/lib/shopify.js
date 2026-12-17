import { createAdminApiClient } from '@shopify/admin-api-client';
import { config } from './config.js';

let client;

function getClient() {
  if (!client) {
    client = createAdminApiClient({
      storeDomain: config.shopify.store,
      apiVersion: config.shopify.apiVersion,
      accessToken: config.shopify.accessToken,
    });
  }
  return client;
}

const VISIBILITY_FIELDS = 'id status onlineStoreUrl';
const PRODUCT_GID = /^gid:\/\/shopify\/Product\/(\d+)$/;
const BATCH_SIZE = 100;
const pause = () => new Promise(r => setTimeout(r, 250));

function productsQuery(fields) {
  return `
  query GetProducts($cursor: String, $query: String, $first: Int!) {
    products(first: $first, after: $cursor, query: $query, sortKey: ID) {
      pageInfo {
        hasNextPage
        endCursor
      }
      edges {
        node { ${fields} }
      }
    }
  }
  `;
}

const CATALOG_QUERY = productsQuery(`${VISIBILITY_FIELDS} updatedAt`);
const PRODUCTS_QUERY = productsQuery(`
  ${VISIBILITY_FIELDS}
  title
  handle
  vendor
  productType
  tags
  descriptionHtml
  createdAt
  updatedAt
  images(first: 1) {
    edges {
      node { url }
    }
  }
  variants(first: 100) {
    edges {
      node {
        sku
        price
        compareAtPrice
        inventoryQuantity
        availableForSale
      }
    }
  }
`);

function productId(product) {
  return PRODUCT_GID.exec(product?.id)?.[1];
}

export function isPublished(product) {
  if (!productId(product) || !['ACTIVE', 'ARCHIVED', 'DRAFT', 'UNLISTED'].includes(product.status) ||
      (product.onlineStoreUrl !== null && !(typeof product.onlineStoreUrl === 'string' && product.onlineStoreUrl))) {
    throw new Error('Shopify devolvió datos de publicación incompletos');
  }
  return product.status === 'ACTIVE' && product.onlineStoreUrl !== null;
}

async function request(document, variables) {
  const response = await getClient().request(document, { variables });
  if (response.errors || !response.data) {
    throw new Error(`Shopify API error: ${JSON.stringify(response.errors || 'sin datos')}`);
  }
  return response.data;
}

async function fetchProducts(document, { query, first = 250, onProgress } = {}) {
  const allProducts = new Map();
  const seenCursors = new Set();
  let cursor = null;
  let page = 0;

  while (true) {
    page++;
    const { products } = await request(document, { cursor, query, first });
    const { hasNextPage, endCursor } = products?.pageInfo || {};
    if (!Array.isArray(products?.edges) || typeof hasNextPage !== 'boolean') {
      throw new Error('Shopify devolvió una página de productos incompleta');
    }
    const invalidCursor = typeof endCursor !== 'string' || !endCursor || seenCursors.has(endCursor);
    if (products.edges.length > 0 ? invalidCursor : hasNextPage || cursor) {
      throw new Error('Shopify devolvió una página de productos incompleta');
    }

    for (const edge of products.edges) {
      const node = edge?.node;
      isPublished(node);
      const id = productId(node);
      if (allProducts.has(id) || !Number.isFinite(Date.parse(node.updatedAt))) {
        throw new Error('Shopify devolvió un producto duplicado o incompleto');
      }
      allProducts.set(id, node);
    }

    if (onProgress) onProgress(allProducts.size, page);
    if (!hasNextPage) return allProducts;
    seenCursors.add(endCursor);
    cursor = endCursor;
    await pause();
  }
}

export async function getProductCatalog({ onProgress, checkCount } = {}) {
  const catalog = await fetchProducts(CATALOG_QUERY, { onProgress });
  if (checkCount) {
    const { productsCount } = await request('{ productsCount(limit: null) { count precision } }');
    if (productsCount?.precision !== 'EXACT' || productsCount.count !== catalog.size) {
      throw new Error('El catálogo de Shopify no coincide con el recuento necesario para recrear la colección');
    }
  }
  return catalog;
}

export async function getPublishedProductDetails(ids, { incremental } = {}) {
  if (ids.length === 0) return [];
  const details = incremental ? new Map() : await fetchProducts(PRODUCTS_QUERY, { query: 'status:active' });
  if (incremental) {
    for (let i = 0; i < ids.length; i += BATCH_SIZE) {
      if (i > 0) await pause();
      const batch = ids.slice(i, i + BATCH_SIZE);
      const query = batch.map(id => `id:${id}`).join(' OR ');
      const products = await fetchProducts(PRODUCTS_QUERY, { query, first: batch.length });
      for (const id of batch) details.set(id, products.get(id));
    }
  }

  return ids.map(id => {
    const product = details.get(id);
    if (!product) throw new Error('Shopify omitió detalles de un producto publicado');
    return product;
  }).filter(isPublished);
}

const VISIBILITY_QUERY = `
  query CheckProductVisibility($ids: [ID!]!) {
    nodes(ids: $ids) { ... on Product { ${VISIBILITY_FIELDS} } }
  }
`;

export async function confirmUnpublishedIds(candidates) {
  const stale = [];
  for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
    if (i > 0) await pause();
    const batch = candidates.slice(i, i + BATCH_SIZE);
    const { nodes } = await request(VISIBILITY_QUERY, { ids: batch.map(id => `gid://shopify/Product/${id}`) });
    if (!Array.isArray(nodes) || nodes.length !== batch.length) {
      throw new Error('Shopify devolvió una verificación de productos incompleta');
    }
    nodes.forEach((node, index) => {
      const id = batch[index];
      if (node === null) {
        stale.push(id);
      } else {
        if (productId(node) !== id) throw new Error('Shopify devolvió un ID inesperado al verificar productos');
        if (!isPublished(node)) stale.push(id);
      }
    });
  }
  return stale;
}
