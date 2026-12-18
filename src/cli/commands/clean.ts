import * as fs from 'fs';
import * as path from 'path';
import { loadConfig } from '../../config/loader';
import type { GlobalOptions } from '../report';

export async function cleanAction(options: GlobalOptions = {}) {
  const config = await loadConfig(process.cwd(), options.config);
  const outputDir = path.resolve(config.rootDir, config.outputDir);

  // Never delete the project itself or one of its parents (e.g. outputDir: '.' or '..')
  const relative = path.relative(outputDir, config.rootDir);
  if (relative === '' || !relative.startsWith('..') && !path.isAbsolute(relative)) {
    throw new Error(`Refusing to delete ${outputDir}: it contains the project directory. Point outputDir at a dedicated folder.`);
  }

  if (fs.existsSync(outputDir)) {
    fs.rmSync(outputDir, { recursive: true, force: true });
    console.log(`Cleaned ${path.relative(process.cwd(), outputDir) || outputDir}`);
  } else {
    console.log(`${path.relative(process.cwd(), outputDir) || outputDir} does not exist. Nothing to clean.`);
  }
}
