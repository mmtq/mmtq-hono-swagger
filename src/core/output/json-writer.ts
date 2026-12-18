import * as fs from 'fs';
import * as path from 'path';

export function writeJson(doc: any, outputDir: string): string {
  const outputPath = path.join(outputDir, 'openapi.json');
  fs.mkdirSync(outputDir, { recursive: true });
  writeAtomic(outputPath, `${JSON.stringify(doc, null, 2)}\n`);
  return outputPath;
}

/** Writes via a temp file + rename so a server reading the spec never sees a half-written file. */
export function writeAtomic(filePath: string, content: string): void {
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, 'utf-8');
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    // Windows can refuse to replace a file that is open elsewhere: fall back to a direct write
    fs.writeFileSync(filePath, content, 'utf-8');
    fs.rmSync(tmp, { force: true });
  }
}
