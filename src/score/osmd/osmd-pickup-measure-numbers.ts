// src/score/osmd/osmd-pickup-measure-numbers.ts
//
// OSMD never prints "1" on the first measure of a system, but when the
// system starts with a pickup (measure 0 / implicit), it still prints "1"
// on the first full measure. Hide every measure number in the first two
// measures of the first system in that case. Later systems are left alone.
// Call after osmd.render(); do not change measure-number height.
//
// OSMD 2.1.3 exposes MeasureNumberLabels as a getter that returns the
// backing measureNumberLabels array; there is no setter. Mutate that
// array in place and remove the drawn SVG nodes. Never assign the getter.

/* eslint-disable @typescript-eslint/no-explicit-any */

function realValue(value: { RealValue?: number } | null | undefined): number {
  const next = Number(value?.RealValue ?? 0);
  return Number.isFinite(next) ? next : 0;
}

export function isPickupSourceMeasure(source: any): boolean {
  if (!source) return false;
  if (source.ImplicitMeasure || source.ImplicitMeasureFromXml) return true;
  if (Number(source.MeasureNumber) === 0 || Number(source.MeasureNumberXML) === 0) return true;
  const actual = realValue(source.Duration);
  const meter = realValue(source.ActiveTimeSignature);
  return meter > 0.01 && actual + 0.02 < meter;
}

function measureLeft(measure: any): number | null {
  const ps = measure?.PositionAndShape;
  const abs = ps?.AbsolutePosition;
  if (!ps || !abs) return null;
  const x = Number(abs.x);
  if (!Number.isFinite(x)) return null;
  return x + Number(ps.BorderLeft ?? 0);
}

function hideLabel(label: any): void {
  const node = label?.SVGNode;
  if (node?.parentNode) node.parentNode.removeChild(node);
}

export function hideOpeningPickupMeasureNumbers(osmd: any): void {
  try {
    const firstSystem = osmd?.GraphicSheet?.MusicPages?.[0]?.MusicSystems?.[0];
    if (!firstSystem) return;
    const staffMeasures: any[] = firstSystem.StaffLines?.[0]?.Measures ?? [];
    const firstSource = staffMeasures[0]?.parentSourceMeasure;
    if (!isPickupSourceMeasure(firstSource)) return;

    const labels: any[] = firstSystem.MeasureNumberLabels ?? [];
    if (!labels.length) return;

    let cutoff = Infinity;
    if (staffMeasures[2]) {
      const left = measureLeft(staffMeasures[2]);
      if (left != null) cutoff = left;
    }

    for (let i = labels.length - 1; i >= 0; i--) {
      const label = labels[i];
      const x = Number(label?.PositionAndShape?.AbsolutePosition?.x);
      const inOpening = Number.isFinite(x) && x < cutoff;
      if (!inOpening) continue;
      hideLabel(label);
      labels.splice(i, 1);
    }
  } catch (error) {
    console.warn("[OSMD] hideOpeningPickupMeasureNumbers", error);
  }
}