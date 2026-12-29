import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import chalk from 'chalk';
import { backupIndex } from '../lib/typesense.js';

/** Copia completa y de solo lectura: documentos, esquema y reglas del buscador. */
export async function backupCommand(dir) {
  try {
    const files = await backupIndex();
    // Falla si la carpeta ya existe: una copia nunca pisa otra.
    await mkdir(dir);
    for (const [name, content] of Object.entries(files)) {
      await writeFile(join(dir, name), content, { flag: 'wx' });
    }
    const total = files['documents.jsonl'].split('\n').filter(Boolean).length;
    console.log(chalk.green(`✅ Copia de ${total} documentos en ${dir}`));
  } catch (err) {
    console.error(chalk.red(`❌ No se pudo hacer la copia: ${err.message}`));
    process.exit(1);
  }
}
