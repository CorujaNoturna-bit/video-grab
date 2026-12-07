import type { VideoInfo, MediaInfo, ProbeInfo } from "./types";
import { loadDir } from "./store";
import { getHlsInfos, pathKey, type HlsInfo } from "./hls";
import { probeAll } from "./mp4";

const list = document.getElementById("list")!;
const selected = new Set<string>();
let mergeBtn: HTMLButtonElement | null = null;
let tabTitle = "";
let tabUrl = "";
const TOL = 1.5; // diferença máxima de duração (s) para considerar o mesmo vídeo

interface State {
  dir: FileSystemDirectoryHandle | null;
  videos: VideoInfo[];
  media: MediaInfo[];
  infos: Map<string, HlsInfo>;
  probes: Map<string, ProbeInfo>;
  advanced: boolean;
  showThumbnails: boolean;
}

type Entry =
  | { t: "pair"; v: MediaInfo; a: MediaInfo; pv: ProbeInfo; rank: number; ts: number }
  | { t: "media"; m: MediaInfo; note?: string; rank: number; ts: number };

// ---------- utilidades ----------

function clock(s: number) {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60).toString().padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

function fmtTime(s: number) {
  if (!s || isNaN(s)) return "?";
  return clock(s);
}

// "83", "1:23", "1:02:03", "1:23.5" -> segundos; "" -> null; inválido -> NaN
function parseTime(text: string): number | null {
  const t = text.trim().replace(",", ".");
  if (!t) return null;
  if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(t)) return NaN;
  return t.split(":").reduce((acc, p) => acc * 60 + Number(p), 0);
}

// tempo atual do vídeo que está tocando na aba (respondido pelo content script)
async function currentVideoTime(): Promise<number | null> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id == null) return null;
    const r = await chrome.tabs.sendMessage(tab.id, { type: "currentTime" });
    return typeof r?.time === "number" ? r.time : null;
  } catch {
    return null;
  }
}

// Painel "De / Até" para baixar só um trecho. onGo recebe {start, end?} em segundos.
function trimPanel(duration: number, onGo: (q: Record<string, string>) => void) {
  const panel = document.createElement("div");
  panel.className = "trim-panel";
  panel.hidden = true;

  const err = document.createElement("div");
  err.className = "trim-error";

  const row = (label: string, value: string, placeholder: string) => {
    const r = document.createElement("div");
    r.className = "trim-row";
    const l = document.createElement("label");
    l.textContent = label;
    const input = document.createElement("input");
    input.value = value;
    input.placeholder = placeholder;
    const now = btn("Agora", async () => {
      const t = await currentVideoTime();
      if (t == null) err.textContent = "Não achei um vídeo tocando na página.";
      else {
        input.value = clock(t);
        err.textContent = "";
      }
    });
    now.title = "Usar o tempo atual do vídeo na página";
    r.append(l, input, now);
    panel.append(r);
    return input;
  };

  const from = row("De", "0:00", "0:00");
  const to = row("Até", duration ? clock(duration) : "", duration ? clock(duration) : "fim");

  const hint = document.createElement("div");
  hint.className = "trim-hint";
  hint.textContent = "Formato m:ss ou h:mm:ss. O corte começa no quadro-chave mais próximo (pode variar 1-2 s).";

  const go = btn("Baixar trecho", () => {
    const s = parseTime(from.value) ?? 0;
    const e = parseTime(to.value);
    if (Number.isNaN(s) || Number.isNaN(e as number)) {
      err.textContent = "Tempo inválido. Use m:ss ou h:mm:ss.";
      return;
    }
    if (e !== null && e <= s) {
      err.textContent = "O fim precisa ser depois do início.";
      return;
    }
    if (duration && s >= duration) {
      err.textContent = `O vídeo tem só ${clock(duration)}.`;
      return;
    }
    err.textContent = "";
    const q: Record<string, string> = {};
    if (s > 0) q.start = String(s);
    if (e !== null && !(duration && e >= duration - 0.5)) q.end = String(e);
    onGo(q);
  }, true);

  panel.append(hint, go, err);
  const toggle = btn("✂ Trecho", () => {
    panel.hidden = !panel.hidden;
  });
  toggle.title = "Escolher de que tempo até que tempo baixar";
  return { panel, toggle };
}

function fmtSize(n: number) {
  if (!n) return "?";
  const mb = n / 1048576;
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.round(n / 1024)} KB`;
}

function safeTitle() {
  return (tabTitle || "video").replace(/[\\/:*?"<>|]/g, "_").slice(0, 80);
}

function extFor(m: MediaInfo) {
  if (m.kind !== "file") return "mp4";
  const fromPath = new URL(m.url).pathname.match(/\.(mp4|m4a|webm|m4v|mov|mkv)$/i)?.[1];
  if (fromPath) return fromPath.toLowerCase();
  const sub = m.mime.split("/")[1]?.toLowerCase() ?? "";
  if (sub === "webm") return m.mime.startsWith("audio/") ? "weba" : "webm";
  if (m.mime.startsWith("audio/") && sub === "mp4") return "m4a";
  if (sub === "quicktime") return "mov";
  if (sub === "x-matroska") return "mkv";
  return "mp4"; // octet-stream e afins (Instagram, TikTok) são MP4 na prática
}

function fileName(m: MediaInfo) {
  const cleanTitle = safeTitle();
  const ext = extFor(m);
  if (cleanTitle && cleanTitle !== "video") {
    return `${cleanTitle}.${ext}`;
  }
  let base = "";
  try {
    base = decodeURIComponent(new URL(m.url).pathname.split("/").pop() || "");
  } catch {
    base = "";
  }
  base = base.replace(/[\\/:*?"<>|]/g, "_");
  if (/\.[a-z0-9]{2,4}$/i.test(base)) return base;
  return `video.${ext}`;
}

function box() {
  const el = document.createElement("div");
  el.className = "media-card";
  return el;
}

function btn(label: string, onClick: () => void, primary = false, disabled = false) {
  const b = document.createElement("button");
  b.textContent = label;
  b.disabled = disabled;
  b.className = primary ? "btn-primary" : "btn-secondary";
  b.addEventListener("click", onClick);
  return b;
}

function heading(text: string) {
  const h = document.createElement("h4");
  h.className = "section-title";
  h.textContent = text;
  return h;
}

function note(text: string) {
  const d = document.createElement("div");
  d.className = "note-box";
  d.textContent = text;
  return d;
}

function folderBar(name: string | null) {
  const el = document.createElement("div");
  el.className = "folder-bar";
  const span = document.createElement("span");
  span.textContent = name ? `Guardar em: ${name}` : "Guardar em: Transferências";
  el.append(span, btn("Alterar", () => chrome.runtime.openOptionsPage()));
  return el;
}

function openDownload(q: Record<string, string>) {
  chrome.tabs.create({ url: chrome.runtime.getURL("download.html") + "?" + new URLSearchParams(q).toString() });
}

// ---------- barras ----------

function refreshMerge() {
  if (!mergeBtn) return;
  mergeBtn.disabled = selected.size !== 2;
  mergeBtn.textContent = `Juntar vídeo + áudio (${selected.size}/2)`;
}

function mergeBar() {
  const el = document.createElement("div");
  el.style.cssText = "margin-bottom:8px;font-size:12px";
  mergeBtn = btn("", () => {
    const [a, b] = [...selected];
    openDownload({ url: a, url2: b, kind: "merge", name: `${safeTitle()}.mp4` });
  }, false, true);
  const hint = document.createElement("div");
  hint.style.cssText = "color:#555;margin-top:4px";
  hint.textContent = "Marque 2 itens (um de vídeo e um de áudio) para juntar.";
  el.append(mergeBtn, hint);
  refreshMerge();
  return el;
}

// ---------- itens ----------

function roleLabel(info: HlsInfo | undefined) {
  if (info?.role === "master") return "master (vídeo + áudio)";
  if (info?.role === "media") return "faixa única";
  return "";
}

function probeLabel(p: ProbeInfo | undefined) {
  if (!p) return "";
  const role = { video: "só vídeo", audio: "só áudio", both: "vídeo + áudio", unknown: "?" }[p.role];
  const res = p.width && p.height ? ` ${p.width}x${p.height}` : "";
  return ` • ${role} • ${fmtTime(p.duration)}${res}`;
}

function renderMedia(m: MediaInfo, s: State, simple: boolean, extra?: string): HTMLElement {
  const info = s.infos.get(m.url);
  const probe = s.probes.get(m.url);
  const el = box();
  const content = document.createElement("div");
  content.className = "card-content";

  const title = document.createElement("b");
  title.className = "card-title";

  const fallbackDuration = referenceDurations(s.videos)[0] || 0;
  const durationSec = probe?.duration || fallbackDuration;
  const durText = durationSec ? ` • ${fmtTime(durationSec)}` : "";
  const shortTitle = tabTitle ? `${tabTitle.slice(0, 45)}${tabTitle.length > 45 ? "..." : ""}` : "Arquivo de mídia";

  if (simple) {
    title.textContent =
      m.kind === "hls"
        ? `${shortTitle} (HLS)${info?.resolution ? ` • ${info.resolution}` : ""}${durText}`
        : `${shortTitle} • ${fmtSize(m.size)}${durText}`;
  } else {
    const kindLabel = { file: "arquivo", hls: "stream HLS", dash: "stream DASH" }[m.kind];
    const role = m.kind === "hls" && roleLabel(info) ? ` • ${roleLabel(info)}` : "";
    title.textContent = `${kindLabel} • ${m.mime || "?"} • ${fmtSize(m.size)}${role}${m.kind === "file" ? (probe ? probeLabel(probe) : durText) : ""}`;
  }
  content.append(title);

  if (extra) {
    const n = document.createElement("div");
    n.style.cssText = "color:#555;margin-top:4px";
    n.textContent = extra;
    content.append(n);
  }

  if (!simple) {
    const url = document.createElement("div");
    url.className = "card-url";
    url.textContent = m.url.slice(0, 120);
    content.append(url);
  }

  const status = document.createElement("span");
  status.className = "status-msg";

  const actions = document.createElement("div");
  actions.className = "card-actions";

  let trim: ReturnType<typeof trimPanel> | null = null;
  if (m.kind === "dash") {
    actions.append(btn("Baixar (em breve)", () => {}, false, true));
  } else {
    const go = (q: Record<string, string> = {}) => openDownload({ url: m.url, kind: m.kind, name: fileName(m), ...q });
    trim = trimPanel(durationSec, go);
    actions.append(btn("Baixar", () => go(), true), trim.toggle);
  }

  if (!simple) {
    actions.append(
      btn("Copiar URL", async () => {
        await navigator.clipboard.writeText(m.url);
        status.textContent = "URL copiada";
      })
    );
  }
  actions.append(status);
  content.append(actions);
  if (trim) content.append(trim.panel);

  if (!simple && m.kind === "file") {
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = selected.has(m.url);
    cb.addEventListener("change", () => {
      if (cb.checked) selected.add(m.url);
      else selected.delete(m.url);
      refreshMerge();
    });
    const lab = document.createElement("label");
    lab.style.cssText = "display:block;margin-top:6px;font-size:11px";
    lab.append(cb, " selecionar para juntar");
    content.append(lab);
  }

  // Miniatura: busca se algum elemento <video> detectado possui thumbnail registrada
  const matchedVideo = s.videos.find((v) => (v as any).thumb);
  if (s.showThumbnails && (matchedVideo as any)?.thumb) {
    const thumb = document.createElement("img");
    thumb.src = (matchedVideo as any).thumb;
    thumb.className = "card-thumb";
    el.append(thumb);
  }

  el.append(content);
  return el;
}

function renderPair(e: Extract<Entry, { t: "pair" }>, s: State): HTMLElement {
  const el = box();
  const content = document.createElement("div");
  content.className = "card-content";

  const title = document.createElement("b");
  title.className = "card-title";
  const res = e.pv.width && e.pv.height ? `${e.pv.width}x${e.pv.height} • ` : "";
  const shortTitle = tabTitle ? `${tabTitle.slice(0, 45)} • ` : "Vídeo + áudio • ";
  title.textContent = `${shortTitle}${res}${fmtTime(e.pv.duration)}`;

  const actions = document.createElement("div");
  actions.className = "card-actions";
  const go = (q: Record<string, string> = {}) =>
    openDownload({ url: e.v.url, url2: e.a.url, kind: "merge", name: `${safeTitle()}.mp4`, ...q });
  const trim = trimPanel(e.pv.duration, go);
  actions.append(btn("Baixar", () => go(), true), trim.toggle);

  content.append(title, actions, trim.panel);

  const matchedVideo = s.videos.find((v) => (v as any).thumb);
  if (s.showThumbnails && (matchedVideo as any)?.thumb) {
    const thumb = document.createElement("img");
    thumb.src = (matchedVideo as any).thumb;
    thumb.className = "card-thumb";
    el.append(thumb);
  }

  el.append(content);
  return el;
}

function renderVideo(v: VideoInfo): HTMLElement {
  const el = box();
  const label = v.kind === "blob" ? "blob (use a lista de rede)" : v.kind === "direct" ? "arquivo direto" : "sem src ainda";
  const title = document.createElement("b");
  title.className = "card-title";
  title.textContent = `${v.width}x${v.height} • ${fmtTime(v.duration)} • ${label}${v.playing ? " • tocando" : ""}${v.inView ? " • na tela" : ""}`;
  const url = document.createElement("div");
  url.className = "card-url";
  url.textContent = v.src ? v.src.slice(0, 120) : "(vazio)";
  el.append(title, url);
  return el;
}

// ---------- lógica do modo simples ----------

function referenceDurations(videos: VideoInfo[]): number[] {
  const withDur = videos.filter((v) => v.duration > 0);
  const tiers = [
    withDur.filter((v) => v.playing && v.inView),
    withDur.filter((v) => v.playing),
    withDur.filter((v) => v.inView),
    withDur,
  ];
  return (tiers.find((t) => t.length) ?? []).map((v) => v.duration);
}

function buildEntries(s: State): { entries: Entry[]; hidden: number } {
  const entries: Entry[] = [];
  let hidden = 0;

  const children = new Set<string>();
  for (const m of s.media) {
    const info = s.infos.get(m.url);
    if (m.kind === "hls" && info?.role === "master") info.children.forEach((c) => children.add(pathKey(c)));
  }
  for (const m of s.media) {
    if (m.kind !== "hls" || children.has(pathKey(m.url))) continue;
    entries.push({ t: "media", m, rank: s.infos.get(m.url)?.role === "master" ? 0 : 1, ts: m.ts });
  }

  const refs = referenceDurations(s.videos);
  const vids: MediaInfo[] = [];
  const auds: MediaInfo[] = [];

  for (const m of s.media.filter((x) => x.kind === "file")) {
    const p = s.probes.get(m.url);
    const known = !!p && p.duration > 0;

    if (!known) {
      entries.push({ t: "media", m, rank: 1, ts: m.ts });
      continue;
    }
    if (refs.length && !refs.some((d) => Math.abs(d - p.duration) <= TOL)) {
      hidden++;
      continue;
    }
    if (p.role === "video") vids.push(m);
    else if (p.role === "audio") auds.push(m);
    else entries.push({ t: "media", m, rank: 1, ts: m.ts });
  }

  if (refs.length && vids.length && auds.length) {
    const pv = (m: MediaInfo) => s.probes.get(m.url)!;
    const v = [...vids].sort((a, b) => pv(b).height - pv(a).height || b.size - a.size)[0];
    const a = [...auds].sort((x, y) => y.size - x.size)[0];
    entries.push({ t: "pair", v, a, pv: pv(v), rank: 0, ts: Math.max(v.ts, a.ts) });
    hidden += vids.length - 1 + auds.length - 1;
  } else {
    for (const m of vids) entries.push({ t: "media", m, note: "Só vídeo (sem áudio separado encontrado)", rank: 1, ts: m.ts });
    for (const m of auds) entries.push({ t: "media", m, note: "Só áudio", rank: 1, ts: m.ts });
  }

  entries.sort((a, b) => a.rank - b.rank || b.ts - a.ts);
  return { entries, hidden };
}

// ---------- YouTube (captura do player) ----------

function renderYouTube(s: State): HTMLElement[] {
  if (!/youtube\.com\/(watch|shorts\/|live\/)/.test(tabUrl)) {
    return [note("Abra um vídeo do YouTube para baixar.")];
  }
  const dur = referenceDurations(s.videos)[0] || 0;
  const title = tabTitle.replace(/ - YouTube$/, "") || "video";
  const name = `${title.replace(/[\\/:*?"<>|]/g, "_").slice(0, 80)}.mp4`;

  const el = box();
  const content = document.createElement("div");
  content.className = "card-content";
  const t = document.createElement("b");
  t.className = "card-title";
  t.textContent = `${title.slice(0, 60)}${title.length > 60 ? "..." : ""}${dur ? ` • ${fmtTime(dur)}` : ""}`;

  const qRow = document.createElement("label");
  qRow.style.cssText = "display:flex;align-items:center;gap:6px;font-size:12px";
  const sel = document.createElement("select");
  for (const [v, l] of [["hd1080", "até 1080p"], ["hd720", "até 720p"], ["large", "até 480p"], ["max", "máxima (até 4K, mais lento)"]]) {
    const o = document.createElement("option");
    o.value = v;
    o.textContent = l;
    sel.append(o);
  }
  qRow.append("Qualidade:", sel);

  const status = document.createElement("span");
  status.className = "status-msg";

  const go = async (q: Record<string, string> = {}) => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    try {
      await chrome.tabs.sendMessage(
        tab.id!,
        { type: "yt-capture", start: Number(q.start ?? 0), end: q.end == null ? null : Number(q.end), quality: sel.value, name },
        { frameId: 0 }
      );
      window.close();
    } catch {
      status.textContent = "Recarregue a página do YouTube (F5) e tente de novo.";
    }
  };

  const actions = document.createElement("div");
  actions.className = "card-actions";
  const trim = trimPanel(dur, go);
  actions.append(btn("Baixar", () => go(), true), trim.toggle, status);

  const hint = document.createElement("div");
  hint.className = "trim-hint";
  hint.style.cssText = "font-size:11px;color:var(--text-muted)";
  hint.textContent =
    "O vídeo vai recarregar e tocar acelerado (8x, sem som) enquanto áudio e vídeo são capturados. " +
    "Deixe a aba aberta; no fim, uma nova aba junta tudo e salva o arquivo.";

  content.append(t, qRow, actions, trim.panel, hint);
  el.append(content);
  return [el];
}

// ---------- tela ----------

function render(s: State) {
  const nodes: HTMLElement[] = [folderBar(s.dir?.name ?? null)];

  if (s.advanced) {
    nodes.push(mergeBar());
    if (s.media.length) nodes.push(heading(`Mídia detectada na rede (${s.media.length})`), ...s.media.map((m) => renderMedia(m, s, false)));
    if (s.videos.length) nodes.push(heading(`Elementos <video> (${s.videos.length})`), ...s.videos.map(renderVideo));
    if (!s.media.length && !s.videos.length) nodes.push(note("Nada encontrado. Dê play no vídeo e reabra o popup."));
  } else if (/^https:\/\/(www\.|m\.)?youtube\.com\//.test(tabUrl)) {
    nodes.push(...renderYouTube(s));
  } else {
    const { entries, hidden } = buildEntries(s);
    if (entries.length) {
      nodes.push(...entries.map((e) => (e.t === "pair" ? renderPair(e, s) : renderMedia(e.m, s, true, e.note))));
      if (hidden) nodes.push(note(`${hidden} arquivo(s) de outros vídeos ou qualidades ocultos. Veja tudo no modo avançado.`));
    } else if (s.media.length || s.videos.length) {
      nodes.push(note("Nada pronto para baixar ainda. Dê play no vídeo e reabra o popup, ou veja tudo no modo avançado."));
    } else {
      nodes.push(note("Nada encontrado. Dê play no vídeo e reabra o popup."));
    }
  }

  const toggle = btn(s.advanced ? "Modo simples" : "Ver tudo (avançado)", async () => {
    s.advanced = !s.advanced;
    await chrome.storage.local.set({ advanced: s.advanced });
    render(s);
  });
  toggle.className = "btn-toggle";
  nodes.push(toggle);

  list.replaceChildren(...nodes);
}

async function main() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id == null) {
    list.textContent = "Aba não encontrada.";
    return;
  }
  tabTitle = tab.title ?? "";
  tabUrl = tab.url ?? "";

  const vk = `videos:${tab.id}`;
  const mk = `media:${tab.id}`;
  const [stored, prefs, dir] = await Promise.all([
    chrome.storage.session.get([vk, mk]),
    chrome.storage.local.get({ advanced: false, showThumbnails: true }),
    loadDir().catch(() => null),
  ]);

  const frames = (stored[vk] ?? {}) as Record<string, VideoInfo[]>;
  const videos = Object.values(frames).flat();
  const media = Object.values((stored[mk] ?? {}) as Record<string, MediaInfo>).sort((a, b) => b.ts - a.ts);

  const [infos, probes] = await Promise.all([
    getHlsInfos(media.filter((m) => m.kind === "hls").map((m) => m.url)),
    probeAll(media.filter((m) => m.kind === "file").map((m) => m.url)),
  ]);

  render({
    dir,
    videos,
    media,
    infos,
    probes,
    advanced: !!prefs.advanced,
    showThumbnails: !!prefs.showThumbnails,
  });
}

main();