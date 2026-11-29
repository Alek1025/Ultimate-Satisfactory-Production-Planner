/**
 * Renderer-safe planning API: schemas, the Checker, Atlas view data and receipts. No Node APIs
 * (zod only). The full API, including the compiler and content hash (node:crypto), is in
 * ./index.ts.
 */
export * from './schema';
export type * from './types';
export { analyze, isBlocking, type Analysis, type ResolvedCircuit, type ResolvedCorridor } from './analyze';
export { checkPlan, describeNetwork, sortFindings } from './check';
export { corridorHardware, corridorLengthM, elevationFlag, horizontalDistanceM, type CorridorHardware } from './geometry';
export { compareOptions, recheck, sensitivity, summarizeAllocation } from './receipt';
