/**
 * Planning on the golden fixtures (en-US Docs, the 1.2 CatalogPack, obsidian-gears.sav). Missing
 * fixtures throw MissingFixtureError: these tests never skip.
 */
import { describe, expect, it } from 'vitest';
import { resolveNodes } from '../../src/gamedata/node-catalog';
import { buildPlanningProblem } from '../../src/solver/problem';
import { createInProcessSolverPort, runSolve, type PlanningProblem, type SolveFinal } from '../../src/solver';
import { composeWorld, type WorldState } from '../../src/world';
import { checkPlan, compilePlan, describeNetwork, planContentHash, summarizeAllocation } from '../../src/planning';
import { gameData, nodeCatalog, saveSummary } from '../fixtures';
import { catalogSource, docsSource, saveSource } from '../world/support';
import { backend } from '../solver/helpers';

const SAVE = 'obsidian-gears.sav';
let cached: { problem: PlanningProblem; world: WorldState } | undefined;
function inputs() {
  if (!cached) {
    const s = saveSummary(SAVE);
    cached = {
      problem: buildPlanningProblem(gameData(), s, resolveNodes(s, gameData(), nodeCatalog())),
      world: composeWorld({ docs: docsSource(), save: saveSource(SAVE), catalog: catalogSource() }),
    };
  }
  return cached;
}

describe('generators from Docs', () => {
  it('derives fuel, water and waste rates from item energy values', () => {
    // No fixture save has fuel or nuclear power yet: unlock every recipe in a copy of the summary.
    const s = structuredClone(saveSummary(SAVE));
    s.progression.unlockedRecipes = [...gameData().recipes.keys(), ...gameData().buildRecipes.keys()];
    const all = buildPlanningProblem(gameData(), s, resolveNodes(s, gameData(), nodeCatalog()));
    expect(inputs().problem.generators!.map((x) => x.id)).toEqual(['Build_GeneratorBiomass_Automated_C', 'Build_GeneratorCoal_C']);
    const g = new Map(all.generators!.map((x) => [x.id, x]));
    const fuel = (gen: string, item: string) => g.get(gen)!.fuels.find((f) => f.item === item)!;
    expect(fuel('Build_GeneratorCoal_C', 'Desc_Coal_C')).toEqual({
      item: 'Desc_Coal_C', fuelPerMin: 15, supplemental: { item: 'Desc_Water_C', perMin: 45 }, byproduct: null,
    });
    expect(fuel('Build_GeneratorFuel_C', 'Desc_LiquidFuel_C').fuelPerMin).toBeCloseTo(20, 9);
    const rod = fuel('Build_GeneratorNuclear_C', 'Desc_NuclearFuelRod_C');
    expect(rod.fuelPerMin).toBeCloseTo(0.2, 12);
    expect(rod.supplemental).toEqual({ item: 'Desc_Water_C', perMin: 240 });
    expect(rod.byproduct!.item).toBe('Desc_NuclearWaste_C');
    expect(rod.byproduct!.perMin).toBeCloseTo(10, 9);
    expect(g.has('Build_GeneratorGeoThermal_C')).toBe(false);
  });

  it('lists unlocked belt and pipe tiers slowest first, one per rate', () => {
    const tiers = inputs().problem.transportTiers!;
    const belts = tiers.filter((t) => t.kind === 'belt').map((t) => t.ratePerMin);
    expect(belts).toEqual([...belts].sort((a, b) => a - b));
    expect(new Set(belts).size).toBe(belts.length);
    expect(belts.at(-1)).toBe(inputs().problem.transport.belt!.ratePerMin);
  });
});

describe('a two-site network on obsidian-gears', () => {
  const IRON = 'Desc_OreIron_C';
  const COAL = 'Desc_Coal_C';
  function network() {
    const { world } = inputs();
    const iron = world.nodes.find((n) => n.kind === 'resource-node' && n.resource === IRON && n.purity === 'pure' && n.position)!;
    const coal = world.nodes.filter((n) => n.kind === 'resource-node' && n.resource === COAL && n.position && n.purity);
    const [x, y, z] = iron.position!;
    return {
      sites: [
        { id: 'pit', name: 'North Pit', position: [x, y, z], claimRadiusM: 1, allowedRecipes: [] },
        { id: 'foundry', name: 'Foundry', position: [x + 200000, y, z] },
      ],
      corridors: [{ id: 'trunk', name: 'North Trunk', from: 'pit', to: 'foundry', medium: 'belt', budgetPerMin: 120 }],
      claims: [{ node: coal[0]!.id, site: 'pit' }],
      circuits: [{ id: 'grid', sites: ['foundry'], generators: [{ site: 'foundry', generator: 'Build_GeneratorCoal_C', fuel: COAL }] }],
      ironNode: iron.id,
    };
  }
  const charter = { goals: [{ id: 'g1', item: 'Desc_IronPlate_C', site: 'foundry', cells: { p1: { rate: 60 } } }], options: { integerPass: 'on' } };

  it('checks, compiles, solves and passes the whole-building recheck', async () => {
    const { problem, world } = inputs();
    const { ironNode, ...net } = network();
    const findings = checkPlan({ charter, network: net, world, problem });
    expect(findings.filter((f) => f.severity === 'bad')).toEqual([]);
    const view = describeNetwork({ charter, network: net, world, problem });
    expect(view.nodes.filter((n) => n.candidates.length).map((n) => n.id).sort()).toEqual([ironNode, net.claims[0]!.node].sort());
    expect(view.corridors[0]!.lengthM).toBeCloseTo(2000, 6);
    expect(view.corridors[0]!.capPerMin).toBe(problem.transport.belt!.ratePerMin);

    const out = compilePlan({
      charter, network: net, world, problem,
      context: {
        docsModel: gameData().contentHash, catalog: catalogSource().record.sha256, worldSnapshot: world.id,
        planRevision: planContentHash({ charter, network: net, worldBase: world.id }), constants: gameData().constants,
      },
    });
    if (!out.ok) throw new Error(out.findings.map((f) => f.message).join('\n'));
    const final = (await runSolve(createInProcessSolverPort(backend), out.plan.spec)) as SolveFinal;
    expect(final.type).toBe('final');
    const r = final.result!;
    expect(r.status).toBe('optimal');
    expect(r.pass).toBe('integer');
    const grid = r.network!.circuits[0]!;
    expect(grid.generatedMW).toBeGreaterThan(0);
    expect(grid.generators.every((g) => g.site === 'foundry' && g.fuel === COAL)).toBe(true);
    // Fuel from the claimed coal node crosses the trunk to the foundry's generators.
    expect(r.network!.corridors[0]!.flows.map((f) => f.item)).toContain(COAL);
    expect(r.network!.nodes.map((n) => n.id)).toContain(net.claims[0]!.node);

    const receipt = summarizeAllocation(out.plan, final);
    expect(receipt.wholeBuilding.state).toBe('passed');
    expect(receipt.goals).toMatchObject({ met: 1, total: 1 });
    expect(receipt.fingerprint).toBe(out.plan.fingerprint);
  });
});
