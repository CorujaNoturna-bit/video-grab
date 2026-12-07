import type { VideoInfo } from "./types";

function describe(v: HTMLVideoElement): VideoInfo {
  const src = v.currentSrc || v.src || v.querySelector("source")?.src || "";
  const r = v.getBoundingClientRect();
  const cy = r.top + r.height / 2;
  const cx = r.left + r.width / 2;
  const inView = r.width > 0 && r.height > 0 && cy >= 0 && cy <= window.innerHeight && cx >= 0 && cx <= window.innerWidth;

  return {
    src,
    kind: src.startsWith("blob:") ? "blob" : src ? "direct" : "none",
    duration: Number.isFinite(v.duration) ? v.duration : 0,
    width: v.videoWidth,
    height: v.videoHeight,
    poster: v.poster,
    frameUrl: location.href,
    playing: !v.paused && !v.ended,
    inView,
    thumb: thumbFor(v),
  };
}

// miniatura capturada uma vez por elemento (data URLs grandes não devem ir a cada scan)
const thumbs = new WeakMap<HTMLVideoElement, string>();
function thumbFor(v: HTMLVideoElement): string | undefined {
  if (!thumbs.has(v) && v.readyState >= 2 && v.currentTime > 0) {
    const t = captureThumbnail(v);
    if (t) thumbs.set(v, t);
  }
  return thumbs.get(v);
}

// o vídeo "principal" da página: tocando e visível > visível > qualquer um com duração
function mainVideo(): HTMLVideoElement | null {
  const all = Array.from(document.querySelectorAll("video")).filter((v) => v.readyState > 0);
  const info = all.map((v) => ({ v, d: describe(v) }));
  return (
    info.find((x) => x.d.playing && x.d.inView)?.v ??
    info.find((x) => x.d.playing)?.v ??
    info.find((x) => x.d.inView && x.d.duration > 0)?.v ??
    info.find((x) => x.d.duration > 0)?.v ??
    null
  );
}

// ---------- captura do YouTube ----------
// O yt-hook (main world) intercepta o MediaSource; aqui só criamos o receptor (iframe da
// extensão, que grava no IndexedDB dela) e mandamos o comando de início.
const isYouTube = window === window.top && /^(www|m)\.youtube\.com$/.test(location.hostname);

function ensureSink() {
  if (document.getElementById("vg-sink")) return;
  const f = document.createElement("iframe");
  f.id = "vg-sink";
  f.src = chrome.runtime.getURL("capture.html");
  f.style.cssText = "display:none";
  document.documentElement.append(f);
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== "yt-capture" || !isYouTube) return;
  ensureSink();
  window.postMessage(
    {
      vgCmd: "start",
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      start: Number(msg.start) || 0,
      end: msg.end == null ? null : Number(msg.end),
      quality: String(msg.quality || "hd1080"),
      name: String(msg.name || "video.mp4"),
    },
    location.origin
  );
  sendResponse({ ok: true });
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== "currentTime") return;
  const v = mainVideo();
  // frames sem vídeo não respondem, para que o frame certo responda
  if (!v) return;
  sendResponse({ time: v.currentTime, duration: Number.isFinite(v.duration) ? v.duration : 0 });
});

export interface VideoItem {
  id: string;
  url: string;
  title: string;
  duration?: number; // em segundos
  size?: number;     // em bytes
}

export function detectTikTokVideos(): VideoItem[] {
  const items: VideoItem[] = [];

  const scriptTag = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
  if (scriptTag?.textContent) {
    try {
      const data = JSON.parse(scriptTag.textContent);
      const detail = data['__DEFAULT_SCOPE__']?.['webapp.video-detail']?.itemInfo?.itemStruct;

      if (detail?.video?.playAddr) {
        items.push({
          id: detail.id,
          url: detail.video.playAddr,
          title: detail.desc || `TikTok por @${detail.author?.uniqueId || 'video'}`,
          duration: detail.video.duration || 0 // vem em segundos
        });
        return items;
      }
    } catch (e) {
      console.warn('Erro ao extrair JSON do TikTok:', e);
    }
  }

  const videoElements = document.querySelectorAll<HTMLVideoElement>('video');
  videoElements.forEach((video, index) => {
    const src = video.currentSrc || video.src;
    if (src && !src.startsWith('blob:')) {
      // Tenta obter o texto da legenda na interface atual
      const descriptionEl = document.querySelector('h1[data-e2e="browse-video-desc"], [data-e2e="user-post-item-desc"]');
      const pageTitle = descriptionEl?.textContent?.trim() || document.title;

      items.push({
        id: `tt-${index}`,
        url: src,
        title: pageTitle.replace(/[\/\\?%*:|"<>]/g, '_').slice(0, 50),
        duration: Math.round(video.duration || 0)
      });
    }
  });

  return items;
}

let last = "[]";

function scan() {
  const videos = Array.from(document.querySelectorAll("video")).map(describe);
  const json = JSON.stringify(videos);
  if (json === last) return;
  last = json;
  try {
    chrome.runtime.sendMessage({ type: "videos", videos }).catch(() => {});
  } catch {
    // extensão foi recarregada; ignora
  }
}

function captureThumbnail(video: HTMLVideoElement): string | null {
  try {
    if (video.videoWidth === 0 || video.videoHeight === 0) return null;
    const canvas = document.createElement("canvas");
    // Reduz para largura máxima de 120px para não sobrecarregar o storage
    const scale = Math.min(120 / video.videoWidth, 1);
    canvas.width = video.videoWidth * scale;
    canvas.height = video.videoHeight * scale;

    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.6);
  } catch (e) {
    // Pode falhar caso o vídeo use CORS restrito sem crossOrigin="anonymous"
    return null;
  }
}

let timer: number | undefined;
function schedule() {
  clearTimeout(timer);
  timer = window.setTimeout(scan, 300);
}

new MutationObserver(schedule).observe(document.documentElement, {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ["src"],
});

for (const ev of ["loadedmetadata", "durationchange", "play", "playing", "pause", "ended"]) {
  document.addEventListener(ev, schedule, true);
}
// reescaneia pouco depois do play para já ter um quadro para a miniatura
document.addEventListener("playing", () => setTimeout(scan, 1500), true);
window.addEventListener("scroll", schedule, { passive: true, capture: true });
window.addEventListener("resize", schedule, { passive: true });

scan();
