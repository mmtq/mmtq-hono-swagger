import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { writeAtomic } from './json-writer';

export function writeYaml(doc: any, outputDir: string): string {
  const outputPath = path.join(outputDir, 'swagger.yaml');
  fs.mkdirSync(outputDir, { recursive: true });
  // noRefs: never emit YAML anchors/aliases (many OpenAPI tools reject them)
  // skipInvalid: never crash on undefined values
  writeAtomic(outputPath, yaml.dump(doc, { noRefs: true, skipInvalid: true, lineWidth: -1 }));
  return outputPath;
}
