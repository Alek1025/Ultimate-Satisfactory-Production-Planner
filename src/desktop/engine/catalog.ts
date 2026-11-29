/**
 * Names and unlock facts for the Charter pickers (`plan:catalog`), from the world base's Docs file
 * and save. Facts only: what exists in the player's Docs file, its label in the file's language,
 * and whether the save has it unlocked (null when there is no save to say).
 */
import type { PlanCatalog } from '../contract';
import { PlanningError, type PlanningInputs } from './planning-adapter';

const byId = <T extends { id: string }>(a: T, b: T) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function buildPlanCatalog(input: PlanningInputs): PlanCatalog {
  const docs = input.docs;
  if (!docs) throw new PlanningError('COMPILE', 'The world base has no Docs file, so there are no item, recipe or generator names to list.');
  const gd = docs.gameData;
  const name = (id: string) => docs.labels.names.get(id) ?? null;
  const save = input.save?.summary ?? null;

  const unlockedRecipes = save ? new Set(save.progression.unlockedRecipes) : null;
  const unlockedBuildables = new Set<string>();
  if (unlockedRecipes) {
    for (const [recipe, placed] of gd.buildRecipes) if (unlockedRecipes.has(recipe)) placed.forEach((b) => unlockedBuildables.add(b));
  }
  const built = (id: string) => (unlockedRecipes ? unlockedBuildables.has(id) : null);

  const items = [...gd.items.values()].map((i) => ({
    id: i.className, name: name(i.className), form: i.form, raw: i.isRawResource, unit: i.form === 'liquid' || i.form === 'gas' ? 'm³' as const : 'items' as const,
  })).sort(byId);

  const recipes: PlanCatalog['recipes'] = [];
  for (const r of gd.recipes.values()) {
    const building = r.producedIn.find((b) => gd.buildings.has(b));
    if (!building) continue;
    recipes.push({
      id: r.className, name: name(r.className), building, buildingName: name(building), alternate: r.isAlternate,
      unlocked: unlockedRecipes ? unlockedRecipes.has(r.className) && unlockedBuildables.has(building) : null,
    });
  }
  recipes.sort(byId);

  const generators = [...gd.generators.values()].map((g) => ({
    id: g.className, name: name(g.className), kind: g.kind, powerMW: g.powerMW, fuels: g.fuels.map((f) => f.item), unlocked: built(g.className),
  })).sort(byId);

  const transports = [...gd.transports.values()].map((t) => ({
    id: t.className, name: name(t.className), medium: t.kind, ratePerMin: t.ratePerMin, unlocked: built(t.className),
  })).sort(byId);

  return { snapshotId: input.worldBase, language: docs.labels.language, items, recipes, generators, transports };
}
