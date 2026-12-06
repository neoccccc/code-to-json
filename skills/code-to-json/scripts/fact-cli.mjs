#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const realScriptDir = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
const cliEntry = path.resolve(realScriptDir, '../../../packages/fact-cli/fact-cli.mjs');

await import(pathToFileURL(cliEntry).href);
