import chalk from 'chalk';
import { migrateRefs } from '../lib/typesense.js';

export async function migrateRefsCommand({ apply = false }) {
  try {
    const result = await migrateRefs({ apply });
    console.log(`Documentos: ${result.total} · con referencias: ${result.withRefs} · por actualizar: ${result.pending}`);
    console.log(`Campo refs: ${result.hadField ? 'ya existe' : apply ? 'creado' : 'falta crearlo'}`);
    if (!apply) {
      console.log(chalk.yellow('Simulación: no se cambió nada. Usa --apply después de hacer la copia (backup).'));
      return;
    }
    if (result.failed) throw new Error(`${result.failed} documentos no se actualizaron; se puede repetir el comando`);
    console.log(chalk.green(`✅ ${result.updated} documentos actualizados`));
  } catch (err) {
    console.error(chalk.red(`❌ ${err.message}`));
    process.exit(1);
  }
}
