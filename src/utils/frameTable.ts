// src/utils/frameTable.ts
// ============================================================
// MP4 / MOV の「目次」(moov) から、全コマの表示時刻を読む。
//
// なぜ必要か
//   iPhone のスロー撮影は、原本でもコマ間隔が一定ではないことがある。
//   実測した 240fps の動画（iPhone 17）では、1808 コマのうち 704 か所で
//   間隔が 2 倍（8.3ms）に空いていて、平均は 172fps だった。
//   1/fps ずつ進む方式では、空いた所で同じコマを 2 度踏んだり、
//   表示コマの通知（rVFC）が来ない端末では時刻が最大 3.8ms ずれたりする。
//
//   目次には各コマの時刻がすべて書いてある。これを使えば、どのコマが
//   何秒なのかを推定せずに済み、1 コマも落とさずに順に処理できる。
//
// もうひとつの用途 — スロー変換後の動画を見分ける
//   写真アプリから直接選ぶと、スロー効果を焼き込んだ 30fps の動画に
//   変換されて渡される。コマが不規則に間引かれている（実測で原本の
//   1〜3 コマ分）ので、撮影fps で換算しても正しい時刻にならない。
//   1 コマを 1/240 秒として換算すると、加速度が約 4 倍に出る。
// ============================================================

export interface FrameTable {
  /** 各コマの表示開始時刻 [s]（昇順） */
  times: number[];
  /** ふだんのコマ間隔 [s] */
  usualDt: number;
  /** ふだんの間隔から出した fps */
  usualFps: number;
  /** 全体の平均 fps */
  averageFps: number;
  /** 間隔が空いている（コマが抜けている）か所の数 */
  jumps: number;
  /** スロー効果を焼き込んだ動画か。'yes' 確実 / 'maybe' 疑わしい / 'no' */
  converted: 'yes' | 'maybe' | 'no';
}

interface Box { type: string; start: number; end: number }

const text = (v: DataView, p: number): string =>
  String.fromCharCode(v.getUint8(p), v.getUint8(p + 1), v.getUint8(p + 2), v.getUint8(p + 3));

/** 一部分を読む。arrayBuffer が失敗するブラウザがあるので、だめなら FileReader で読む */
const readPart = (file: Blob, from: number, to: number): Promise<ArrayBuffer> => {
  const part = file.slice(from, to);
  const byReader = () => new Promise<ArrayBuffer>((ok, ng) => {
    const r = new FileReader();
    r.onload = () => ok(r.result as ArrayBuffer);
    r.onerror = () => ng(r.error);
    r.readAsArrayBuffer(part);
  });
  return part.arrayBuffer ? part.arrayBuffer().catch(byReader) : byReader();
};

async function readMoov(file: Blob): Promise<DataView | null> {
  let pos = 0;
  while (pos + 8 <= file.size) {
    const head = new DataView(await readPart(file, pos, pos + 16));
    let size = head.getUint32(0);
    const type = text(head, 4);
    if (size === 1 && head.byteLength >= 16) size = Number(head.getBigUint64(8));
    if (size === 0) size = file.size - pos;
    if (size < 8) return null;
    if (type === 'moov') return new DataView(await readPart(file, pos, pos + size));
    pos += size;
  }
  return null;
}

function children(v: DataView, box: { start: number; end: number }): Box[] {
  const out: Box[] = [];
  let p = box.start;
  while (p + 8 <= box.end) {
    let size = v.getUint32(p);
    let head = 8;
    if (size === 1) { size = Number(v.getBigUint64(p + 8)); head = 16; }
    if (size === 0) size = box.end - p;
    if (size < head || p + size > box.end) break;
    out.push({ type: text(v, p + 4), start: p + head, end: p + size });
    p += size;
  }
  return out;
}

function find(v: DataView, box: { start: number; end: number }, ...path: string[]): Box | null {
  let cur: { start: number; end: number } | undefined = box;
  for (const name of path) {
    cur = cur && children(v, cur).find(c => c.type === name);
    if (!cur) return null;
  }
  return cur as Box;
}

const timescaleOf = (v: DataView, box: Box): number =>
  v.getUint32(box.start + (v.getUint8(box.start) === 1 ? 20 : 12));

/** stts（各コマの長さ）と ctts（並べ替え）から、コマごとの時刻を作る */
function mediaTimes(v: DataView, stbl: Box): { t: number; d: number }[] {
  const stts = find(v, stbl, 'stts');
  if (!stts) return [];
  const list: { t: number; d: number }[] = [];
  let t = 0;
  let p = stts.start + 8;
  for (let n = v.getUint32(stts.start + 4); n > 0; n--, p += 8) {
    const count = v.getUint32(p);
    const d = v.getUint32(p + 4);
    for (let i = 0; i < count; i++) { list.push({ t, d }); t += d; }
  }
  const ctts = find(v, stbl, 'ctts');
  if (ctts) {
    let i = 0;
    p = ctts.start + 8;
    for (let n = v.getUint32(ctts.start + 4); n > 0; n--, p += 8) {
      const count = v.getUint32(p);
      const offset = v.getInt32(p + 4);
      for (let k = 0; k < count && i < list.length; k++) list[i++].t += offset;
    }
  }
  return list.sort((a, b) => a.t - b.t);
}

/** elst（編集リスト）。頭を切り詰めた動画の時刻の原点を合わせる */
function readEdits(v: DataView, trak: Box, movieScale: number) {
  const elst = find(v, trak, 'edts', 'elst');
  const out: { at: number; dur: number; media: number }[] = [];
  if (!elst) return out;
  const long = v.getUint8(elst.start) === 1;
  let p = elst.start + 8;
  let at = 0;
  for (let n = v.getUint32(elst.start + 4); n > 0; n--) {
    const dur = (long ? Number(v.getBigUint64(p)) : v.getUint32(p)) / movieScale;
    const media = long ? Number(v.getBigInt64(p + 8)) : v.getInt32(p + 4);
    p += long ? 20 : 12;
    if (media >= 0) out.push({ at, dur, media });
    at += dur;
  }
  return out;
}

/** 音声の長さ [s]。スロー変換後の動画は、映像だけが引き伸ばされて音声より長くなる */
function audioLength(v: DataView, traks: Box[]): number {
  let longest = 0;
  for (const trak of traks) {
    const hdlr = find(v, trak, 'mdia', 'hdlr');
    const mdhd = find(v, trak, 'mdia', 'mdhd');
    if (!hdlr || !mdhd || text(v, hdlr.start + 8) !== 'soun') continue;
    const long = v.getUint8(mdhd.start) === 1;
    const n = long ? Number(v.getBigUint64(mdhd.start + 24)) : v.getUint32(mdhd.start + 16);
    longest = Math.max(longest, n / timescaleOf(v, mdhd));
  }
  return longest;
}

/** iPhone が付ける印。0 は「スローで再生する動画」。無ければ null */
function playbackIntent(v: DataView, moov: { start: number; end: number }): number | null {
  const meta = find(v, moov, 'meta');
  const keys = meta && find(v, meta, 'keys');
  const ilst = meta && find(v, meta, 'ilst');
  if (!keys || !ilst) return null;
  let p = keys.start + 8;
  for (let i = 1, n = v.getUint32(keys.start + 4); i <= n; i++) {
    const size = v.getUint32(p);
    if (size < 8) return null;
    let name = '';
    for (let k = p + 8; k < p + size; k++) name += String.fromCharCode(v.getUint8(k));
    p += size;
    if (name !== 'com.apple.quicktime.full-frame-rate-playback-intent') continue;
    for (let q = ilst.start; q + 8 <= ilst.end; q += Math.max(8, v.getUint32(q))) {
      if (v.getUint32(q + 4) === i) return v.getUint8(q + v.getUint32(q) - 1);
    }
  }
  return null;
}

/** 時刻の並びから、間隔のようすをまとめる */
export function describeTimes(times: number[]) {
  const gaps: number[] = [];
  for (let i = 1; i < times.length; i++) gaps.push(times[i] - times[i - 1]);
  const median = [...gaps].sort((a, b) => a - b)[gaps.length >> 1];
  const normal = gaps.filter(g => g < median * 1.6 && g > median * 0.4);
  const mean = normal.reduce((a, b) => a + b, 0) / normal.length;
  // ほとんどが同じ間隔なら中央値がそのまま答え。目盛りが粗いファイル
  // （240fps を 1/600 秒刻みで書くと 2/600 と 3/600 が交互になる）では平均を使う
  const same = normal.filter(g => Math.abs(g - median) < median * 0.02).length;
  const usualDt = same >= normal.length * 0.6 ? median : mean;
  return {
    usualDt,
    usualFps: Math.round((1 / usualDt) * 100) / 100,
    averageFps: gaps.length / (times[times.length - 1] - times[0]),
    jumps: gaps.filter(g => g > usualDt * 1.5).length,
  };
}

/** 動画ファイルの目次を読む。MP4 / MOV 以外や読めないときは null */
export async function readFrameTable(file: Blob): Promise<FrameTable | null> {
  try {
    const v = await readMoov(file);
    if (!v) return null;
    const moov = { start: 8, end: v.byteLength };
    const mvhd = find(v, moov, 'mvhd');
    if (!mvhd) return null;
    const traks = children(v, moov).filter(b => b.type === 'trak');

    let best: { trak: Box; list: { t: number; d: number }[] } | null = null;
    for (const trak of traks) {
      const hdlr = find(v, trak, 'mdia', 'hdlr');
      const stbl = find(v, trak, 'mdia', 'minf', 'stbl');
      if (!hdlr || !stbl || text(v, hdlr.start + 8) !== 'vide') continue;
      const list = mediaTimes(v, stbl);
      if (!best || list.length > best.list.length) best = { trak, list };
    }
    const mdhd = best && find(v, best.trak, 'mdia', 'mdhd');
    if (!best || !mdhd || best.list.length < 3) return null;

    const scale = timescaleOf(v, mdhd);
    const edits = readEdits(v, best.trak, timescaleOf(v, mvhd));
    const raw: number[] = [];
    if (edits.length > 0) {
      for (const e of edits) {
        for (const f of best.list) {
          const from = (f.t - e.media) / scale;
          if (from + f.d / scale > 1e-6 && (e.dur === 0 || from < e.dur - 1e-6)) {
            raw.push(e.at + Math.max(0, from));
          }
        }
      }
    } else {
      const first = best.list[0].t;
      for (const f of best.list) raw.push((f.t - first) / scale);
    }
    const times = raw.filter((t, i) => i === 0 || t > raw[i - 1] + 1e-7);
    if (times.length < 3) return null;

    const info = describeTimes(times);
    const length = times[times.length - 1] - times[0];
    const audio = audioLength(v, traks);
    let converted: FrameTable['converted'] = 'no';
    if (info.averageFps < 70) {
      if (audio > 0 && audio < length * 0.9) converted = 'yes';
      else if (playbackIntent(v, moov) === 0) converted = 'maybe';
    }
    return { times, ...info, converted };
  } catch (err) {
    console.warn('[frameTable] コマの時刻を読めませんでした:', err);
    return null;
  }
}

/** 時刻 t に画面へ出ているコマの番号 */
export function frameIndexAt(times: number[], t: number): number {
  let lo = 0;
  let hi = times.length - 1;
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    if (times[m] <= t + 1e-5) lo = m; else hi = m - 1;
  }
  return lo;
}

/** t にいちばん近いコマの番号 */
export function nearestFrameIndex(times: number[], t: number): number {
  const i = frameIndexAt(times, t);
  return i + 1 < times.length && times[i + 1] - t < t - times[i] ? i + 1 : i;
}

// ------------------------------------------------------------
// video 要素と目次の対応
//
// seekToFrameTime などは video だけを受け取る。呼び出し側をすべて
// 書き換えずに済むよう、どの video にどの目次が付くかをここで持つ。
// ------------------------------------------------------------

const tables = new WeakMap<HTMLVideoElement, FrameTable>();

export const setFrameTable = (video: HTMLVideoElement, table: FrameTable | null): void => {
  if (table) tables.set(video, table); else tables.delete(video);
};

export const getFrameTable = (video: HTMLVideoElement): FrameTable | null =>
  tables.get(video) ?? null;

/** いま映っているコマの時刻。目次が無ければ currentTime で代用する */
export const shownFrameTime = (video: HTMLVideoElement): number => {
  const table = getFrameTable(video);
  return table ? table.times[frameIndexAt(table.times, video.currentTime)] : video.currentTime;
};

/** 変換後の動画のときに出す文。問題なければ空文字 */
export const convertedMessage = (table: Pick<FrameTable, 'converted'> | null): string => {
  if (table?.converted === 'yes') {
    return 'スロー効果を焼き込んだ、変換後の動画です。コマが不規則に間引かれているため、'
      + '撮影fps を入れても正しい時刻になりません（加速度が約 4 倍に出ることがあります）。'
      + '写真アプリの共有ボタンから「未編集のオリジナルを書き出す」で「ファイル」に保存し、'
      + 'そのファイルを選び直してください。';
  }
  if (table?.converted === 'maybe') {
    return 'スロー効果を焼き込んだ、変換後の動画かもしれません。スローで撮ったものなら、'
      + '写真アプリの共有ボタンから「未編集のオリジナルを書き出す」で「ファイル」に保存し、'
      + 'そのファイルを選び直してください。';
  }
  return '';
};

/** コマ間隔が不ぞろいなときに出す文。そろっていれば空文字 */
export const unevenMessage = (table: Pick<FrameTable, 'jumps' | 'averageFps'> | null): string =>
  table && table.jumps > 0
    ? `コマ間隔が一定ではありません（平均 ${table.averageFps.toFixed(1)} fps、`
      + `間隔が空いた所 ${table.jumps} か所）。時刻は各コマに記録された値を使うので、`
      + 'そのまま解析できます。'
    : '';

/** 目次が読めなかったときに出す文。黙って粗い記録になるのを防ぐ */
export const TABLE_MISSING_MESSAGE =
  'この動画から、各コマの時刻を読み取れませんでした。「全コマ」でもコマが飛び、'
  + '点が少なくなることがあります。ページを再読み込みして、動画を開き直してください。';

/** 時刻が読めていることを示す文 */
export const tableReadMessage = (table: FrameTable): string =>
  `全 ${table.times.length} コマの時刻を読み取りました（平均 ${table.averageFps.toFixed(1)} fps）`;
