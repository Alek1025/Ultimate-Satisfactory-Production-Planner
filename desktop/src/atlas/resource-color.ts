const hues: Readonly<Record<string, number>> = {
  Desc_OreIron_C: 210,
  Desc_OreCopper_C: 24,
  Desc_Stone_C: 53,
  Desc_Coal_C: 250,
  Desc_OreGold_C: 43,
  Desc_RawQuartz_C: 325,
  Desc_Sulfur_C: 69,
  Desc_OreBauxite_C: 3,
  Desc_OreUranium_C: 105,
  Desc_SAM_C: 280,
  Desc_LiquidOil_C: 300,
  Desc_NitrogenGas_C: 156,
  Desc_Water_C: 187,
};

export function resourceColor(resource: string | null, dark: boolean): string | undefined {
  if (!resource) return undefined;
  const hue = hues[resource] ?? [...resource].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) % 360, 0);
  return `hsl(${hue} 72% ${dark ? 68 : 36}%)`;
}
