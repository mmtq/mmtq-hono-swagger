import type { Node, TypeChecker } from 'ts-morph';
import type { IRResponse } from '../../core/ir';
import { collectResponses } from './handler-analyzer';
import type { ZodExtractContext } from '../../core/zod-extractor';

/**
 * Returns the responses declared with the `typed(c, Schema, data, status?)` helper inside a handler.
 * Kept for backwards compatibility; the route extractor uses `analyzeHandlers` which also infers `c.json()` responses.
 */
export function extractTypedResponse(handlerNode: Node, _typeChecker?: TypeChecker, zod: ZodExtractContext = {}): IRResponse[] {
  return collectResponses(handlerNode, { zod, inferResponses: false }).filter(r => r.source === 'typed');
}
