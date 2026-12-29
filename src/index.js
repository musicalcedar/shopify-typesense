#!/usr/bin/env node
import 'dotenv/config';
import { program } from 'commander';
import chalk from 'chalk';

import { startCommand } from './commands/start.js';
import { stopCommand } from './commands/stop.js';
import { statusCommand } from './commands/status.js';
import { syncCommand } from './commands/sync.js';
import { checkCommand } from './commands/check.js';
import { dashboardCommand } from './commands/dashboard.js';
import { testSearchCommand } from './commands/test-search.js';
import { uiCommand } from './commands/ui.js';
import { backupCommand } from './commands/backup.js';
import { migrateRefsCommand } from './commands/migrate-refs.js';

program
  .name('shopify-typesense')
  .description('Sincroniza productos de Shopify con Typesense')
  .version('1.0.0');

program
  .command('check')
  .description('Verifica conexión a Shopify, Typesense y variables de entorno')
  .action(checkCommand);

program
  .command('dashboard')
  .description('Levanta la UI web de Typesense Dashboard en http://localhost:8109')
  .action(dashboardCommand);

program
  .command('ui')
  .description('Muestra sinónimos, curaciones y reglas del buscador en http://localhost:8110')
  .option('--port <port>', 'Puerto (default 8110 en local, PORT si está embebida)', (v) => parseInt(v, 10))
  .action(uiCommand);

program
  .command('start')
  .description('Levanta Typesense en Docker (desarrollo local)')
  .action(startCommand);

program
  .command('stop')
  .description('Para el container de Typesense')
  .action(stopCommand);

program
  .command('status')
  .description('Estado del cluster y estadísticas del índice')
  .action(statusCommand);

program
  .command('test-search <query>')
  .description('Prueba una búsqueda directamente contra Typesense')
  .action(testSearchCommand);

program
  .command('sync')
  .description('Sincroniza productos de Shopify a Typesense')
  .option('--watch', 'Reconcilia publicaciones e importa productos nuevos o modificados recientemente')
  .option('--drop', 'Elimina y recrea la colección antes de sincronizar')
  .option('--no-purge', 'No elimina del índice los productos que dejaron de estar publicados')
  .option('--force', 'Ejecuta la purga aunque supere el límite de seguridad')
  .action(syncCommand);

program
  .command('backup <carpeta>')
  .description('Copia documentos, esquema, sinónimos y reglas a una carpeta nueva (solo lectura)')
  .action(backupCommand);

program
  .command('migrate-refs')
  .description('Agrega al índice las partes de cada referencia («s300» de CT-S300); sin --apply solo simula')
  .option('--apply', 'Escribe los cambios en Typesense')
  .action(migrateRefsCommand);

program.parse();
