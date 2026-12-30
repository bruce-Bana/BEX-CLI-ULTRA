#!/usr/bin/env node
import { main } from './src/cli.js';
import { clean } from './src/ui.js';

main().catch((error) => {
  console.error(`bex: ${clean(error.message)}`);
  process.exit(1);
});
