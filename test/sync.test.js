import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const product = (id, overrides = {}) => ({
  id: `gid://shopify/Product/${id}`,
  status: 'ACTIVE',
  onlineStoreUrl: `https://example.test/products/${id}`,
  title: `Producto ${id}`,
  handle: String(id),
  createdAt: '2024-01-01T00:00:00Z',
  updatedAt: new Date().toISOString(),
  images: { edges: [] },
  variants: { edges: [{ node: { price: '123', inventoryQuantity: 0, availableForSale: false } }] },
  ...overrides,
});

function page(products, hasNextPage = false, endCursor = products.length ? 'fin' : null) {
  return { data: { products: { edges: products.map(node => ({ node })), pageInfo: { hasNextPage, endCursor } } } };
}

function catalogResponse(products, { listing, details, lookup } = {}) {
  return ({ query, variables }) => {
    if (query.includes('productsCount')) {
      return { data: { productsCount: { count: products.length, precision: 'EXACT' } } };
    }
    if (query.includes('CheckProductVisibility')) {
      const nodes = variables.ids.map(id => products.find(item => item.id === id) || null);
      return lookup ? lookup(nodes, variables) : { data: { nodes } };
    }
    if (!variables.query) return listing ? listing(variables) : page(products);
    const ids = variables.query.match(/\d+/g);
    const matches = products.filter(item => ids ? ids.includes(item.id.split('/').pop()) : item.status === 'ACTIVE');
    return details ? details(matches, variables) : page(matches);
  };
}

async function fixture(t, shopify, indexed = ['1', '2']) {
  const docs = new Map(indexed.map(id => [id, { id }]));
  const deletes = [];
  let deleteFails = false;
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      const url = new URL(req.url, 'http://localhost');

      function json(data, status = 200) {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      }

      if (url.pathname === '/shopify') return json(shopify(JSON.parse(body)));
      if (url.pathname === '/collections/products' && req.method === 'GET') {
        return json({ name: 'products', num_documents: docs.size });
      }
      if (url.pathname === '/collections/products/documents/export') {
        return res.end([...docs.keys()].map(id => JSON.stringify({ id })).join('\n'));
      }
      if (url.pathname === '/collections/products/documents/import') {
        const imported = body.trim().split('\n').map(line => JSON.parse(line));
        imported.forEach(doc => docs.set(doc.id, doc));
        return res.end(imported.map(() => JSON.stringify({ success: true })).join('\n'));
      }
      if (url.pathname === '/collections/products/documents' && req.method === 'DELETE') {
        const ids = url.searchParams.get('filter_by').match(/\d+/g);
        deletes.push(ids);
        if (deleteFails) return json({ message: 'Fallo de borrado simulado' }, 400);
        const num_deleted = ids.filter(id => docs.delete(id)).length;
        return json({ num_deleted });
      }
      return json({ message: `Ruta inesperada: ${req.method} ${url.pathname}` }, 400);
    } catch (error) {
      res.writeHead(400);
      res.end(error.message);
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const preload = `
    const fetchLocal = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      if (new URL(input).hostname !== 'fake-shop.myshopify.com') throw new Error('Destino no simulado');
      return fetchLocal('${base}/shopify', init);
    };
  `;
  const env = {
    PATH: process.env.PATH,
    DOTENV_CONFIG_PATH: '/dev/null',
    SHOPIFY_STORE: 'fake-shop.myshopify.com',
    SHOPIFY_API_VERSION: '2025-10',
    SHOPIFY_ACCESS_TOKEN: 'test',
    TYPESENSE_URL: base,
    TYPESENSE_API_KEY: 'test',
    FULL_SYNC_EVERY_HOURS: '0',
  };
  const importCode = code => ['--import', 'data:text/javascript,' + encodeURIComponent(code)];
  const run = (entry, ...args) => exec(process.execPath, [
    ...importCode(preload), entry, ...args,
  ], { timeout: 10000, env });

  return {
    docs, deletes,
    failDelete(value) { deleteFails = value; },
    run: (...args) => run('src/cron.js', ...args),
    runCli: (...args) => run('src/index.js', 'sync', ...args),
    async startHttp() {
      const code = preload + `
        import { Server } from 'node:http';
        const listen = Server.prototype.listen;
        Server.prototype.listen = function (_port, callback) {
          return listen.call(this, 0, '127.0.0.1', () => {
            callback();
            process.send(this.address().port);
          });
        };
      `;
      const child = fork('src/server.js', { execArgv: importCode(code), env: { ...env, SYNC_SECRET: 'test' }, silent: true });
      t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          const closed = once(child, 'exit');
          child.kill();
          await closed;
        }
      });
      const [port] = await once(child, 'message', { signal: AbortSignal.timeout(5000) });
      return query => fetch(`http://127.0.0.1:${port}/sync?${query}`, {
        method: 'POST', headers: { Authorization: 'Bearer test' }, signal: AbortSignal.timeout(5000),
      });
    },
  };
}

test('el cron incremental retira el borrador y conserva el publicado agotado', async t => {
  const published = product(1);
  const draft = product(2, { status: 'DRAFT', onlineStoreUrl: null });
  const sync = await fixture(t, catalogResponse([published, draft]));
  await sync.run();
  assert.deepEqual([...sync.docs.keys()], ['1']);
  assert.equal(sync.docs.get('1').available, false);
});

test('el incremental retira archivados, eliminados, despublicados y no listados', async t => {
  const products = [
    product(1),
    product(2, { status: 'ARCHIVED', onlineStoreUrl: null }),
    product(4, { onlineStoreUrl: null }),
    product(5, { status: 'UNLISTED' }),
    product(6, { onlineStoreUrl: null }),
  ];
  const sync = await fixture(t, catalogResponse(products), ['1', '2', '3', '4', '5']);
  await sync.run();
  assert.deepEqual(sync.deletes, [['2', '3', '4', '5']]);
  assert.deepEqual([...sync.docs.keys()], ['1']);
  assert.equal(sync.docs.get('1').url, '/products/1');
});

test('un activo republicado reaparece aunque updatedAt siga fuera de la ventana', async t => {
  const republished = product(2, { updatedAt: '2024-01-01T00:00:00Z', onlineStoreUrl: null });
  const sync = await fixture(t, catalogResponse([product(1), republished]));
  await sync.run();
  assert.equal(sync.docs.has('2'), false);
  republished.onlineStoreUrl = 'https://example.test/products/2';
  await sync.run();
  assert.equal(sync.docs.get('2').url, '/products/2');
});

test('el full aplica la misma publicación sin omitir productos agotados', async t => {
  const published = product(1, { updatedAt: '2024-01-01T00:00:00Z' });
  const sync = await fixture(t, catalogResponse([published, product(2, { onlineStoreUrl: null })]));
  await sync.run('--full');
  assert.deepEqual([...sync.docs.keys()], ['1']);
  assert.equal(sync.docs.get('1').available, false);
});

test('espera todas las páginas del catálogo y conserva publicados de la última página', async t => {
  const a = product(1);
  const b = product(2, { updatedAt: '2024-01-01T00:00:00Z' });
  const sync = await fixture(t, catalogResponse([a, b], {
    listing: ({ cursor }) => cursor ? page([b]) : page([a], true, 'primera'),
  }), ['1', '2', '3']);
  await sync.run();
  assert.deepEqual(sync.deletes, [['3']]);
  assert.deepEqual([...sync.docs.keys()], ['1', '2']);
});

test('el catálogo vacío no dispara verificaciones ni borrados', async t => {
  const sync = await fixture(t, catalogResponse([], {
    lookup: () => assert.fail('El catálogo vacío no debe consultar candidatos'),
  }));
  await sync.run();
  assert.deepEqual(sync.deletes, []);
});

test('una respuesta final aparentemente completa no elimina un publicado omitido', async t => {
  const a = product(1);
  const b = product(2);
  const sync = await fixture(t, catalogResponse([a, b], { listing: () => page([a]) }));
  await sync.run();
  assert.deepEqual(sync.deletes, []);
  assert.deepEqual([...sync.docs.keys()], ['1', '2']);
});

test('un fallo a mitad de paginación evita todo borrado', async t => {
  const a = product(1, { status: 'DRAFT', onlineStoreUrl: null });
  const sync = await fixture(t, catalogResponse([a, product(2)], {
    listing: ({ cursor }) => cursor
      ? { ...page([]), errors: [{ message: 'Fallo de página' }] }
      : page([a], true, 'primera'),
  }));
  await assert.rejects(sync.run(), /Fallo de página/);
  assert.deepEqual(sync.deletes, []);
});

test('una página intermedia vacía o un cursor repetido evita todo borrado', async t => {
  for (const next of [page([]), page([product(2)], true, 'primera')]) {
    const draft = product(1, { status: 'DRAFT', onlineStoreUrl: null });
    const sync = await fixture(t, catalogResponse([draft, product(2)], {
      listing: ({ cursor }) => cursor ? next : page([draft], true, 'primera'),
    }));
    await assert.rejects(sync.run(), /página de productos incompleta/);
    assert.deepEqual(sync.deletes, []);
  }
});

test('distingue URL nula de un campo ausente y aborta detalles incompletos', async t => {
  const a = product(1);
  const cases = [
    { listing: () => page([product(2, { onlineStoreUrl: undefined })]) },
    { details: () => page([]) },
  ];
  for (const overrides of cases) {
    const sync = await fixture(t, catalogResponse([a], overrides));
    await assert.rejects(sync.run(), /datos de publicación incompletos|omitió detalles/);
    assert.deepEqual(sync.deletes, []);
  }
});

test('una verificación parcial por ID evita todo borrado', async t => {
  const sync = await fixture(t, catalogResponse([product(1)], {
    lookup: () => ({ data: { nodes: [null] } }),
  }), ['1', '2', '3']);
  await assert.rejects(sync.run(), /verificación de productos incompleta/);
  assert.deepEqual(sync.deletes, []);
});

test('conserva el límite cuando Shopify confirma más de 50 retiradas en un índice pequeño', async t => {
  const indexed = Array.from({ length: 52 }, (_, i) => String(i + 1));
  const sync = await fixture(t, catalogResponse([product(1)]), indexed);
  const result = await sync.run();
  assert.match(result.stderr, /51 borrados supera el límite de 50/);
  assert.deepEqual(sync.deletes, []);
});

test('un borrado fallido se informa y el próximo incremental lo vuelve a intentar', async t => {
  const sync = await fixture(t, catalogResponse([product(1), product(2, { onlineStoreUrl: null })]));
  sync.failDelete(true);
  await assert.rejects(sync.run(), /Fallo de borrado simulado/);
  assert.deepEqual([...sync.docs.keys()], ['1', '2']);
  sync.failDelete(false);
  await sync.run();
  assert.deepEqual(sync.deletes, [['2'], ['2']]);
  assert.deepEqual([...sync.docs.keys()], ['1']);
});

test('la CLI incremental respeta --no-purge y después retira el despublicado', async t => {
  const sync = await fixture(t, catalogResponse([product(1), product(2, { onlineStoreUrl: null })]));
  await sync.runCli('--watch', '--no-purge');
  assert.deepEqual(sync.deletes, []);
  await sync.runCli('--watch');
  assert.deepEqual(sync.deletes, [['2']]);
});

test('la CLI rechaza un --drop con un catálogo parcial antes de tocar la colección', async t => {
  const a = product(1);
  const sync = await fixture(t, catalogResponse([a, product(2)], { listing: () => page([a]) }));
  await assert.rejects(sync.runCli('--drop'), /no coincide con el recuento/);
  assert.deepEqual([...sync.docs.keys()], ['1', '2']);
});

test('el endpoint incremental informa cuántos retiró y respeta purge=false', async t => {
  const sync = await fixture(t, catalogResponse([product(1), product(2, { onlineStoreUrl: null })]));
  const post = await sync.startHttp();
  const disabled = await post('mode=watch&purge=false');
  assert.equal(disabled.status, 200);
  assert.equal((await disabled.json()).purged, null);
  assert.deepEqual(sync.deletes, []);
  const enabled = await post('mode=watch');
  assert.equal(enabled.status, 200);
  assert.equal((await enabled.json()).purged, 1);
  assert.deepEqual(sync.deletes, [['2']]);
});
