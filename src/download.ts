import { FFmpeg } from "@ffmpeg/ffmpeg";
import { loadDir } from "./store";
import { assemble, trackBytes } from "./ytmux";
import { loadChunks, deleteCapture } from "./capdb";
import { abs, parseMedia, pickSegments, isFmp4, ffmpegArgs, inputName, type Part, type Range } from "./trim";

const statusEl = document.getElementById("status")!;
const barEl = document.getElementById("bar") as HTMLProgressElement;
const errorEl = document.getElementById("error")!;
const actionsEl = document.getElementById("actions")!;

const CONCURRENCY = 6;
const RETRIES = 3;
const MAX_AHEAD = 24; // quantos segmentos podem ficar na memória esperando a vez de gravar

type PermDir = FileSystemDirectoryHandle & {
  queryPermission(d: { mode: "readwrite" }): Promise<PermissionState>;
  requestPermission(d: { mode: "readwrite" }): Promise<PermissionState>;
};

interface Sink {
  label: string;
  size(): number;
  write(d: BufferSource): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

function rangeTag(r: Range) {
  const f = (s: number) => {
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = Math.floor(s % 60);
    return (h ? `${h}h` : "") + `${m}m${String(sec).padStart(2, "0")}s`;
  };
  return ` [${f(r.start)}-${r.end == null ? "fim" : f(r.end)}]`;
}

function withExt(name: string, ext: string, r: Range | null = null) {
  const stem = name.replace(/\.[a-z0-9]{2,5}$/i, "") || "video";
  return `${stem}${r ? rangeTag(r) : ""}.${ext}`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- pasta de destino ----------

async function getDir(): Promise<PermDir | null> {
  const dir = (await loadDir()) as PermDir | null;
  if (!dir) return null;
  if ((await dir.queryPermission({ mode: "readwrite" })) === "granted") return dir;

  statusEl.textContent = `Clique no botão para liberar o acesso à pasta "${dir.name}".`;
  await new Promise<void>((resolve) => {
    const b = document.createElement("button");
    b.textContent = `Permitir acesso à pasta "${dir.name}"`;
    b.addEventListener("click", async () => {
      if ((await dir.requestPermission({ mode: "readwrite" })) === "granted") {
        b.remove();
        resolve();
      }
    });
    actionsEl.append(b);
  });
  return dir;
}

async function uniqueName(dir: FileSystemDirectoryHandle, name: string) {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 0; ; n++) {
    const candidate = n ? `${stem} (${n})${ext}` : name;
    try {
      await dir.getFileHandle(candidate);
    } catch (e) {
      if ((e as DOMException).name === "NotFoundError") return candidate;
      throw e;
    }
  }
}

class CanceledError extends Error {
  constructor() {
    super("Salvamento cancelado: você fechou a janela de escolha do local.");
    this.name = "CanceledError";
  }
}

// Nomes aceitos pelo chrome.downloads (Windows recusa \ / : * ? " < > | e nomes terminados em ponto/espaço)
function safeName(name: string) {
  const n = name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_").replace(/[. ]+$/, "").trim();
  return (n || "video").slice(0, 180);
}

// Salva via chrome.downloads; com saveAs=true o Chrome abre a janela "Salvar como" do sistema.
// Resolve com o caminho final escolhido; rejeita se o usuário cancelar.
async function saveBlob(blob: Blob, name: string, saveAs: boolean): Promise<string> {
  const href = URL.createObjectURL(blob);
  try {
    if (saveAs) statusEl.textContent = "Escolha onde salvar o arquivo na janela que abriu...";
    const id = await chrome.downloads.download({ url: href, filename: safeName(name), saveAs, conflictAction: "uniquify" });
    return await new Promise<string>((resolve, reject) => {
      const check = async () => {
        const [item] = await chrome.downloads.search({ id });
        if (!item) return;
        if (item.state === "complete") finishWith(() => resolve(item.filename || name));
        else if (item.state === "interrupted")
          finishWith(() =>
            reject(item.error === "USER_CANCELED" ? new CanceledError() : new Error(`Download interrompido (${item.error}).`))
          );
      };
      const onChanged = (d: chrome.downloads.DownloadDelta) => {
        if (d.id === id && (d.state || d.error)) check();
      };
      const finishWith = (fn: () => void) => {
        chrome.downloads.onChanged.removeListener(onChanged);
        fn();
      };
      chrome.downloads.onChanged.addListener(onChanged);
      check();
    });
  } finally {
    setTimeout(() => URL.revokeObjectURL(href), 60_000);
  }
}

async function askWhere(): Promise<boolean> {
  const { askWhere } = await chrome.storage.local.get<{ askWhere?: boolean }>({ askWhere: true });
  return askWhere !== false;
}

let ASK = true;

async function openSink(dir: PermDir | null, name: string, mime: string): Promise<Sink> {
  let bytes = 0;

  if (dir) {
    const finalName = await uniqueName(dir, name);
    const fh = await dir.getFileHandle(finalName, { create: true });
    const w = await fh.createWritable();
    return {
      label: `${dir.name}\\${finalName}`,
      size: () => bytes,
      write: async (d) => {
        await w.write(d);
        bytes += d.byteLength;
      },
      close: () => w.close(),
      abort: async () => {
        await w.abort().catch(() => {});
        await dir.removeEntry(finalName).catch(() => {});
      },
    };
  }

  // sem pasta escolhida (ou "perguntar onde salvar"): junta na memória e salva via chrome.downloads
  const chunks: BlobPart[] = [];
  const sink: Sink = {
    label: `Downloads\\${name}`,
    size: () => bytes,
    write: async (d) => {
      chunks.push(d as BlobPart);
      bytes += d.byteLength;
    },
    close: async () => {
      sink.label = await saveBlob(new Blob(chunks, { type: mime }), name, ASK);
      chunks.length = 0;
    },
    abort: async () => {
      chunks.length = 0;
    },
  };
  return sink;
}

async function saveRaw(dir: PermDir | null, name: string, blob: Blob, mime: string) {
  const sink = await openSink(dir, name, mime);
  try {
    await sink.write(await blob.arrayBuffer());
    await sink.close();
  } catch (e) {
    await sink.abort();
    throw e;
  }
  return sink.label;
}

// ---------- rede ----------

async function fetchRetry(url: string, as: "text" | "buffer") {
  let lastErr: unknown;
  for (let i = 0; i < RETRIES; i++) {
    try {
      const r = await fetch(url, { credentials: "include" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return as === "text" ? await r.text() : await r.arrayBuffer();
    } catch (e) {
      lastErr = e;
      await sleep(500 * (i + 1));
    }
  }
  throw new Error(`Falha ao baixar ${url}: ${(lastErr as Error).message}`);
}

// ---------- HLS ----------

interface Master {
  video: string;
  audio: string | null;
}

function parseMaster(text: string, base: string): Master {
  const lines = text.split(/\r?\n/);

  const audioGroups = new Map<string, string>();
  for (const l of lines) {
    if (!l.startsWith("#EXT-X-MEDIA:") || !/TYPE=AUDIO/.test(l)) continue;
    const group = l.match(/GROUP-ID="([^"]+)"/)?.[1];
    const uri = l.match(/URI="([^"]+)"/)?.[1];
    if (group && uri && !audioGroups.has(group)) audioGroups.set(group, abs(uri, base));
  }

  let best = { url: "", bw: -1, group: "" };
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("#EXT-X-STREAM-INF:")) continue;
    const bw = Number(lines[i].match(/BANDWIDTH=(\d+)/)?.[1] ?? 0);
    const group = lines[i].match(/AUDIO="([^"]+)"/)?.[1] ?? "";
    const uri = lines.slice(i + 1).find((l) => l.trim() && !l.startsWith("#"));
    if (uri && bw > best.bw) best = { url: abs(uri.trim(), base), bw, group };
  }
  if (!best.url) throw new Error("Nenhuma variante encontrada na playlist master.");

  return { video: best.url, audio: best.group ? audioGroups.get(best.group) ?? null : null };
}

async function pump(urls: string[], sink: Sink, label = "segmentos") {
  const buf = new Map<number, ArrayBuffer>();
  let next = 0;
  let writeIdx = 0;
  let done = 0;
  let error: Error | null = null;
  let chain: Promise<void> = Promise.resolve();

  barEl.max = urls.length;
  const update = () => {
    barEl.value = done;
    statusEl.textContent = `Baixando ${label}: ${done}/${urls.length}`;
  };
  update();

  const flush = () => {
    chain = chain.then(async () => {
      while (buf.has(writeIdx)) {
        const data = buf.get(writeIdx)!;
        buf.delete(writeIdx);
        await sink.write(data);
        writeIdx++;
      }
    });
    return chain;
  };

  async function worker() {
    while (!error) {
      if (next - writeIdx > MAX_AHEAD) {
        await sleep(100);
        continue;
      }
      const i = next++;
      if (i >= urls.length) return;
      try {
        buf.set(i, (await fetchRetry(urls[i], "buffer")) as ArrayBuffer);
        done++;
        update();
        await flush();
      } catch (e) {
        error = e as Error;
        throw e;
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  await chain;
}

async function collect(playlistUrl: string, label: string, range: Range | null): Promise<Part> {
  const text = (await fetchRetry(playlistUrl, "text")) as string;
  const { init, segments } = parseMedia(text, playlistUrl);
  const { kept, offset } = pickSegments(segments, range);
  const urls = init ? [init, ...kept.map((s) => s.url)] : kept.map((s) => s.url);

  const chunks: BlobPart[] = [];
  let bytes = 0;
  const sink: Sink = {
    label,
    size: () => bytes,
    write: async (d) => {
      chunks.push(d as BlobPart);
      bytes += d.byteLength;
    },
    close: async () => {},
    abort: async () => {
      chunks.length = 0;
    },
  };
  await pump(urls, sink, label);
  return { blob: new Blob(chunks), fmp4: isFmp4(init, segments), offset };
}

// ---------- ffmpeg.wasm: juntar e/ou recortar ----------

// Junta as partes (vídeo e áudio) num MP4 e, se houver trecho, corta.
// Usa cópia de stream (sem reencodar): rápido, mas o corte começa no quadro-chave mais próximo.
async function runFfmpeg(parts: Part[], range: Range | null, outExt = "mp4"): Promise<ArrayBuffer> {
  const ff = new FFmpeg();
  ff.on("log", ({ message }) => console.log("[ffmpeg]", message));

  statusEl.textContent = "Carregando ffmpeg...";
  barEl.removeAttribute("value");
  await ff.load({
    classWorkerURL: chrome.runtime.getURL("ffmpeg/worker.js"),
    coreURL: chrome.runtime.getURL("ffmpeg/ffmpeg-core.js"),
    wasmURL: chrome.runtime.getURL("ffmpeg/ffmpeg-core.wasm"),
  });

  try {
    for (let i = 0; i < parts.length; i++) {
      await ff.writeFile(inputName(i, parts[i]), new Uint8Array(await parts[i].blob.arrayBuffer()));
    }
    const outName = `out.${outExt}`;
    const args = ffmpegArgs(parts, range, outName);

    statusEl.textContent = range
      ? parts.length > 1 ? "Juntando áudio e vídeo e recortando o trecho..." : "Recortando o trecho..."
      : "Juntando áudio e vídeo...";
    const code = await ff.exec(args);
    if (code !== 0) throw new Error(`ffmpeg terminou com código ${code}`);

    const out = await ff.readFile(outName);
    if (typeof out === "string") throw new Error("Saída inesperada do ffmpeg.");
    if (!out.byteLength) throw new Error("O ffmpeg gerou um arquivo vazio (trecho fora do vídeo?).");
    return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer;
  } finally {
    ff.terminate();
  }
}

function done(label: string, bytes: number, extra = "") {
  barEl.max = 1;
  barEl.value = 1;
  statusEl.textContent = `Pronto! Salvo em ${label} (${(bytes / 1048576).toFixed(1)} MB).${extra} Pode fechar esta aba.`;
}

// Processa com ffmpeg; se falhar, salva o que foi baixado sem processar.
// outExts: contêineres de saída tentados em ordem (ex.: mp4 e, se o codec não couber, mkv)
async function finish(parts: Part[], name: string, range: Range | null, dir: PermDir | null, outExts = ["mp4"]) {
  try {
    let lastErr: unknown;
    for (const ext of outExts) {
      try {
        const out = await runFfmpeg(parts, range, ext);
        const mime = ext === "mp4" ? "video/mp4" : ext === "webm" ? "video/webm" : "video/x-matroska";
        done(await saveRaw(dir, withExt(name, ext, range), new Blob([out]), mime), out.byteLength);
        return;
      } catch (e) {
        if (e instanceof CanceledError) throw e;
        console.warn(`[VideoGrabber] saída .${ext} falhou`, e);
        lastErr = e;
      }
    }
    throw lastErr;
  } catch (e) {
    if (e instanceof CanceledError) throw e;
    console.error("[VideoGrabber] ffmpeg falhou", e);
    errorEl.textContent =
      (range ? "Não consegui recortar" : "Não consegui juntar áudio e vídeo") + ": " + (e as Error).message;
    const labels: string[] = [];
    const names = parts.length > 1 ? ["video", "audio"] : [""];
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      const suffix = names[i] ? `.${names[i]}` : "";
      const ext = p.ext === "webm" ? "webm" : p.fmp4 ? (names[i] === "audio" ? "m4a" : "mp4") : "ts";
      labels.push(await saveRaw(dir, withExt(name, ext, range).replace(/(\.[a-z0-9]+)$/i, `${suffix}$1`), p.blob, "video/mp4"));
    }
    barEl.max = 1;
    barEl.value = 1;
    statusEl.textContent = range
      ? `Salvei sem o corte exato (${parts.length > 1 ? "separados" : "segmentos do trecho"}): ${labels.join(" e ")}.`
      : `Salvei separados: ${labels.join(" e ")}.`;
  }
}

// ---------- HLS ----------

async function downloadHls(url: string, name: string, dir: PermDir | null, range: Range | null) {
  statusEl.textContent = "Lendo playlist...";
  let playlistUrl = url;
  let audioUrl: string | null = null;
  let text = (await fetchRetry(playlistUrl, "text")) as string;

  if (text.includes("#EXT-X-STREAM-INF")) {
    const m = parseMaster(text, playlistUrl);
    playlistUrl = m.video;
    audioUrl = m.audio;
    statusEl.textContent = audioUrl
      ? "Playlist master: melhor vídeo + áudio separado..."
      : "Playlist master: usando a melhor qualidade...";
    text = (await fetchRetry(playlistUrl, "text")) as string;
  }

  if (audioUrl) {
    const v = await collect(playlistUrl, "vídeo", range);
    const a = await collect(audioUrl, "áudio", range);
    await finish([v, a], name, range, dir);
    return;
  }

  if (range) {
    const p = await collect(playlistUrl, "trecho", range);
    await finish([p], name, range, dir);
    return;
  }

  // vídeo inteiro numa faixa só: grava direto no disco, sem ffmpeg
  const { init, segments } = parseMedia(text, playlistUrl);
  const urls = init ? [init, ...segments.map((s) => s.url)] : segments.map((s) => s.url);
  const fmp4 = isFmp4(init, segments);

  const sink = await openSink(dir, withExt(name, fmp4 ? "mp4" : "ts"), fmp4 ? "video/mp4" : "video/mp2t");
  try {
    await pump(urls, sink);
    await sink.close();
  } catch (e) {
    await sink.abort();
    throw e;
  }
  done(sink.label, sink.size());
}

// ---------- arquivo direto ----------

async function downloadFile(url: string, name: string, dir: PermDir | null) {
  statusEl.textContent = "Conectando...";
  const r = await fetch(url, { credentials: "include" });
  if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
  const total = Number(r.headers.get("content-length")) || 0;
  if (total) barEl.max = total;

  const sink = await openSink(dir, name, "video/mp4");
  try {
    const reader = r.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await sink.write(value);
      const got = sink.size();
      if (total) barEl.value = got;
      statusEl.textContent = `Baixando: ${(got / 1048576).toFixed(1)} MB${total ? ` de ${(total / 1048576).toFixed(1)} MB` : ""}`;
    }
    await sink.close();
  } catch (e) {
    await sink.abort();
    throw e;
  }
  done(sink.label, sink.size());
}

async function fetchWhole(url: string, label: string, offset: number): Promise<Part> {
  const r = await fetch(url, { credentials: "include" });
  if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
  const total = Number(r.headers.get("content-length")) || 0;
  barEl.max = total || 1;
  barEl.value = 0;

  const chunks: BlobPart[] = [];
  let got = 0;
  const reader = r.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value as BlobPart);
    got += value.byteLength;
    if (total) barEl.value = got;
    statusEl.textContent = `Baixando ${label}: ${(got / 1048576).toFixed(1)} MB${total ? ` de ${(total / 1048576).toFixed(1)} MB` : ""}`;
  }
  return { blob: new Blob(chunks), fmp4: true, offset };
}

// ---------- YouTube (captura do MediaSource) ----------

async function downloadYt(cap: string, name: string, dir: PermDir | null, range: Range | null) {
  statusEl.textContent = "Lendo a captura...";
  const chunks = await loadChunks(cap);
  if (!chunks.length) throw new Error("A captura está vazia (foi cancelada ou já processada?).");
  const { video, audio } = assemble(chunks);
  if (!video && !audio) throw new Error("Não consegui reconhecer o vídeo capturado.");

  const parts: Part[] = [];
  for (const t of [video, audio]) {
    if (!t) continue;
    const first = t.units[0].ts;
    parts.push({
      blob: new Blob(trackBytes(t) as BlobPart[]),
      fmp4: t.container === "mp4",
      ext: t.container,
      offset: range ? Math.max(0, range.start - first) : 0,
    });
  }
  if (!video) errorEl.textContent = "Aviso: só o áudio foi capturado.";
  else if (!audio) errorEl.textContent = "Aviso: só o vídeo foi capturado (sem áudio).";

  await finish(parts, name, range, dir, ["mp4", "mkv"]);
  await deleteCapture(cap).catch(() => {});
}

// ---------- main ----------

function readRange(params: URLSearchParams): Range | null {
  const start = Number(params.get("start") ?? 0);
  const endRaw = params.get("end");
  const end = endRaw == null || endRaw === "" ? null : Number(endRaw);
  if (!Number.isFinite(start) || start < 0 || (end != null && (!Number.isFinite(end) || end <= start))) {
    throw new Error("Trecho inválido.");
  }
  return start > 0 || end != null ? { start, end } : null;
}

async function main() {
  const params = new URLSearchParams(location.search);
  const url = params.get("url");
  const kind = params.get("kind") ?? "hls";
  const name = params.get("name") || "video.mp4";
  const cap = params.get("cap");
  if (!url && !(kind === "yt" && cap)) throw new Error("URL não informada.");
  const range = readRange(params);

  ASK = await askWhere();
  let dir: PermDir | null = null;
  try {
    // "perguntar onde salvar" tem prioridade sobre a pasta fixa
    dir = ASK ? null : await getDir();
  } catch (e) {
    console.warn("[VideoGrabber] pasta indisponível, usando Downloads", e);
    statusEl.textContent = "Não foi possível acessar a pasta salva. Usando Downloads.";
    dir = null;
  }

  const url2 = params.get("url2");
  if (kind === "yt" && cap) {
    await downloadYt(cap, name, dir, range);
  } else if (!url) {
    throw new Error("URL não informada.");
  } else if (kind === "merge" && url2) {
    const off = range?.start ?? 0;
    const p1 = await fetchWhole(url, "vídeo", off);
    const p2 = await fetchWhole(url2, "áudio", off);
    await finish([p1, p2], name, range, dir);
  } else if (kind === "file") {
    if (range) {
      // MP4 direto: precisa do arquivo inteiro para cortar (o índice fica no arquivo todo)
      const p = await fetchWhole(url, "vídeo inteiro (para recortar)", range.start);
      await finish([p], name, range, dir);
    } else {
      await downloadFile(url, name, dir);
    }
  } else {
    await downloadHls(url, name, dir, range);
  }
}

main().catch((e) => {
  if (e instanceof CanceledError) {
    errorEl.textContent = e.message;
    statusEl.textContent = "Cancelado.";
    return;
  }
  errorEl.textContent = "Erro: " + (e as Error).message;
  statusEl.textContent = "Falhou.";
});
