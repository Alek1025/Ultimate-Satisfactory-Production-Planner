// Display names for ClassNames, from the plan catalog (the player's Docs file) and the World State.
import type { PlanCatalog } from '../../../src/desktop/contract';
import type { WorldState } from '../../../src/world/types';
import { resourceNames } from '../model';

export function catalogNames(catalog: PlanCatalog | null, world: WorldState | null): Map<string, string> {
  const m = resourceNames(world);
  if (!catalog) return m;
  for (const i of catalog.items) if (i.name) m.set(i.id, i.name);
  for (const r of catalog.recipes) if (r.name) m.set(r.id, r.name);
  for (const g of catalog.generators) if (g.name) m.set(g.id, g.name);
  for (const t of catalog.transports) if (t.name) m.set(t.id, t.name);
  return m;
}

/** The unit a goal of this item is measured in. */
export function itemUnit(catalog: PlanCatalog | null, id: string): 'items/min' | 'm³/min' {
  return catalog?.items.find((i) => i.id === id)?.unit === 'm³' ? 'm³/min' : 'items/min';
}
