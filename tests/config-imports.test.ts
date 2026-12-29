import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { loadConfig } from '../src/index';

describe('a config that imports other source files', () => {
  // Inside the repo, so that `zod` resolves
  const dir = fs.mkdtempSync(path.join(__dirname, '.config-'));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('loads named imports, default imports and default exports', async () => {
    fs.writeFileSync(path.join(dir, 'info.ts'), `
      import { z } from 'zod';
      import * as fsModule from 'fs';
      import yaml from 'js-yaml';
      export const title: string = z.string().parse('From a module');
      export const extras = [typeof fsModule.existsSync, typeof yaml.dump];
      export default '2.0.0';`);
    fs.writeFileSync(path.join(dir, 'openapi.config.ts'), `
      import version, { title, extras } from './info';
      export default { info: { title, version, description: extras.join() } };`);
    const config = await loadConfig(dir);
    expect(config.info).toMatchObject({ title: 'From a module', version: '2.0.0', description: 'function,function' });
  });
});
