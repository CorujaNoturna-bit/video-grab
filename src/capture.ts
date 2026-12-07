// Receptor da captura: página da extensão carregada num iframe invisível dentro do YouTube.
// Recebe os pedaços do yt-hook (postMessage com transferência, sem cópia em JSON),
// grava no IndexedDB da extensão e, no fim, abre a aba que junta áudio e vídeo.
import { addChunk, deleteCapture, deleteAllExcept } from "./capdb";

const ALLOWED = /^https:\/\/(www|m)\.youtube\.com$/;
let pending: Promise<unknown> = Promise.resolve();
let failed: string | null = null;

function enqueue(fn: () => Promise<unknown>) {
  pending = pending.then(fn).catch((e) => {
    failed = String((e as Error)?.message ?? e);
    console.error("[VideoGrabber] gravação falhou", e);
  });
  return pending;
}

window.addEventListener("message", (e) => {
  if (!ALLOWED.test(e.origin) || e.source !== window.parent) return;
  const d = e.data;
  if (!d || typeof d !== "object" || typeof d.id !== "string") return;

  switch (d.vg) {
    case "begin":
      failed = null;
      enqueue(() => deleteAllExcept(d.id)); // limpa sobras de capturas antigas
      break;
    case "chunk":
      if (d.data instanceof Uint8Array) {
        enqueue(() => addChunk({ cap: d.id, ms: d.ms, sb: d.sb, mime: String(d.mime), data: d.data }));
      }
      break;
    case "abort":
      enqueue(() => addChunk({ cap: d.id, ms: d.ms, sb: d.sb, mime: String(d.mime), abort: true }));
      break;
    case "cancel":
      enqueue(() => deleteCapture(d.id));
      break;
    case "done":
      enqueue(async () => {
        if (failed) throw new Error(failed);
        const q: Record<string, string> = { kind: "yt", cap: d.id, name: String(d.name || "video.mp4") };
        if (Number(d.start) > 0) q.start = String(d.start);
        if (d.end != null) q.end = String(d.end);
        await chrome.tabs.create({ url: chrome.runtime.getURL("download.html") + "?" + new URLSearchParams(q) });
      });
      break;
  }
});

window.parent.postMessage({ vgSink: "ready" }, "*");
