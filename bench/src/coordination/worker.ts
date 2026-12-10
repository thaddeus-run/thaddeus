// One service process of `bench coordination`, started by the command:
//   bun src/coordination/worker.ts <config.json> <process> <incarnation>
// It runs its agents and writes its result as JSON to stdout.

import { readFileSync } from 'node:fs';

import { type Config, runProcess } from './agents';

const [configPath = '', index = '0', incarnation = '0'] = process.argv.slice(2);
const config = JSON.parse(readFileSync(configPath, 'utf8')) as Config;
const result = await runProcess(config, Number(index), Number(incarnation));
process.stdout.write(JSON.stringify(result));
