import { loadDir, pickDir, clearDir } from "./store";

const current = document.getElementById("current")!;
const msg = document.getElementById("msg")!;

async function refresh() {
  const d = await loadDir();
  current.textContent = d
    ? `Pasta atual: ${d.name}`
    : "Nenhuma pasta escolhida: os downloads vão para a pasta Downloads do navegador.";
}

document.getElementById("pick")!.addEventListener("click", async () => {
  msg.textContent = "";
  try {
    await pickDir();
  } catch (e) {
    if ((e as DOMException).name !== "AbortError") msg.textContent = "Erro: " + (e as Error).message;
  }
  await refresh();
});

document.getElementById("clear")!.addEventListener("click", async () => {
  msg.textContent = "";
  await clearDir();
  await refresh();
});

const thumbCheckbox = document.getElementById("showThumbs") as HTMLInputElement | null;

if (thumbCheckbox) {
  // Carrega preferência com tipagem explícita
  chrome.storage.local.get<{ showThumbnails?: boolean }>({ showThumbnails: true }).then((data) => {
    thumbCheckbox.checked = Boolean(data.showThumbnails);
  });

  // Salva alteração
  thumbCheckbox.addEventListener("change", () => {
    chrome.storage.local.set({ showThumbnails: thumbCheckbox.checked });
  });
}

const askCheckbox = document.getElementById("askWhere") as HTMLInputElement | null;

if (askCheckbox) {
  chrome.storage.local.get<{ askWhere?: boolean }>({ askWhere: true }).then((data) => {
    askCheckbox.checked = data.askWhere !== false;
  });
  askCheckbox.addEventListener("change", () => {
    chrome.storage.local.set({ askWhere: askCheckbox.checked });
  });
}

refresh();
