/** Cached world sources over the golden fixtures. Missing fixtures throw (tests never skip). */
import { readCatalogSource, readDocsSource, readSaveSource, type CatalogSource, type DocsSource, type SaveSource, type WorldNode, type WorldState } from '../../src/world';
import { fixture, type SaveFile } from '../fixtures';

let docs: DocsSource | undefined;
export function docsSource(): DocsSource {
  docs ??= readDocsSource(fixture('en-US.json'), 'en-US.json');
  return docs;
}

let catalog: CatalogSource | undefined;
export function catalogSource(): CatalogSource {
  catalog ??= readCatalogSource(fixture('node-catalog-1.2.json'), 'node-catalog-1.2.json');
  return catalog;
}

const saves = new Map<string, SaveSource>();
/** A save read with the en-US Docs file. */
export function saveSource(name: SaveFile): SaveSource {
  let s = saves.get(name);
  if (!s) { s = readSaveSource(fixture(name), name, docsSource()); saves.set(name, s); }
  return s;
}

export const EXTRACTABLE = new Set(['resource-node', 'well-satellite']);
export const extractable = (w: WorldState): WorldNode[] => w.nodes.filter((n) => n.kind && EXTRACTABLE.has(n.kind));
export const byId = (w: WorldState): Map<string, WorldNode> => new Map(w.nodes.map((n) => [n.id, n]));

/** Count of nodes per [impure, normal, pure] for each resource. */
export function countsTable(w: WorldState): Record<string, [number, number, number]> {
  return Object.fromEntries(w.resourceCounts.map((c) => [c.resource, [c.impure, c.normal, c.pure]]));
}
