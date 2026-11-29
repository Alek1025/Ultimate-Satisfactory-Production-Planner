// Corridor budget dial (SVG). The needle is the player's budget; ticks are tier detents (k lines of
// an unlocked belt or pipe from the Docs file); the hardware cap is the bad-coloured tick. Dragging
// snaps to a detent when close. The dial only sets a number the player chooses.
import { useRef, useState } from 'react';
import { type Detent, dialMax, dialPoint, pointerAngle, angleToValue, snapToDetent } from '../atlas/plan-geometry';
import { formatRate } from '../plan/view';

const W = 220, H = 122, CX = 110, CY = 112, R = 80;

function arc(from: number, to: number, max: number): string {
  const [x0, y0] = dialPoint(from, max, CX, CY, R);
  const [x1, y1] = dialPoint(to, max, CX, CY, R);
  return `M${x0} ${y0} A${R} ${R} 0 0 1 ${x1} ${y1}`;
}

export function Dial({ budget, cap, load, detents, unit, onChange, label }: {
  budget: number | null; cap: number | null; load: number | null; detents: Detent[]; unit: string;
  onChange: (v: number) => void; label: string;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const max = dialMax(detents, budget, cap);
  const shown = drag ?? budget ?? 0;

  const valueAt = (e: { clientX: number; clientY: number }) => {
    const r = svg.current!.getBoundingClientRect();
    const x = ((e.clientX - r.left) / r.width) * W, y = ((e.clientY - r.top) / r.height) * H;
    return snapToDetent(angleToValue(pointerAngle(x, y, CX, CY), max), detents, max);
  };
  const [nx, ny] = dialPoint(shown, max, CX, CY, R - 24);
  // Label only detents far enough apart to stay legible; every detent keeps its tick.
  const labelled: Detent[] = [];
  for (const d of detents) if (!labelled.length || (d.rate - labelled[labelled.length - 1]!.rate) / max > 0.12) labelled.push(d);

  return (
    <svg
      ref={svg} className="dial" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="slider" tabIndex={0}
      aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={shown} aria-valuetext={`${formatRate(shown)} ${unit}`}
      onPointerDown={(e) => { (e.target as Element).setPointerCapture?.(e.pointerId); setDrag(valueAt(e)); }}
      onPointerMove={(e) => { if (drag !== null) setDrag(valueAt(e)); }}
      onPointerUp={() => { if (drag !== null) { onChange(drag); setDrag(null); } }}
      onPointerCancel={() => setDrag(null)}
      onKeyDown={(e) => {
        const step = e.shiftKey ? max / 20 : max / 100;
        const cur = budget ?? 0;
        if (e.key === 'ArrowRight' || e.key === 'ArrowUp') { e.preventDefault(); onChange(Math.min(max, Math.round(cur + step))); }
        if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') { e.preventDefault(); onChange(Math.max(0, Math.round(cur - step))); }
        if (e.key === 'PageUp') { const d = detents.find((x) => x.rate > cur + 1e-9); if (d) onChange(d.rate); }
        if (e.key === 'PageDown') { const d = [...detents].reverse().find((x) => x.rate < cur - 1e-9); if (d) onChange(d.rate); }
      }}
    >
      <path d={arc(0, max, max)} className="dial-track" />
      {cap !== null && cap < max ? <path d={arc(cap, max, max)} className="dial-over" /> : null}
      {shown > 0 ? <path d={arc(0, Math.min(shown, max), max)} className={`dial-fill${cap !== null && shown > cap ? ' bad' : ''}`} /> : null}
      {load !== null && load > 0 ? (() => { const [a, b] = dialPoint(Math.min(load, max), max, CX, CY, R + 9); const [c, d] = dialPoint(Math.min(load, max), max, CX, CY, R - 9); return <path d={`M${a} ${b}L${c} ${d}`} className="dial-load" />; })() : null}
      {detents.map((d) => {
        const [a, b] = dialPoint(d.rate, max, CX, CY, R - 11), [c, e] = dialPoint(d.rate, max, CX, CY, R + 11);
        return <path key={`${d.label}-${d.rate}`} d={`M${a} ${b}L${c} ${e}`} className="dial-tick" />;
      })}
      {labelled.map((d) => {
        const [x, y] = dialPoint(d.rate, max, CX, CY, R + 22);
        const anchor = d.rate / max > 0.85 ? 'end' : d.rate / max < 0.15 ? 'start' : 'middle';
        return <text key={`l-${d.label}-${d.rate}`} x={x} y={y} textAnchor={anchor} className="dial-label">{d.label}</text>;
      })}
      {cap !== null ? (() => { const [a, b] = dialPoint(cap, max, CX, CY, R - 12), [c, e] = dialPoint(cap, max, CX, CY, R + 12); return <path d={`M${a} ${b}L${c} ${e}`} className="dial-cap" />; })() : null}
      {budget !== null || drag !== null ? <path d={`M${CX} ${CY}L${nx} ${ny}`} className="dial-needle" /> : null}
      <circle cx={CX} cy={CY} r={5} className="dial-hub" />
    </svg>
  );
}
