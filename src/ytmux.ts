// Monta faixas tocáveis a partir do que foi entregue ao MediaSource.
// O player anexa pedaços arbitrários (um segmento pode vir em vários appendBuffer), então
// juntamos o fluxo de cada SourceBuffer e o re-separamos em: cabeçalho (init) + segmentos com tempo.
// Suporta MP4 fragmentado (ftyp/moov + moof/mdat) e WebM (EBML/Segment + Clusters).

export interface InChunk {
  ms: number;
  sb: number;
  mime: string;
  data?: Uint8Array;
  abort?: boolean;
}

export interface Unit {
  ts: number; // segundos
  data: Uint8Array;
}

export interface Track {
  kind: "video" | "audio";
  container: "mp4" | "webm";
  mime: string;
  init: Uint8Array;
  units: Unit[]; // ordenados por tempo, sem repetição
}

// ---------- utilidades ----------

function concat(parts: Uint8Array[]): Uint8Array {
  const n = parts.reduce((a, p) => a + p.byteLength, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out;
}

const u32 = (b: Uint8Array, p: number) => ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0;
const fourcc = (b: Uint8Array, p: number) => String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]);

function keyOf(b: Uint8Array) {
  let h = 2166136261;
  for (let i = 0; i < b.length; i++) h = Math.imul(h ^ b[i], 16777619);
  return `${b.length}:${(h >>> 0).toString(16)}`;
}

// ---------- MP4 fragmentado ----------

interface Box {
  type: string;
  start: number;
  size: number;
  header: number;
}

function* mp4Boxes(b: Uint8Array, from: number, to: number): Generator<Box> {
  let p = from;
  while (p + 8 <= to) {
    let size = u32(b, p);
    const type = fourcc(b, p + 4);
    let header = 8;
    if (size === 1) {
      if (p + 16 > to) return;
      size = u32(b, p + 8) * 2 ** 32 + u32(b, p + 12);
      header = 16;
    } else if (size === 0) {
      size = to - p;
    }
    if (size < header || p + size > to) return; // incompleto: para aqui
    yield { type, start: p, size, header };
    p += size;
  }
}

const child = (b: Uint8Array, box: Box, type: string) => {
  for (const c of mp4Boxes(b, box.start + box.header, box.start + box.size)) if (c.type === type) return c;
  return null;
};

function mp4Timescale(init: Uint8Array): number {
  for (const top of mp4Boxes(init, 0, init.length)) {
    if (top.type !== "moov") continue;
    const trak = child(init, top, "trak");
    const mdia = trak && child(init, trak, "mdia");
    const mdhd = mdia && child(init, mdia, "mdhd");
    if (!mdhd) break;
    const c = mdhd.start + mdhd.header;
    return init[c] === 1 ? u32(init, c + 20) : u32(init, c + 12);
  }
  return 1000;
}

function moofTime(b: Uint8Array, moof: Box): number | null {
  const traf = child(b, moof, "traf");
  const tfdt = traf && child(b, traf, "tfdt");
  if (!tfdt) return null;
  const c = tfdt.start + tfdt.header;
  return b[c] === 1 ? u32(b, c + 4) * 2 ** 32 + u32(b, c + 8) : u32(b, c + 4);
}

interface Parsed {
  inits: { init: Uint8Array; units: Unit[] }[];
}

function parseMp4(stream: Uint8Array, out: Parsed) {
  let cur: { init: Uint8Array; units: Unit[]; scale: number } | null = null;
  const initParts: Uint8Array[] = [];
  let unitStart = -1;
  let unitTs = 0;

  const closeUnit = (end: number) => {
    if (cur && unitStart >= 0 && end > unitStart) cur.units.push({ ts: unitTs, data: stream.slice(unitStart, end) });
    unitStart = -1;
  };

  let lastEnd = 0;
  let lastType = "";
  for (const box of mp4Boxes(stream, 0, stream.length)) {
    lastEnd = box.start + box.size;
    lastType = box.type;
    if (box.type === "ftyp" || box.type === "moov") {
      closeUnit(box.start);
      if (box.type === "ftyp") initParts.length = 0;
      initParts.push(stream.slice(box.start, box.start + box.size));
      if (box.type === "moov") {
        const init = concat(initParts);
        cur = { init, units: [], scale: mp4Timescale(init) };
        out.inits.push(cur);
        initParts.length = 0;
      }
    } else if (box.type === "moof") {
      closeUnit(box.start);
      const t = moofTime(stream, box);
      if (cur && t != null) {
        unitStart = box.start;
        unitTs = t / cur.scale;
      }
    } else if (box.type === "mdat") {
      // o mdat pertence ao moof anterior; a unidade fecha quando vier o próximo moof
    }
  }
  // a última unidade só vale se terminou num mdat completo
  if (lastType === "mdat") closeUnit(lastEnd);
}

// ---------- WebM (EBML) ----------

const ID = {
  EBML: 0x1a45dfa3,
  Segment: 0x18538067,
  Info: 0x1549a966,
  TimecodeScale: 0x2ad7b1,
  Tracks: 0x1654ae6b,
  Cluster: 0x1f43b675,
  Timecode: 0xe7,
};
const INIT_IDS = new Set([0x114d9b74, ID.Info, ID.Tracks, 0xec /* Void */, 0x1254c367 /* Tags */, 0x1043a770]);
const SKIP_IDS = new Set([0x1c53bb6b /* Cues */]);

function readId(b: Uint8Array, p: number): [number, number] | null {
  const first = b[p];
  if (first === undefined) return null;
  const len = first >= 0x80 ? 1 : first >= 0x40 ? 2 : first >= 0x20 ? 3 : first >= 0x10 ? 4 : 0;
  if (!len || p + len > b.length) return null;
  let v = 0;
  for (let i = 0; i < len; i++) v = v * 256 + b[p + i];
  return [v, len];
}

// devolve [tamanho, bytes do campo]; tamanho -1 = desconhecido
function readSize(b: Uint8Array, p: number): [number, number] | null {
  const first = b[p];
  if (first === undefined || first === 0) return null;
  let len = 1;
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
  if (p + len > b.length) return null;
  let v = first & (0xff >> len);
  let allOnes = v === 0xff >> len;
  for (let i = 1; i < len; i++) {
    v = v * 256 + b[p + i];
    if (b[p + i] !== 0xff) allOnes = false;
  }
  return [allOnes ? -1 : v, len];
}

function readUint(b: Uint8Array, p: number, n: number) {
  let v = 0;
  for (let i = 0; i < n; i++) v = v * 256 + b[p + i];
  return v;
}

function findNext(b: Uint8Array, from: number, ids: number[]): number {
  for (let p = from; p + 4 <= b.length; p++) {
    const v = u32(b, p);
    if (ids.includes(v)) return p;
  }
  return -1;
}

function clusterTime(b: Uint8Array, start: number, end: number): number | null {
  let p = start;
  while (p < end) {
    const id = readId(b, p);
    if (!id) return null;
    const sz = readSize(b, p + id[1]);
    if (!sz) return null;
    const body = p + id[1] + sz[1];
    if (id[0] === ID.Timecode) return readUint(b, body, sz[0]);
    if (sz[0] < 0) return null;
    p = body + sz[0];
  }
  return null;
}

function timecodeScale(info: Uint8Array): number {
  // info = elemento Info completo
  const id = readId(info, 0)!;
  const sz = readSize(info, id[1])!;
  let p = id[1] + sz[1];
  while (p < info.length) {
    const cid = readId(info, p);
    if (!cid) break;
    const csz = readSize(info, p + cid[1]);
    if (!csz || csz[0] < 0) break;
    const body = p + cid[1] + csz[1];
    if (cid[0] === ID.TimecodeScale) return readUint(info, body, csz[0]);
    p = body + csz[0];
  }
  return 1_000_000;
}

// Segment com tamanho desconhecido: depois de reordenar, o tamanho original deixaria de valer.
const SEGMENT_UNKNOWN = new Uint8Array([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);

function parseWebm(stream: Uint8Array, out: Parsed) {
  let cur: { init: Uint8Array; units: Unit[] } | null = null;
  let initParts: Uint8Array[] | null = null;
  let scale = 1_000_000;
  let p = 0;

  const finishInit = (): { init: Uint8Array; units: Unit[] } | null => {
    if (!initParts) return null;
    const g = { init: concat(initParts), units: [] as Unit[] };
    out.inits.push(g);
    initParts = null;
    return g;
  };

  while (p < stream.length) {
    const id = readId(stream, p);
    if (!id) break;
    const sz = readSize(stream, p + id[1]);
    if (!sz) break;
    const body = p + id[1] + sz[1];

    if (id[0] === ID.Segment) {
      // entra no Segment: os filhos (Info, Tracks, Clusters) são tratados neste mesmo laço
      if (initParts) initParts.push(SEGMENT_UNKNOWN);
      p = body;
      continue;
    }

    let end: number;
    if (sz[0] >= 0) end = body + sz[0];
    else {
      const next = findNext(stream, body, [ID.Cluster, ID.EBML]);
      end = next < 0 ? -1 : next;
    }
    if (end < 0 || end > stream.length) break; // incompleto

    if (id[0] === ID.EBML) {
      initParts = [stream.slice(p, end)];
    } else if (initParts && (INIT_IDS.has(id[0]) || SKIP_IDS.has(id[0]))) {
      if (id[0] === ID.Info) scale = timecodeScale(stream.slice(p, end));
      if (INIT_IDS.has(id[0])) initParts.push(stream.slice(p, end));
    } else if (id[0] === ID.Cluster) {
      cur = finishInit() ?? cur;
      const tc = clusterTime(stream, body, end);
      if (cur && tc != null) cur.units.push({ ts: (tc * scale) / 1e9, data: stream.slice(p, end) });
    }
    p = end;
  }
}

// ---------- montagem ----------

function splitByAbort(chunks: InChunk[]): Uint8Array[] {
  // abort() descarta o que estava pela metade: cada trecho entre aborts é parseado sozinho
  const runs: Uint8Array[] = [];
  let cur: Uint8Array[] = [];
  for (const c of chunks) {
    if (c.abort) {
      if (cur.length) runs.push(concat(cur));
      cur = [];
    } else if (c.data) cur.push(c.data);
  }
  if (cur.length) runs.push(concat(cur));
  return runs;
}

export interface Assembled {
  video: Track | null;
  audio: Track | null;
}

export function assemble(chunks: InChunk[]): Assembled {
  const bySb = new Map<number, InChunk[]>();
  for (const c of chunks) {
    if (!bySb.has(c.sb)) bySb.set(c.sb, []);
    bySb.get(c.sb)!.push(c);
  }

  // agrupa por tipo + cabeçalho idêntico (mesma qualidade/codec)
  const groups = new Map<string, Track>();
  for (const list of bySb.values()) {
    const mime = list[0].mime;
    const kind = mime.startsWith("audio/") ? "audio" : "video";
    const container = /mp4/i.test(mime) ? "mp4" : "webm";
    const parsed: Parsed = { inits: [] };
    for (const run of splitByAbort(list)) {
      if (container === "mp4") parseMp4(run, parsed);
      else parseWebm(run, parsed);
    }
    for (const g of parsed.inits) {
      const k = `${kind}|${keyOf(g.init)}`;
      if (!groups.has(k)) groups.set(k, { kind, container, mime, init: g.init, units: [] });
      groups.get(k)!.units.push(...g.units);
    }
  }

  const best = (kind: "video" | "audio") => {
    const list = [...groups.values()].filter((g) => g.kind === kind && g.units.length);
    if (!list.length) return null;
    const size = (g: Track) => g.units.reduce((a, u) => a + u.data.byteLength, 0);
    list.sort((a, b) => b.units.length - a.units.length || size(b) - size(a));
    const t = list[0];
    t.units.sort((a, b) => a.ts - b.ts);
    t.units = t.units.filter((u, i, arr) => i === 0 || Math.abs(u.ts - arr[i - 1].ts) > 1e-6);
    return t;
  };

  return { video: best("video"), audio: best("audio") };
}

export function trackBytes(t: Track): Uint8Array[] {
  return [t.init, ...t.units.map((u) => u.data)];
}
