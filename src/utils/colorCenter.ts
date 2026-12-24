// src/utils/colorCenter.ts
// ============================================================
// 色のかたまりの重心で、対象の中心を求める。
//
// なぜ必要か
//   テンプレート照合は「最初のコマの見た目」を探し続ける。落ちていく球は、
//   照明の当たり方やブレで写り方が変わるので、照合の位置が少しずつずれる。
//   赤い球の自由落下（iPhone 17・240fps の原本）を同じコマで比べると、
//     照合  … 9.46〜9.54 m/s²
//     重心  … 9.72〜9.86 m/s²
//   点のばらつきはどちらも約 0.5mm で、ずれは見た目では気づけなかった。
//
// 向かない対象
//   白シールのように色味の無いもの、背景と色が近いもの。枠を置いたときに
//   色の差を測り、足りなければ照合へ戻す。
// ============================================================

import { Point, Rect } from '../types';
import { RegionSample } from './frameSource';

/** 対象の色。明るさを除いた色味だけで表す */
export interface ColorModel {
  /** 背景の色味 */
  base: [number, number, number];
  /** 背景から対象へ向かう向き（1 で対象の色、0 で背景の色になる長さ） */
  axis: [number, number, number];
  /** 枠を置いたコマでの面積 [px²] */
  area: number;
}

/** これより色味の差が小さいと、色では追えない */
const MIN_DIFFERENCE = 24;
/** 対象とみなす境目（0 = 背景の色、1 = 対象の色） */
const INSIDE = 0.5;

const median = (a: number[]): number => {
  a.sort((x, y) => x - y);
  return a.length ? a[a.length >> 1] : 0;
};

/** 画素が対象の色にどれだけ近いか */
function likeness(rgba: Uint8ClampedArray, j: number, m: ColorModel): number {
  const l = (rgba[j] + rgba[j + 1] + rgba[j + 2]) / 3;
  return (rgba[j] - l - m.base[0]) * m.axis[0]
    + (rgba[j + 1] - l - m.base[1]) * m.axis[1]
    + (rgba[j + 2] - l - m.base[2]) * m.axis[2];
}

/**
 * 枠の内側と外側の色を比べて、対象の色を決める。
 * @param region 枠より広く切り出した画素
 * @returns 色で分けられなければ null
 */
export function measureColorModel(region: RegionSample, roi: Rect): ColorModel | null {
  const cx = roi.x + roi.width / 2;
  const cy = roi.y + roi.height / 2;
  const inner = Math.min(roi.width, roi.height) * 0.25;
  const target: number[][] = [[], [], []];
  const around: number[][] = [[], [], []];
  for (let r = 0, j = 0; r < region.height; r++) {
    for (let c = 0; c < region.width; c++, j += 4) {
      const dx = Math.abs(region.x0 + c + 0.5 - cx);
      const dy = Math.abs(region.y0 + r + 0.5 - cy);
      const out = dx > roi.width / 2 || dy > roi.height / 2;
      if (!out && Math.hypot(dx, dy) > inner) continue;
      const px = region.rgba;
      const l = (px[j] + px[j + 1] + px[j + 2]) / 3;
      const to = out ? around : target;
      for (let k = 0; k < 3; k++) to[k].push(px[j + k] - l);
    }
  }
  if (target[0].length < 12 || around[0].length < 40) return null;

  const base = around.map(median) as [number, number, number];
  const d = target.map((a, k) => median(a) - base[k]);
  const len2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
  if (len2 < MIN_DIFFERENCE * MIN_DIFFERENCE) return null;
  const model: ColorModel = {
    base, axis: [d[0] / len2, d[1] / len2, d[2] / len2], area: 0,
  };
  const found = findColorCenter(region, model, { x: cx, y: cy });
  // 枠からはみ出すほど広がるなら、背景とつながっている
  if (!found || found.area < 12 || found.area > roi.width * roi.height * 1.2) return null;
  model.area = found.area;
  return model;
}

export interface ColorHit {
  center: Point;
  area: number;
  /** かたまりを囲む範囲（フレーム座標） */
  box: Rect;
}

/** 予測位置にいちばん近い、対象の色のかたまりを探す */
export function findColorCenter(
  region: RegionSample, m: ColorModel, near: Point
): ColorHit | null {
  const { width: w, height: h } = region;
  const n = w * h;
  const like = new Float32Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) like[i] = likeness(region.rgba, j, m);

  const seen = new Uint8Array(n);
  const stack: number[] = [];
  let best: { d: number; area: number; x0: number; x1: number; y0: number; y1: number } | null = null;
  for (let s = 0; s < n; s++) {
    if (seen[s] || like[s] < INSIDE) continue;
    let area = 0; let sx = 0; let sy = 0;
    let x0 = w; let x1 = 0; let y0 = h; let y1 = 0;
    stack.push(s);
    seen[s] = 1;
    while (stack.length) {
      const i = stack.pop() as number;
      const x = i % w;
      const y = (i - x) / w;
      area++; sx += x; sy += y;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      const go = (k: number) => { if (!seen[k] && like[k] >= INSIDE) { seen[k] = 1; stack.push(k); } };
      if (x > 0) go(i - 1);
      if (x < w - 1) go(i + 1);
      if (y > 0) go(i - w);
      if (y < h - 1) go(i + w);
    }
    // 小さなかけらは別のもの。枠を置いたときの 1/4 より小さければ数えない
    if (area < Math.max(8, m.area * 0.25)) continue;
    const d = Math.hypot(region.x0 + sx / area + 0.5 - near.x, region.y0 + sy / area + 0.5 - near.y);
    if (!best || d < best.d) best = { d, area, x0, x1, y0, y1 };
  }
  if (!best) return null;

  // 縁の画素は「どれだけ対象の色か」で重みを付ける。1px より細かく決まる
  let sum = 0; let sx = 0; let sy = 0;
  for (let y = Math.max(0, best.y0 - 2); y <= Math.min(h - 1, best.y1 + 2); y++) {
    for (let x = Math.max(0, best.x0 - 2); x <= Math.min(w - 1, best.x1 + 2); x++) {
      const k = Math.min(1, Math.max(0, (like[y * w + x] - 0.3) / 0.4));
      sum += k; sx += k * (x + 0.5); sy += k * (y + 0.5);
    }
  }
  if (!(sum > 0)) return null;
  return {
    center: { x: region.x0 + sx / sum, y: region.y0 + sy / sum },
    area: best.area,
    box: {
      x: region.x0 + best.x0, y: region.y0 + best.y0,
      width: best.x1 - best.x0 + 1, height: best.y1 - best.y0 + 1,
    },
  };
}
