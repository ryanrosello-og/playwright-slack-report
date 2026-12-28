import { mock } from 'bun:test';
import * as fs from 'node:fs';

// Keep the original function. A later fs mock must not call itself.
const readFileSync = fs.readFileSync.bind(fs);
const existsSync = fs.existsSync.bind(fs);
const mocked = {
  ...fs,
  existsSync,
  readFileSync(file, encoding) {
    if (String(file).includes('no-message-config')) {
      throw { code: 'E_NO_MESSAGE' };
    }
    return readFileSync(file, encoding);
  },
};
mock.module('fs', () => mocked);
mock.module('node:fs', () => mocked);

const { default: doPreChecks } =
  await import('../../src/cli/cli_pre_checks.ts');
const result = await doPreChecks(
  process.env.PRECHECK_RESULTS,
  process.env.PRECHECK_CONFIG,
);
console.log(`PRECHECK_RESULT=${JSON.stringify(result)}`);
