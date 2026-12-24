// src/utils/resample.ts
// ============================================================
// 不ぞろいな間隔のデータを、等間隔にそろえてから平滑化する。
//
// Butterworth も Savitzky-Golay も「点は等間隔に並んでいる」ことが前提。
// コマが抜けた動画の位置をそのまま渡すと、4.2ms の間と 8.3ms の間を
// 同じ 1 歩として扱うので、速度の変わり方が歪む。
//
// そこで、いったん等間隔の格子へ直線で補間し、平滑化してから、
// 元のコマの時刻の値を読み戻す。もともと等間隔ならそのまま渡すので、
// 通常の動画の結果はこれまでと 1 桁も変わらない。
// ============================================================

import { autoFilter, medianDt } from './butterworth';

/** (x, y) の折れ線を、位置 at で読む（x は昇順） */
function readAt(x: number[], y: number[], at: number[]): number[] {
  let j = 0;
  return at.map(p => {
    while (j < x.length - 2 && x[j + 1] < p) j++;
    const w = x[j + 1] - x[j];
    const f = w > 0 ? Math.min(1, Math.max(0, (p - x[j]) / w)) : 0;
    return y[j] + (y[j + 1] - y[j]) * f;
  });
}

/** 間隔が ±25% に収まっているか */
export function isUniform(t: number[], dt = medianDt(t)): boolean {
  for (let i = 1; i < t.length; i++) {
    if (Math.abs(t[i] - t[i - 1] - dt) > dt * 0.25) return false;
  }
  return true;
}

/**
 * 等間隔を前提とする平滑化を、不ぞろいなデータにも正しくかける。
 * @param smooth 等間隔の系列を受け取り、同じ長さの系列を返す関数
 */
export function smoothOnGrid(
  t: number[], values: number[], smooth: (v: number[]) => number[]
): number[] {
  const n = values.length;
  const dt = medianDt(t);
  if (n < 4 || !(dt > 0) || isUniform(t, dt)) return smooth(values);
  const steps = Math.round((t[n - 1] - t[0]) / dt);
  // 長い空白をまたぐ記録では格子が膨らみすぎるので、手を出さない
  if (steps < 3 || steps > n * 20) return smooth(values);
  const grid = Array.from({ length: steps + 1 }, (_, i) => t[0] + ((t[n - 1] - t[0]) * i) / steps);
  return readAt(grid, smooth(readAt(t, values, grid)), t);
}

/** 遮断周波数を自動で選ぶ Butterworth を、不ぞろいなデータにもかける */
export function autoSmooth(
  t: number[], values: number[], dt: number
): { values: number[]; cutoff: number } {
  let cutoff = 0;
  const out = smoothOnGrid(t, values, v => {
    const r = autoFilter(v, dt);
    cutoff = r.cutoff;
    return r.values;
  });
  return { values: out, cutoff };
}
