import type { ReactNode } from 'react';
import type { EvidenceTier, Layer } from '../../../src/world/types';
import { LAYER_LABEL, TIER_TITLE, tierClass } from '../model';

/** Evidence chip: OBS, DER, INF or N/A. Styled the same everywhere. */
export function Ev({ tier, title }: { tier: EvidenceTier; title?: string }) {
  return <span className={`chip ev ${tierClass(tier)}`} title={title ?? TIER_TITLE[tier]}>{tier}</span>;
}

/** Layer chip: CATALOG, INFERRED, OBSERVED or MANUAL (or a dash when no layer offered a value). */
export function LayerChip({ layer }: { layer: Layer | null }) {
  return layer ? <span className="chip layer">{LAYER_LABEL[layer]}</span> : <span className="muted">—</span>;
}

/** A plain fact chip; `tone` colours its text and border only. */
export function Chip({ children, tone, dot, title, className }: {
  children: ReactNode; tone?: 'ok' | 'bad' | 'na'; dot?: 'ok' | 'warn' | 'bad' | 'off'; title?: string; className?: string;
}) {
  return (
    <span className={`chip${tone ? ` state-${tone}` : ''}${className ? ` ${className}` : ''}`} title={title}>
      {dot ? <span className={`dot${dot === 'off' ? '' : ` ${dot}`}`} /> : null}
      {children}
    </span>
  );
}

export function Conflict({ title }: { title?: string }) {
  return <span className="chip conflict" title={title}>Manual vs Observed</span>;
}
