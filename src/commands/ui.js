import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import chalk from 'chalk';
import { config } from '../lib/config.js';
import { getClient } from '../lib/typesense.js';
import { verifySessionToken } from '../lib/shopify-session.js';

const COLLECTION_NAME = 'products';
const PAGE_URL = new URL('../ui/index.html', import.meta.url);

// Copia de los parámetros que manda el tema (tms-shopify-themes/amr). Viven
// en el tema, no en Typesense, así que si se cambian allá hay que reflejarlos
// acá para que el probador busque igual que la tienda.
const THEME_SEARCH = {
  page: {
    source: 'assets/main-search.js',
    params: {
      query_by: 'title,sku,vendor,product_type',
      query_by_weights: '4,3,1,1',
      facet_by: 'price,product_type,vendor,available',
      max_facet_values: 50,
      typo_tokens_threshold: 0,
      sort_by: 'available:desc,_text_match:desc',
    },
  },
  dropdown: {
    source: 'snippets/search-bar.liquid',
    params: {
      query_by: 'title,sku,vendor,product_type',
      query_by_weights: '4,3,1,1',
      facet_by: 'product_type,vendor',
      max_facet_values: 8,
      typo_tokens_threshold: 0,
      filter_by: 'available:=true',
      sort_by: '_text_match:desc,available:desc',
    },
  },
};

// Mismo criterio que ThemeUtils.curationPreset en el tema.
function curationPreset(query) {
  const q = String(query || '').trim().toLowerCase();
  if (!/^[a-záéíóúñü0-9]+$/.test(q)) return null;
  return 'cur-' + q;
}

async function loadState() {
  const client = getClient();
  const collection = client.collections(COLLECTION_NAME);
  const [stats, synonyms, overrides, presets, stopwords] = await Promise.all([
    collection.retrieve(),
    collection.synonyms().retrieve(),
    collection.overrides().retrieve(),
    client.presets().retrieve(),
    client.stopwords().retrieve(),
  ]);
  return {
    host: `${config.typesense.protocol}://${config.typesense.host}:${config.typesense.port}`,
    fetchedAt: new Date().toISOString(),
    documents: stats.num_documents,
    fields: stats.fields.map(f => ({ name: f.name, type: f.type, facet: !!f.facet })),
    synonyms: synonyms.synonyms,
    overrides: overrides.overrides,
    presets: presets.presets,
    stopwords: stopwords.stopwords,
    theme: THEME_SEARCH,
  };
}

function toHit(hit) {
  const d = hit.document;
  return {
    title: d.title,
    vendor: d.vendor,
    product_type: d.product_type,
    available: d.available,
    price: d.price,
  };
}

async function presetExists(name) {
  try {
    await getClient().presets(name).retrieve();
    return true;
  } catch {
    return false;
  }
}

async function runSearch(q) {
  const documents = getClient().collections(COLLECTION_NAME).documents();
  const base = { ...THEME_SEARCH.page.params, q, per_page: 24, facet_by: '' };
  // El tema manda el preset siempre y Typesense ignora uno inexistente; acá
  // solo se compara cuando existe, para no mostrar una curación que no hay.
  const candidate = curationPreset(q);
  const preset = candidate && await presetExists(candidate) ? candidate : null;

  const plain = await documents.search(base);
  let curated = null;
  if (preset) {
    // Igual que el tema: con preset no se manda sort_by, el orden lo pone él.
    const { sort_by, ...withoutSort } = base;
    curated = await documents.search({ ...withoutSort, preset });
  }

  return {
    q,
    preset,
    found: plain.found,
    metadata: (curated || plain).metadata || null,
    plain: plain.hits.map(toHit),
    curated: curated ? curated.hits.map(toHit) : null,
  };
}

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function renderPage(embedded) {
  const html = await readFile(PAGE_URL, 'utf8');
  const appBridge = embedded
    ? `<meta name="shopify-api-key" content="${config.shopifyApp.clientId}">\n` +
      '<script src="https://cdn.shopify.com/shopifycloud/app-bridge.js"></script>'
    : '';
  return html.replace('<!--APP_BRIDGE-->', appBridge);
}

function isAuthorized(req) {
  const match = /^Bearer (.+)$/.exec(req.headers['authorization'] || '');
  return !!match && !!verifySessionToken(match[1], {
    clientId: config.shopifyApp.clientId,
    clientSecret: config.shopifyApp.clientSecret,
    shop: config.shopify.store,
  });
}

export async function uiCommand({ port }) {
  // Embebida: corre publicada (Railway) y cada /api/* exige el ID token de
  // App Bridge. Local: sin Shopify, protegida solo por escuchar en 127.0.0.1.
  const embedded = !!config.shopifyApp.clientSecret;
  if (embedded && (!config.shopifyApp.clientId || !config.shopify.store)) {
    console.error(chalk.red('Faltan SHOPIFY_APP_CLIENT_ID o SHOPIFY_STORE para el modo embebido.'));
    process.exit(1);
  }
  const listenPort = port || (embedded ? config.server.port : 8110);
  const listenHost = embedded ? '0.0.0.0' : '127.0.0.1';

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    try {
      if (url.pathname === '/health') {
        json(res, 200, { status: 'ok' });
        return;
      }
      if (url.pathname === '/') {
        const headers = { 'Content-Type': 'text/html; charset=utf-8' };
        if (embedded) {
          headers['Content-Security-Policy'] =
            `frame-ancestors https://${config.shopify.store} https://admin.shopify.com;`;
        }
        res.writeHead(200, headers);
        res.end(await renderPage(embedded));
        return;
      }
      if (embedded && url.pathname.startsWith('/api/') && !isAuthorized(req)) {
        json(res, 401, { error: 'Unauthorized' });
        return;
      }
      if (url.pathname === '/api/state') {
        json(res, 200, await loadState());
        return;
      }
      if (url.pathname === '/api/search') {
        json(res, 200, await runSearch(url.searchParams.get('q') || '*'));
        return;
      }
      json(res, 404, { error: 'Not found' });
    } catch (err) {
      json(res, 502, { error: err.message });
    }
  });

  server.listen(listenPort, listenHost, () => {
    console.log(chalk.bold('\n🔍 shopify-typesense — ui\n'));
    if (embedded) {
      console.log(chalk.green(`✅ App embebida escuchando en el puerto ${listenPort} (tienda ${config.shopify.store})`));
    } else {
      console.log(chalk.green(`✅ Abre: http://localhost:${listenPort}`));
    }
    console.log(chalk.dim(`   Typesense: ${config.typesense.protocol}://${config.typesense.host}:${config.typesense.port}`));
    console.log(chalk.dim('   Solo lectura. Ctrl+C para salir.\n'));
  });
}
