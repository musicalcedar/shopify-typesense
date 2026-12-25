import chalk from 'chalk';
import ora from 'ora';
import { validateConfig } from '../lib/config.js';
import { transformProduct } from '../lib/transform.js';
import { ensureCollection, importDocuments, getCollectionStats } from '../lib/typesense.js';
import { prepareProductSync, purgeUnpublishedProducts } from '../lib/sync-products.js';
import { getAllReviews } from '../lib/judgeme.js';

export async function syncCommand({ watch, drop, purge = true, force }) {
  console.log(chalk.bold('\n🔍 shopify-typesense — sync\n'));

  try {
    validateConfig();
  } catch (err) {
    console.error(chalk.red('❌ ' + err.message));
    process.exit(1);
  }

  const isIncremental = watch && !drop;
  const updatedAfter = isIncremental ? new Date(Date.now() - 2 * 60 * 60 * 1000) : null;

  if (isIncremental) {
    console.log(chalk.cyan(`Modo incremental: productos actualizados desde ${updatedAfter.toLocaleString()}\n`));
  } else if (drop) {
    console.log(chalk.yellow('⚠️  Se eliminará y recreará la colección completa.\n'));
  }

  const fetchSpinner = ora('Obteniendo productos de Shopify...').start();
  let snapshot;

  try {
    snapshot = await prepareProductSync({
      updatedAfter,
      purge,
      drop,
      onProgress: (total, page) => {
        fetchSpinner.text = `Obteniendo productos de Shopify... (página ${page}, ${total} hasta ahora)`;
      },
    });
    fetchSpinner.succeed(`${snapshot.products.length.toLocaleString()} productos obtenidos de Shopify.`);
  } catch (err) {
    fetchSpinner.fail('Error al obtener productos de Shopify.');
    console.error(chalk.red(err.message));
    process.exit(1);
  }

  const ratingsSpinner = ora('Obteniendo ratings de Judge.me...').start();
  let ratingsMap;
  try {
    ratingsMap = await getAllReviews();
    ratingsSpinner.succeed(`Ratings obtenidos para ${ratingsMap.size} productos.`);
  } catch (err) {
    ratingsSpinner.warn('No se pudieron obtener ratings de Judge.me: ' + err.message);
    ratingsMap = new Map();
  }

  const transformed = snapshot.products.map(p => transformProduct(p, ratingsMap)).filter(Boolean);
  const skipped = snapshot.products.length - transformed.length;

  if (skipped > 0) {
    console.log(chalk.yellow(`⚠️  ${skipped} productos omitidos (sin variantes).`));
  }

  const collectionSpinner = ora('Verificando colección en Typesense...').start();
  try {
    if (drop && (transformed.length === 0 || transformed.length !== snapshot.publishedIds.size)) {
      throw new Error('Shopify no devolvió todos los documentos necesarios para recrear la colección');
    }
    await ensureCollection({ drop });
    collectionSpinner.succeed(drop ? 'Colección recreada.' : 'Colección lista.');
  } catch (err) {
    collectionSpinner.fail('Error con la colección.');
    console.error(chalk.red(err.message));
    process.exit(1);
  }

  const importSpinner = ora(`Importando ${transformed.length.toLocaleString()} productos a Typesense...`).start();
  let importFailed;
  try {
    const { imported, failed } = await importDocuments(transformed, {
      onProgress: (done, errors, total) => {
        importSpinner.text = `Importando... ${done.toLocaleString()}/${total.toLocaleString()}${errors > 0 ? ` (${errors} errores)` : ''}`;
      },
    });
    importFailed = failed > 0;

    if (failed === 0) {
      importSpinner.succeed(`${imported.toLocaleString()} productos importados correctamente.`);
    } else {
      importSpinner.warn(`${imported.toLocaleString()} importados, ${failed} errores.`);
    }
  } catch (err) {
    importSpinner.fail('Error al importar a Typesense.');
    console.error(chalk.red(err.message));
    process.exit(1);
  }

  if (purge && !drop && importFailed) {
    console.warn(chalk.yellow('Purga omitida: hubo errores al importar.'));
  }
  if (purge && !drop && !importFailed) {
    const purgeSpinner = ora('Buscando documentos obsoletos...').start();
    try {
      const result = await purgeUnpublishedProducts(snapshot, { force });

      if (result.aborted) {
        purgeSpinner.warn('Purga omitida: ' + result.reason);
      } else if (result.deleted === 0) {
        purgeSpinner.succeed('Sin documentos obsoletos.');
      } else {
        purgeSpinner.succeed(`${result.deleted} documentos obsoletos eliminados.`);
        console.log(chalk.dim('   ' + result.ids.join(', ')));
      }
    } catch (err) {
      purgeSpinner.fail('Error al purgar: ' + err.message);
      process.exitCode = 1;
      return;
    }
  }

  // RESUMEN FINAL
  try {
    const stats = await getCollectionStats();
    console.log('\n' + chalk.bold('─'.repeat(50)));
    console.log(chalk.green.bold('✅ Sincronización completada'));
    console.log(chalk.dim(`   Documentos en índice: ${stats.num_documents.toLocaleString()}`));
    console.log(chalk.bold('─'.repeat(50)) + '\n');
  } catch {
    // Stats opcionales, no bloquear
  }
}
