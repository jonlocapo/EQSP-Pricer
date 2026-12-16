import { describe, expect, it } from 'vitest';
import { parseEcbCurve, parToZero } from '../src/services/marketFetch';

/**
 * Treasury CMT yields are semi-annual par yields. `parToZero` turns them into
 * continuously compounded zero rates. Two properties pin it: a flat par curve
 * gives a flat zero curve, and every input bond reprices to par on the output
 * curve. The previous version broke both: it paid a coupon at every earlier
 * QUOTE (so at 3M) and skipped the coupon dates between quotes (years 3, 4).
 */

/** Linear zero interpolation, flat beyond the ends, as parToZero uses it. */
function zAt(curve: { tYears: number; rate: number }[], t: number): number {
  if (t <= curve[0].tYears) return curve[0].rate;
  for (let i = 1; i < curve.length; i++) {
    if (t <= curve[i].tYears) {
      const a = curve[i - 1];
      const b = curve[i];
      return a.rate + ((b.rate - a.rate) * (t - a.tYears)) / (b.tYears - a.tYears);
    }
  }
  return curve[curve.length - 1].rate;
}

/** Price of a T-year bond with semi-annual coupon c on a zero curve. */
function parBondPrice(curve: { tYears: number; rate: number }[], T: number, c: number): number {
  let pv = 0;
  for (let k = 1; k * 0.5 < T - 1e-9; k++) pv += (c / 2) * Math.exp(-zAt(curve, k * 0.5) * k * 0.5);
  return pv + (1 + c / 2) * Math.exp(-zAt(curve, T) * T);
}

const TENORS = [0.25, 1, 2, 5];

describe('parToZero', () => {
  it('maps a flat par curve of coupon bonds to a flat zero curve', () => {
    // Coupon tenors only. A 3M bill quote compounds on a different
    // convention, and the 6M coupon date interpolates toward it, so a curve
    // that starts at 3M is not exactly flat even when every quote is equal.
    const c = 0.04;
    const zeros = parToZero([1, 2, 5].map((t) => ({ tYears: t, rate: c })));
    const expected = 2 * Math.log(1 + c / 2); // semi-annual to continuous
    for (const z of zeros) expect(z.rate).toBeCloseTo(expected, 12);
  });

  it('converts a tenor of six months or less as a single-payment bill', () => {
    const zeros = parToZero(TENORS.map((t) => ({ tYears: t, rate: 0.04 })));
    expect(zeros[0].rate).toBeCloseTo(Math.log(1 + 0.04 * 0.25) / 0.25, 14);
  });

  it('reprices every input par bond to par on the output curve', () => {
    const par = [
      { tYears: 0.25, rate: 0.0439 },
      { tYears: 1, rate: 0.0469 },
      { tYears: 2, rate: 0.0472 },
      { tYears: 5, rate: 0.047 },
    ];
    const zeros = parToZero(par);
    for (const p of par.slice(1)) expect(parBondPrice(zeros, p.tYears, p.rate)).toBeCloseTo(1, 12);
  });

  it('keeps the 2026-12-14 Treasury curve near its par yields', () => {
    // Par 3M 4.39%, 1Y 4.69%, 2Y 4.72%, 5Y 4.70%. The old bootstrap printed a
    // 2Y zero of 7.12% and a 5Y zero of 3.75% from these inputs.
    const zeros = parToZero([
      { tYears: 0.25, rate: 0.0439 },
      { tYears: 1, rate: 0.0469 },
      { tYears: 2, rate: 0.0472 },
      { tYears: 5, rate: 0.047 },
    ]);
    for (const z of zeros) {
      expect(z.rate).toBeGreaterThan(0.043);
      expect(z.rate).toBeLessThan(0.0475);
    }
  });

  it('gives an upward zero curve above an upward par curve', () => {
    const zeros = parToZero([
      { tYears: 0.25, rate: 0.01 },
      { tYears: 1, rate: 0.015 },
      { tYears: 2, rate: 0.02 },
      { tYears: 5, rate: 0.035 },
    ]);
    // On an upward par curve the long zero rate sits ABOVE the par yield.
    expect(zeros[3].rate).toBeGreaterThan(2 * Math.log(1 + 0.035 / 2));
    for (let i = 1; i < zeros.length; i++) expect(zeros[i].rate).toBeGreaterThan(zeros[i - 1].rate);
  });
});

describe('parseEcbCurve', () => {
  it('reads several yield-curve series from one csvdata body, by column name', () => {
    const body = [
      'KEY,FREQ,REF_AREA,CURRENCY,PROVIDER_FM,INSTRUMENT_FM,PROVIDER_FM_ID,DATA_TYPE_FM,TIME_PERIOD,OBS_VALUE,OBS_STATUS',
      'YC.B.U2.EUR.4F.G_N_A.SV_C_YM.SR_1Y,B,U2,EUR,4F,G_N_A,SV_C_YM,SR_1Y,2026-12-15,2.9325542316,A',
      'YC.B.U2.EUR.4F.G_N_A.SV_C_YM.SR_2Y,B,U2,EUR,4F,G_N_A,SV_C_YM,SR_2Y,2026-12-15,2.9213974054,A',
      'YC.B.U2.EUR.4F.G_N_A.SV_C_YM.SR_3M,B,U2,EUR,4F,G_N_A,SV_C_YM,SR_3M,2026-12-15,2.7903201844,A',
      'YC.B.U2.EUR.4F.G_N_A.SV_C_YM.SR_5Y,B,U2,EUR,4F,G_N_A,SV_C_YM,SR_5Y,2026-12-15,2.906384938,A',
    ].join('\n');
    const m = parseEcbCurve(body);
    expect(m.get('SR_3M')).toEqual({ asOf: '2026-12-15', ratePercent: 2.7903201844 });
    expect(m.get('SR_5Y')?.ratePercent).toBe(2.906384938);
    expect(m.size).toBe(4);
  });
});
