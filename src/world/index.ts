/**
 * World module (M1): read the player's Docs file, save and CatalogPack, and compose them into a
 * JSON-serializable WorldState with an evidence tier and provenance on every node field.
 *
 * Entry points, from simplest to most granular:
 * - `importWorld({docsPath?, savePath?, catalogPath?, expectedCatalogHash?, manual?})`: async, reads files.
 * - `importWorldFromBytes({docs?, save?, catalog?, expectedCatalogHash?, manual?})`: sync, from bytes.
 * - `readDocsSource` / `readSaveSource` / `readCatalogSource` + `composeWorld`: read each input
 *   once and recompose cheaply (e.g. switching snapshots reuses the parsed Docs and catalog).
 *
 * Every input failure throws `WorldImportError` (with `code` and `source`); a CatalogPack whose
 * SHA-256 differs from `expectedCatalogHash` is rejected with code 'catalog-hash-mismatch'.
 * With no inputs at all the result is the empty world (the plain coordinate grid).
 */
import { readFile } from 'node:fs/promises';
import { composeWorld } from './compose';
import { readCatalogSource, readDocsSource, readSaveSource, WorldImportError, type CatalogSource, type DocsSource, type SaveSource } from './sources';
import type { ManualEntry, WorldState } from './types';

export * from './types';
export { composeWorld, type ComposeInput } from './compose';
export { makeManualEntry, parseManualEntries } from './manual';
export {
  readCatalogSource, readDocsSource, readSaveSource, WorldImportError,
  type CatalogSource, type DocsSource, type ExtractorLink, type SaveSource, type WorldImportErrorCode,
} from './sources';

export interface ImportWorldOptions {
  docsPath?: string;
  savePath?: string;
  catalogPath?: string;
  /** SHA-256 the project pinned for the CatalogPack; a different file is rejected. */
  expectedCatalogHash?: string;
  /** Manual entries (validated; raw JSON from IPC or the project file is fine). */
  manual?: ManualEntry[] | unknown;
}

export interface NamedBytes {
  bytes: Uint8Array;
  /** File name (or path); the Docs locale is taken from it, e.g. "en-US.json". */
  name: string;
}

export interface ImportWorldBytesInput {
  docs?: NamedBytes;
  save?: NamedBytes;
  catalog?: NamedBytes;
  expectedCatalogHash?: string;
  manual?: ManualEntry[] | unknown;
}

async function readInput(path: string | undefined, source: 'docs' | 'save' | 'catalog'): Promise<NamedBytes | undefined> {
  if (path === undefined) return undefined;
  try {
    return { bytes: new Uint8Array(await readFile(path)), name: path };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    throw new WorldImportError(
      code === 'ENOENT' ? `File not found: ${path}` : `Could not read ${path}: ${(e as Error).message}`,
      code === 'ENOENT' ? 'file-not-found' : 'read-failed', source,
    );
  }
}

export function importWorldFromBytes(input: ImportWorldBytesInput = {}): WorldState {
  // Catalog first: a hash mismatch is rejected before the expensive Docs and save parses.
  const catalog: CatalogSource | null = input.catalog ? readCatalogSource(input.catalog.bytes, input.catalog.name, input.expectedCatalogHash) : null;
  const docs: DocsSource | null = input.docs ? readDocsSource(input.docs.bytes, input.docs.name) : null;
  const save: SaveSource | null = input.save ? readSaveSource(input.save.bytes, input.save.name, docs ?? undefined) : null;
  return composeWorld({ docs, save, catalog, manual: input.manual ?? [] });
}

export async function importWorld(options: ImportWorldOptions = {}): Promise<WorldState> {
  const [docs, save, catalog] = await Promise.all([
    readInput(options.docsPath, 'docs'),
    readInput(options.savePath, 'save'),
    readInput(options.catalogPath, 'catalog'),
  ]);
  return importWorldFromBytes({
    ...(docs ? { docs } : {}),
    ...(save ? { save } : {}),
    ...(catalog ? { catalog } : {}),
    ...(options.expectedCatalogHash !== undefined ? { expectedCatalogHash: options.expectedCatalogHash } : {}),
    manual: options.manual ?? [],
  });
}
