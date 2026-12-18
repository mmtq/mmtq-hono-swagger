import * as path from 'path';
import * as chokidar from 'chokidar';
import { loadConfig } from '../../config/loader';
import { scanSetup, setupProject, writeOutputs } from '../../core/pipeline';
import { extraSpecFiles } from '../../core/pipeline';
import { printDiagnostics, printUnresolved } from '../report';
import type { GlobalOptions } from '../report';

export async function watchAction(options: GlobalOptions & { verbose?: boolean } = {}) {
  const config = await loadConfig(process.cwd(), options.config);
  const setup = setupProject(config);
  const { project } = setup;
  const outputDir = path.resolve(config.rootDir, config.outputDir);

  // Routes that could not be resolved in the last published docs. A route that is newly unresolvable usually means a
  // file caught mid-edit (e.g. a router whose export is missing for a moment); publishing that would drop it from the docs.
  let published: Set<string> | undefined;
  const unresolvedKeys = (scan: { unresolved: { method: string; path: string; reason?: string }[] }) =>
    scan.unresolved.map(r => `${r.method} ${r.path} ${r.reason ?? ''}`);

  const regenerate = () => {
    try {
      // Re-collects the files each time: in entry mode a change can add or drop imports
      const { scan, document, diagnostics, syntaxErrors } = scanSetup(config, setup);
      if (syntaxErrors.length) {
        // Usually a file saved mid-edit: don't publish half-parsed routes
        const where = syntaxErrors.map(e => `${path.relative(process.cwd(), e.sourceFile ?? '')}:${e.sourceLine ?? ''}`).join(', ');
        console.warn(`[${new Date().toLocaleTimeString()}] Syntax error in ${where}; keeping the previous docs.`);
        return;
      }
      const keys = unresolvedKeys(scan);
      if (published && keys.some(k => !published!.has(k))) {
        console.warn(`[${new Date().toLocaleTimeString()}] Some routes can no longer be resolved; keeping the previous docs (it is probably a file saved mid-edit).`);
        printUnresolved(scan);
        return;
      }
      writeOutputs(document, config);
      published = new Set(keys);
      console.log(`[${new Date().toLocaleTimeString()}] Docs updated: ${scan.resolved.length} route(s).`);
      printUnresolved(scan);
      printDiagnostics(diagnostics, options.verbose);
    } catch (e: any) {
      console.error('Error regenerating docs:', e?.message ?? e);
    }
  };

  console.log('Initial generation...');
  regenerate();

  // Entry mode can reach any file in the project through imports, so watch all source files
  const watched = setup.mode === 'entry' ? ['**/*.{ts,tsx,mts,cts,js,mjs,cjs}'] : config.include ?? ['src/**/*.ts'];
  const watcher = chokidar.watch(watched, {
    cwd: config.rootDir,
    ignored: [
      ...config.exclude,
      '**/node_modules/**',
      '**/.git/**',
      '**/*.d.ts',
      `${path.relative(config.rootDir, outputDir).split(path.sep).join('/')}/**`
    ],
    ignoreInitial: true,
    persistent: true,
    // Editors write in several steps; wait until the file has settled so a half-written file is never scanned
    awaitWriteFinish: { stabilityThreshold: 120, pollInterval: 40 }
  });

  // Extra spec files shown in the selector (e.g. auth.openapi.json) are not source files, but changing one must regenerate
  const specFiles = new Set(extraSpecFiles(config).map(f => f.from));
  if (specFiles.size) watcher.add([...specFiles]);

  let timer: NodeJS.Timeout | undefined;
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(regenerate, 250);
  };

  watcher.on('all', (event, relPath) => {
    const filePath = path.resolve(config.rootDir, relPath);
    if (specFiles.has(filePath)) {
      console.log(`${event}: ${path.relative(config.rootDir, filePath)}`);
      schedule();
      return;
    }
    try {
      const sf = project.getSourceFile(filePath);
      if (event === 'unlink') {
        if (sf) project.removeSourceFile(sf);
      } else if (event === 'change') {
        // Files not in the project yet are picked up by the next collect() if something imports them
        if (sf) sf.refreshFromFileSystemSync();
        else if (setup.mode === 'entry') return;
      } else if (event !== 'add') {
        return;
      }
    } catch (e: any) {
      console.error(`Could not reload ${relPath}: ${e?.message ?? e}`);
      return;
    }
    console.log(`${event}: ${relPath}`);
    schedule();
  });

  console.log('Watching for changes... (Ctrl+C to stop)');
  const stop = () => {
    watcher.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
