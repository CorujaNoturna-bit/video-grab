// Roda no "main world" das páginas do YouTube (document_start).
// Intercepta o que o player entrega ao MediaSource (vídeo e áudio em SourceBuffers separados)
// e, durante uma captura, repassa cada pedaço ao receptor da extensão (capture.html num iframe).

interface SbTag {
  ms: number; // id do MediaSource
  sb: number; // id do SourceBuffer
  mime: string;
}

interface Capture {
  id: string;
  start: number;
  end: number | null;
  name: string;
  videoId: string;
  msMin: number; // só grava MediaSources criados depois do início da captura
  bytes: number;
}

const RATE = 8; // velocidade de reprodução durante a captura
const STALL_MS = 45_000;
const QUALITY_ORDER = ["hd2160", "hd1440", "hd1080", "hd720", "large", "medium", "small", "tiny"];

const msIds = new WeakMap<MediaSource, number>();
const sbTags = new WeakMap<SourceBuffer, SbTag>();
let msSeq = 0;
let sbSeq = 0;
let cap: Capture | null = null;

// ---------- canal com o receptor ----------

let sinkWin: Window | null = null;
const queue: { msg: unknown; transfer: Transferable[] }[] = [];

function post(msg: unknown, transfer: Transferable[] = []) {
  if (sinkWin) sinkWin.postMessage(msg, "*", transfer);
  else queue.push({ msg, transfer });
}

window.addEventListener("message", (e) => {
  const d = e.data;
  if (!d || typeof d !== "object") return;

  // receptor pronto (o iframe é criado pelo content script)
  if (d.vgSink === "ready") {
    const frame = document.getElementById("vg-sink") as HTMLIFrameElement | null;
    if (!frame || e.source !== frame.contentWindow) return;
    sinkWin = frame.contentWindow;
    for (const q of queue.splice(0)) sinkWin!.postMessage(q.msg, "*", q.transfer);
    return;
  }

  // comandos do content script da extensão (mesma janela)
  if (e.source !== window || typeof d.vgCmd !== "string") return;
  if (d.vgCmd === "start") start(d).catch((err) => fail(String(err?.message ?? err)));
  if (d.vgCmd === "cancel") cancel();
});

// ---------- interceptação do MediaSource ----------

const origAdd = MediaSource.prototype.addSourceBuffer;
MediaSource.prototype.addSourceBuffer = function (this: MediaSource, mime: string) {
  const sb = origAdd.call(this, mime);
  if (!msIds.has(this)) msIds.set(this, ++msSeq);
  sbTags.set(sb, { ms: msIds.get(this)!, sb: ++sbSeq, mime });
  return sb;
};

const adShowing = () => !!document.querySelector("#movie_player.ad-showing");

function recording(tag: SbTag | undefined): tag is SbTag {
  return !!cap && !!tag && tag.ms >= cap.msMin && !adShowing();
}

const origAppend = SourceBuffer.prototype.appendBuffer;
SourceBuffer.prototype.appendBuffer = function (this: SourceBuffer, data: BufferSource) {
  const tag = sbTags.get(this);
  if (recording(tag)) {
    const src =
      data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const copy = src.slice(); // cópia: o player pode reutilizar o buffer original
    cap!.bytes += copy.byteLength;
    post({ vg: "chunk", id: cap!.id, ms: tag.ms, sb: tag.sb, mime: tag.mime, data: copy }, [copy.buffer]);
  }
  return origAppend.call(this, data);
};

const origAbort = SourceBuffer.prototype.abort;
SourceBuffer.prototype.abort = function (this: SourceBuffer) {
  const tag = sbTags.get(this);
  if (recording(tag)) post({ vg: "abort", id: cap!.id, ms: tag.ms, sb: tag.sb, mime: tag.mime });
  return origAbort.call(this);
};

// ---------- painel de progresso na página ----------

let panel: HTMLDivElement | null = null;
let panelText: HTMLSpanElement | null = null;

function showPanel(text: string, final = false) {
  if (!panel) {
    panel = document.createElement("div");
    panel.style.cssText =
      "position:fixed;top:70px;right:16px;z-index:2147483647;background:#111;color:#fff;font:13px system-ui,sans-serif;" +
      "padding:10px 12px;border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.4);display:flex;gap:10px;align-items:center;max-width:360px";
    panelText = document.createElement("span");
    const b = document.createElement("button");
    b.textContent = "Cancelar";
    b.style.cssText = "background:#333;color:#fff;border:1px solid #555;border-radius:6px;padding:3px 8px;cursor:pointer";
    b.addEventListener("click", () => (cap ? cancel() : hidePanel()));
    panel.append(panelText, b);
    document.documentElement.append(panel);
  }
  panelText!.textContent = text;
  (panel.lastChild as HTMLButtonElement).textContent = final ? "Fechar" : "Cancelar";
}

function hidePanel() {
  panel?.remove();
  panel = null;
}

// ---------- controle da captura ----------

const clock = (s: number) => {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(Math.floor(s % 60)).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function player(): any {
  return document.getElementById("movie_player");
}

function pickQuality(mp: any, wanted: string): string {
  const levels: string[] = (mp.getAvailableQualityLevels?.() ?? []).filter((q: string) => q !== "auto");
  if (!levels.length) return "hd1080";
  if (wanted === "max") return levels[0];
  // a melhor disponível que não passe da pedida
  const limit = QUALITY_ORDER.indexOf(wanted);
  return levels.find((q) => QUALITY_ORDER.indexOf(q) >= limit) ?? levels[levels.length - 1];
}

let restoreVideo: (() => void) | null = null;

function stopPlayback() {
  const v = document.querySelector("video");
  if (v) {
    v.pause();
    v.playbackRate = 1;
  }
  restoreVideo?.();
  restoreVideo = null;
}

function fail(msg: string) {
  if (cap) post({ vg: "cancel", id: cap.id });
  cap = null;
  stopPlayback();
  showPanel("Video Grabber: " + msg, true);
}

function cancel() {
  if (!cap) return;
  post({ vg: "cancel", id: cap.id });
  cap = null;
  stopPlayback();
  showPanel("Video Grabber: captura cancelada.", true);
  setTimeout(hidePanel, 3000);
}

async function start(d: { id: string; start: number; end: number | null; quality: string; name: string }) {
  if (cap) throw new Error("já existe uma captura em andamento.");
  const mp = player();
  if (!mp?.loadVideoById) throw new Error("player do YouTube não encontrado.");
  const videoId: string = mp.getVideoData?.().video_id;
  if (!videoId) throw new Error("não consegui identificar o vídeo.");

  const startAt = Math.max(0, Number(d.start) || 0);
  const endAt = d.end == null ? null : Number(d.end);
  const q = pickQuality(mp, d.quality);

  cap = { id: d.id, start: startAt, end: endAt, name: d.name, videoId, msMin: msSeq + 1, bytes: 0 };
  post({ vg: "begin", id: cap.id });
  showPanel("Video Grabber: preparando captura...");

  // recarrega o vídeo no próprio player: MediaSource novo, buffer vazio, qualidade fixa
  mp.setPlaybackQualityRange?.(q, q);
  mp.loadVideoById({ videoId, startSeconds: startAt });

  const id = cap.id;
  let lastT = -1;
  let lastMove = Date.now();
  let v: HTMLVideoElement | null = null;

  while (cap && cap.id === id) {
    await sleep(500);
    if (!cap || cap.id !== id) return;

    const cur = document.querySelector("video");
    if (cur && cur !== v) {
      v = cur;
      const wasMuted = v.muted;
      v.muted = true;
      const keepRate = () => {
        if (cap && v && !adShowing() && v.playbackRate !== RATE) v.playbackRate = RATE;
      };
      v.addEventListener("ratechange", keepRate);
      const vv = v;
      restoreVideo = () => {
        vv.removeEventListener("ratechange", keepRate);
        vv.muted = wasMuted;
      };
    }
    if (!v) continue;

    if (adShowing()) {
      v.playbackRate = 1;
      showPanel("Video Grabber: esperando o anúncio terminar (ele não é gravado)...");
      lastMove = Date.now();
      continue;
    }
    if (v.playbackRate !== RATE) v.playbackRate = RATE;
    if (v.paused && !v.ended) v.play().catch(() => {});

    const t = v.currentTime;
    const dur = Number.isFinite(v.duration) ? v.duration : 0;
    const stop = endAt ?? dur;
    if (t !== lastT) {
      lastT = t;
      lastMove = Date.now();
    } else if (Date.now() - lastMove > STALL_MS) {
      return fail("a reprodução travou. Tente de novo ou escolha uma qualidade menor.");
    }

    const total = stop ? stop - startAt : 0;
    const pct = total > 0 ? Math.min(100, Math.max(0, ((t - startAt) / total) * 100)) : 0;
    showPanel(
      `Video Grabber: capturando ${clock(t)} / ${stop ? clock(stop) : "?"} (${pct.toFixed(0)}%, ${RATE}x, ` +
        `${(cap.bytes / 1048576).toFixed(1)} MB). Não feche esta aba.`
    );

    const reachedEnd = v.ended || (stop > 0 && t >= stop - (endAt == null ? 0.3 : 0));
    if (reachedEnd) {
      const done = cap;
      cap = null;
      stopPlayback();
      post({ vg: "done", id: done.id, start: done.start, end: done.end, name: done.name, videoId: done.videoId });
      showPanel("Video Grabber: captura concluída. Juntando áudio e vídeo numa nova aba...", true);
      setTimeout(hidePanel, 6000);
      return;
    }
  }
}
