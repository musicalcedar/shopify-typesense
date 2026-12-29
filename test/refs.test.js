import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { productRefs } from '../src/lib/refs.js';
import { transformProduct } from '../src/lib/transform.js';

const exec = promisify(execFile);

test('parte las referencias reportadas por guion y por cambio de letra a cifra', () => {
  const cases = {
    'Teclado Casio Casiotone Ct-s300 Con adaptador': ['s300', '300'],
    'Teclado Casio Ct-x800 Con Adaptador': ['x800', '800'],
    'Teclado Casio CT–X800': ['x800', '800'],
    'Redoblante Jinbao Jbs1057': ['1057'],
    'Microfono Warm Audio Wa-47jr-blk': ['47jr', '47jrblk'],
    'Teclado Casio Ct-s1': ['s1'],
  };
  for (const [title, refs] of Object.entries(cases)) assert.deepEqual(productRefs(title), refs, title);
});

test('nunca corta una cifra ni convierte medidas y cantidades en referencias', () => {
  assert.ok(!productRefs('Piano AP-3000').some(ref => ref === '300' || ref === '30'));
  for (const title of ['Pajuela 1.4mm', 'Violin 4/4M', 'Cabina (240W)', 'Parche 12x10', 'Guitarra de 12 cuerdas', 'Bajo Fender 0192940705', '', null]) {
    assert.deepEqual(productRefs(title), [], String(title));
  }
});

test('cada producto sincronizado lleva sus referencias', () => {
  const doc = transformProduct({
    id: 'gid://shopify/Product/1', title: 'Teclado Casio Ct-x800', handle: 'x', images: { edges: [] },
    createdAt: '2024-01-01T00:00:00Z', updatedAt: '2024-01-01T00:00:00Z',
    variants: { edges: [{ node: { price: '1', availableForSale: true } }] },
  });
  assert.deepEqual(doc.refs, ['x800', '800']);
});

async function fakeIndex(t, { hasField = false, numDocuments } = {}) {
  const docs = new Map([
    ['1', { id: '1', title: 'Teclado Casio Ct-s300' }],
    ['2', { id: '2', title: 'Atril negro' }],
    ['3', { id: '3', title: 'Redoblante Jinbao Jbs1057', refs: ['1057'] }],
  ]);
  const fields = [{ name: 'title', type: 'string' }, ...(hasField ? [{ name: 'refs', type: 'string[]' }] : [])];
  const writes = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, 'http://localhost');
    const json = data => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(data)); };
    if (req.method !== 'GET') writes.push({ method: req.method, path: url.pathname, action: url.searchParams.get('action'), body });
    if (url.pathname.endsWith('/export')) return res.end([...docs.values()].map(doc => JSON.stringify(doc)).join('\n'));
    if (url.pathname.endsWith('/import')) {
      const lines = body.trim().split('\n').map(line => JSON.parse(line));
      lines.forEach(doc => Object.assign(docs.get(doc.id), doc));
      return res.end(lines.map(() => '{"success":true}').join('\n'));
    }
    if (url.pathname === '/collections/products' && req.method === 'PATCH') {
      fields.push(...JSON.parse(body).fields);
      return json({ fields });
    }
    if (url.pathname === '/collections/products') return json({ name: 'products', fields, num_documents: numDocuments ?? docs.size });
    return json({ path: url.pathname });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const env = {
    PATH: process.env.PATH, DOTENV_CONFIG_PATH: '/dev/null',
    TYPESENSE_URL: `http://127.0.0.1:${server.address().port}`, TYPESENSE_API_KEY: 'test',
  };
  return { docs, writes, run: (...args) => exec(process.execPath, ['src/index.js', ...args], { env, timeout: 10000 }) };
}

test('la migración simula por defecto y no escribe nada', async t => {
  const index = await fakeIndex(t);
  const { stdout } = await index.run('migrate-refs');
  assert.match(stdout, /por actualizar: 1/);
  assert.match(stdout, /Simulación/);
  assert.deepEqual(index.writes, []);
});

test('la migración aplicada agrega el campo, solo actualiza lo que falta y se puede repetir', async t => {
  const index = await fakeIndex(t);
  await index.run('migrate-refs', '--apply');
  assert.deepEqual(index.writes.map(({ method, action }) => [method, action]), [['PATCH', null], ['POST', 'update']]);
  assert.deepEqual(JSON.parse(index.writes[0].body), { fields: [{ name: 'refs', type: 'string[]', optional: true }] });
  assert.deepEqual(JSON.parse(index.writes[1].body), { id: '1', refs: ['s300', '300'] });
  assert.equal(index.docs.get('1').title, 'Teclado Casio Ct-s300');
  await index.run('migrate-refs', '--apply');
  assert.equal(index.writes.length, 2);
});

test('la copia guarda documentos y reglas sin escribir en el índice ni pisar otra copia', async t => {
  const parent = await mkdtemp(join(tmpdir(), 'tms-backup-'));
  t.after(() => rm(parent, { recursive: true }));
  const index = await fakeIndex(t);
  const dir = join(parent, 'copia');
  await index.run('backup', dir);
  assert.deepEqual((await readdir(dir)).sort(), [
    'documents.jsonl', 'overrides.json', 'presets.json', 'schema.json', 'stopwords.json', 'synonyms.json',
  ]);
  assert.equal((await readFile(join(dir, 'documents.jsonl'), 'utf8')).split('\n').length, 3);
  assert.deepEqual(index.writes, []);
  await assert.rejects(index.run('backup', dir));

  const partial = await fakeIndex(t, { numDocuments: 100 });
  await assert.rejects(partial.run('backup', join(parent, 'parcial')), /copia incompleta/);
  assert.deepEqual(await readdir(parent), ['copia']);
});
