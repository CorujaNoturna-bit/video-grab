// Lógica pura de recorte (sem DOM), usada por download.ts e pelos testes.

export const abs = (u: string, base: string) => new URL(u, base).toString();

export interface Part {
  blob: Blob;
  fmp4: boolean;
  offset: number; // segundos dentro deste arquivo onde o trecho pedido começa
  ext?: "mp4" | "webm" | "ts"; // contêiner da entrada (padrão: mp4 se fmp4, senão ts)
}

// trecho pedido pelo usuário (segundos); end null = até o fim
export interface Range {
  start: number;
  end: number | null;
}

export interface Segment {
  url: string;
  start: number; // segundos desde o início da playlist
  dur: number;
}

export function parseMedia(text: string, base: string) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  let init: string | null = null;
  const segments: Segment[] = [];
  let t = 0;
  let dur = 0;

  for (const line of lines) {
    if (line.startsWith("#EXT-X-KEY:") && !/METHOD=NONE/.test(line)) {
      throw new Error("Stream criptografado (EXT-X-KEY). Ainda não suportado.");
    }
    if (line.startsWith("#EXT-X-MAP:")) {
      const m = line.match(/URI="([^"]+)"/);
      if (m) init = abs(m[1], base);
    }
    if (line.startsWith("#EXTINF:")) dur = Number(line.slice(8).split(",")[0]) || 0;
    if (line && !line.startsWith("#")) {
      segments.push({ url: abs(line, base), start: t, dur });
      t += dur;
      dur = 0;
    }
  }

  if (!text.includes("#EXT-X-ENDLIST")) {
    throw new Error("Stream ao vivo (sem EXT-X-ENDLIST). Ainda não suportado.");
  }
  if (!segments.length) throw new Error("Nenhum segmento encontrado.");
  return { init, segments };
}

// só os segmentos que cobrem o trecho, e onde o trecho começa dentro deles
export function pickSegments(segments: Segment[], r: Range | null) {
  if (!r) return { kept: segments, offset: 0 };
  const total = segments.reduce((n, s) => n + s.dur, 0);
  if (total && r.start >= total) {
    throw new Error(`O início (${r.start.toFixed(0)} s) passa do fim do vídeo (${total.toFixed(0)} s).`);
  }
  const kept = segments.filter((s) => s.start + s.dur > r.start && (r.end == null || s.start < r.end));
  if (!kept.length) throw new Error("Nenhum segmento dentro do trecho escolhido.");
  return { kept, offset: Math.max(0, r.start - kept[0].start) };
}

export const isFmp4 = (init: string | null, segments: Segment[]) => !!init || /\.(m4s|mp4|m4a)(\?|$)/i.test(segments[0].url);


export const inputName = (i: number, p: Part) => `in${i}.${p.ext ?? (p.fmp4 ? "mp4" : "ts")}`;

// -ss/-t como opções de entrada: cada arquivo é cortado a partir do próprio offset.
// Cópia de stream (sem reencodar), então o início cai no quadro-chave mais próximo.
export function ffmpegArgs(parts: Part[], range: Range | null, outName = "out.mp4"): string[] {
  const args: string[] = [];
  parts.forEach((p, i) => {
    if (range) {
      if (p.offset > 0) args.push("-ss", p.offset.toFixed(3));
      if (range.end != null) args.push("-t", (range.end - range.start).toFixed(3));
    }
    args.push("-i", inputName(i, p));
  });
  parts.forEach((_, i) => args.push("-map", String(i)));
  args.push("-c", "copy", "-avoid_negative_ts", "make_zero");
  if (outName.endsWith(".mp4")) args.push("-movflags", "+faststart");
  args.push(outName);
  return args;
}
