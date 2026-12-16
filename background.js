// background.js (Manifest V3 - service worker no Chrome / background script no Firefox)
//
// Responsável por:
// - ouvir o atalho (commands)
// - injetar content.js e styles.css quando necessário
// - manter o estado por aba (ativo/inativo)
// - solicitar ativação/desativação ao content script

const ext = globalThis.browser ?? globalThis.chrome;
const tabState = new Map(); // tabId -> boolean (ativo)

ext.commands.onCommand.addListener(async (command) => {
  if (command !== "toggle-selector") return;

  const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
  await toggleSelector(tab);
});

ext.action?.onClicked.addListener(toggleSelector);

async function toggleSelector(tab) {
  if (!tab?.id) return;

  // Páginas internas dos navegadores não permitem injeção.
  const url = tab.url || "";
  if (
    /^(chrome|edge|brave):\/\//i.test(url) ||
    url.startsWith("about:") ||
    /^(chrome|moz)-extension:\/\//i.test(url)
  ) {
    console.info("[DOM Selector] Página restrita para extensões:", url);
    return;
  }

  const tabId = tab.id;
  const nextActive = !(tabState.get(tabId) === true);

  try {
    // Garante que o content script existe (se não existir, injeta).
    await ensureInjected(tabId);

    // Aplica/remove CSS conforme estado. Falhas aqui nao devem bloquear o atalho:
    // alguns frames recusam CSS, mas o content script ainda pode ativar a selecao.
    try {
      if (nextActive) {
        await ext.scripting.insertCSS({
          target: { tabId, allFrames: true },
          files: ["styles.css"]
        });
      } else {
        await ext.scripting.removeCSS({
          target: { tabId, allFrames: true },
          files: ["styles.css"]
        });
      }
    } catch (cssErr) {
      console.warn("[DOM Selector] Falha ao alternar CSS; seguindo com o atalho:", cssErr);
    }

    // Pede para o content.js ativar/desativar listeners e UX.
    await ext.tabs.sendMessage(tabId, { type: "SET_ACTIVE", active: nextActive });

    tabState.set(tabId, nextActive);
  } catch (err) {
    console.warn("Falha ao alternar modo de seleção:", err);
  }
}

// Mensagens vindas do content script:
// - SELECTION_DEACTIVATED: apenas sincroniza estado e remove CSS
// - CAPTURE_ELEMENT_CDP: captura o elemento completo via Chrome DevTools Protocol
ext.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // 1) Captura de imagem do elemento via CDP
  if (msg?.type === "CAPTURE_ELEMENT_CDP") {
    (async () => {
      const tabId = sender?.tab?.id;
      if (!tabId) {
        return { ok: false, error: "Sender inválido (sem tabId)." };
      }

      const pageRect = msg?.pageRect;
      const viewportRect = msg?.viewportRect;
      const devicePixelRatio = Number(msg?.devicePixelRatio) || 1;
      const suggestedName = msg?.suggestedName;
      const preferVisibleTab = !!msg?.preferVisibleTab;
      const includeDataUrl = !!msg?.includeDataUrl;
      const doDownload = !!msg?.doDownload;
      const windowId = sender?.tab?.windowId;

      const result = await captureAndDownloadElementWithFallback({
        tabId,
        windowId,
        pageRect,
        viewportRect,
        devicePixelRatio,
        suggestedName,
        preferVisibleTab,
        includeDataUrl,
        doDownload
      });

      return { ok: true, ...result };
    })()
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: String(err) }));

    // Mantém o canal aberto para resposta async
    return true;
  }

  // 2) Download da imagem ja editada no modal do content script
  if (msg?.type === "DOWNLOAD_EDITED_IMAGE") {
    (async () => {
      const dataUrl = String(msg?.dataUrl || "");
      if (!dataUrl.startsWith("data:image/png")) {
        throw new Error("Imagem PNG invalida para download.");
      }

      const safeName = sanitizeFilename(msg?.suggestedName || `capture-${Date.now()}`);
      const downloadId = await ext.downloads.download({
        url: dataUrl,
        filename: `domnodeshot/${safeName}.png`,
        saveAs: true
      });

      return { ok: true, downloadId };
    })()
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: String(err) }));

    return true;
  }

  // 3) Desativação automática após captura (HTML/Imagem)
  if (msg?.type === "SELECTION_DEACTIVATED") {
    const tabId = sender?.tab?.id;
    if (!tabId) return;

    tabState.set(tabId, false);

    if (!msg.keepCss) {
      ext.scripting
        .removeCSS({
          target: { tabId, allFrames: true },
          files: ["styles.css"]
        })
        .catch(() => {
          // Pode falhar em páginas que recarregaram; ignorar.
        });
    }

    sendResponse?.({ ok: true });
  }

  if (msg?.type === "EDITOR_CLOSED") {
    const tabId = sender?.tab?.id;
    if (!tabId) return;

    ext.scripting
      .removeCSS({
        target: { tabId, allFrames: true },
        files: ["styles.css"]
      })
      .catch(() => {
        // Pode falhar em páginas que recarregaram; ignorar.
      });

    sendResponse?.({ ok: true });
  }
});

/**
 * O Firefox aceita um retângulo do documento diretamente em captureTab.
 */
async function captureAndDownloadElement({ tabId, pageRect, suggestedName, includeDataUrl = false, doDownload = true }) {
  if (!pageRect || typeof pageRect.x !== "number") {
    throw new Error("pageRect inválido enviado pelo content script.");
  }

  const safeName = sanitizeFilename(suggestedName || `capture-${Date.now()}`);
  const filename = `domnodeshot/${safeName}.png`;

  // Captura mais "justa" possível ao retângulo do elemento.
  const clip = {
    x: Math.max(0, Math.floor(pageRect.x)),
    y: Math.max(0, Math.floor(pageRect.y)),
    width: Math.max(1, Math.ceil(pageRect.width)),
    height: Math.max(1, Math.ceil(pageRect.height))
  };

  const dataUrl = ext.tabs.captureTab
    ? await ext.tabs.captureTab(tabId, { format: "png", rect: clip })
    : await captureViaCDP(tabId, clip);

  const downloadId = doDownload
    ? await ext.downloads.download({ url: dataUrl, filename, saveAs: true })
    : null;

  return { downloadId, ...(includeDataUrl ? { dataUrl } : null) };
}

async function captureViaCDP(tabId, clip) {
  return withDebugger(tabId, async (send) => {
    await send("Page.enable");

    const { cssLayoutViewport, cssVisualViewport } = await send("Page.getLayoutMetrics");
    // O DOM usa pixels CSS e o recorte do CDP usa pixels independentes do dispositivo.
    const zoom = cssVisualViewport.zoom || await ext.tabs.getZoom(tabId);
    const scaledClip = {
      x: Math.floor(clip.x * zoom),
      y: Math.floor(clip.y * zoom),
      width: Math.ceil(clip.width * zoom),
      height: Math.ceil(clip.height * zoom),
      scale: 1
    };
    if (clip.height > cssLayoutViewport.clientHeight &&
        clip.x + clip.width <= cssLayoutViewport.clientWidth) {
      const stitched = await captureVisibleSections(tabId, send, clip);
      if (stitched) return stitched;
    }

    const result = await send("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      captureBeyondViewport: true,
      clip: scaledClip
    });
    return `data:image/png;base64,${result.data}`;
  });
}

async function captureVisibleSections(tabId, send, clip) {
  async function viewportAt(left, top) {
    const [frame] = await ext.scripting.executeScript({
      target: { tabId },
      func: async (x, y) => {
        if (y !== null) {
          window.scrollTo({ left: x, top: y, behavior: "instant" });
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        }
        return { x: scrollX, y: scrollY, height: innerHeight, scale: devicePixelRatio };
      },
      args: [left, top]
    });
    return frame.result;
  }

  const initial = await viewportAt(null, null);
  const scale = initial.scale;
  const canvas = new OffscreenCanvas(Math.round(clip.width * scale), Math.round(clip.height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  // A sobreposição deixa o cabeçalho fixo acima da parte nova de cada captura.
  const margin = Math.floor(initial.height / 5);
  let written = 0;
  try {
    while (written < canvas.height) {
      const next = clip.y + written / scale;
      const view = await viewportAt(0, Math.max(0, next - margin));
      const sx = Math.round((clip.x - view.x) * scale);
      const sy = Math.round((next - view.y) * scale);
      if (sy < 0 || sy >= view.height * scale || sx < 0) return null;

      const { data } = await send("Page.captureScreenshot", {
        format: "png",
        fromSurface: true,
        captureBeyondViewport: false
      });
      const response = await fetch(`data:image/png;base64,${data}`);
      const bitmap = await createImageBitmap(await response.blob());
      try {
        const rows = Math.min(bitmap.height - sy, canvas.height - written);
        if (rows <= 0 || sx + canvas.width > bitmap.width) return null;
        ctx.drawImage(bitmap, sx, sy, canvas.width, rows, 0, written, canvas.width, rows);
        written += rows;
      } finally {
        bitmap.close();
      }
    }
  } finally {
    await viewportAt(initial.x, initial.y);
  }

  const png = await canvas.convertToBlob({ type: "image/png" });
  return `data:image/png;base64,${await blobToBase64(png)}`;
}

async function captureAndDownloadElementWithFallback({
  tabId,
  windowId,
  pageRect,
  viewportRect,
  devicePixelRatio,
  suggestedName,
  preferVisibleTab = false,
  includeDataUrl,
  doDownload = true
}) {
  if (preferVisibleTab) {
    try {
      const visibleResult = await captureAndDownloadVisibleTab({
        windowId,
        viewportRect,
        devicePixelRatio,
        suggestedName,
        includeDataUrl,
        doDownload
      });

      return {
        ...visibleResult,
        captureMethod: "visible-tab"
      };
    } catch (err) {
      console.warn("[DOM Selector] captureVisibleTab falhou, usando CDP:", err);
    }
  }

  try {
    const elementResult = await captureAndDownloadElement({
      tabId,
      pageRect,
      suggestedName,
      includeDataUrl,
      doDownload
    });

    return {
      ...elementResult,
      captureMethod: ext.tabs.captureTab ? "capture-tab" : "cdp"
    };
  } catch (err) {
    console.warn("[DOM Selector] Captura do elemento falhou, usando captureVisibleTab:", err);

    const fallbackResult = await captureAndDownloadVisibleTab({
      windowId,
      viewportRect,
      devicePixelRatio,
      suggestedName,
      includeDataUrl,
      doDownload
    });

    return {
      ...fallbackResult,
      captureMethod: "visible-tab-fallback"
    };
  }
}

async function captureAndDownloadVisibleTab({
  windowId,
  viewportRect,
  devicePixelRatio = 1,
  suggestedName,
  includeDataUrl = false,
  doDownload = true
}) {
  if (typeof windowId !== "number") {
    throw new Error("windowId inválido para captureVisibleTab.");
  }

  const safeName = sanitizeFilename(suggestedName || `capture-${Date.now()}`);
  const filename = `domnodeshot/${safeName}.png`;

  const visibleDataUrl = await ext.tabs.captureVisibleTab(windowId, {
    format: "png"
  });

  const dataUrl = await cropDataUrlToViewportRect(
    visibleDataUrl,
    viewportRect,
    devicePixelRatio
  );

  const downloadId = doDownload
    ? await ext.downloads.download({
        url: dataUrl,
        filename,
        saveAs: true
      })
    : null;

  return {
    downloadId,
    ...(includeDataUrl ? { dataUrl } : null)
  };
}

async function cropDataUrlToViewportRect(dataUrl, rect, devicePixelRatio = 1) {
  try {
    if (!rect || typeof rect.x !== "number") return dataUrl;
    if (!globalThis.OffscreenCanvas || !globalThis.createImageBitmap) return dataUrl;

    const resp = await fetch(dataUrl);
    const blob = await resp.blob();
    const bitmap = await createImageBitmap(blob);

    const dpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;

    const sx = Math.max(0, Math.floor(rect.x * dpr));
    const sy = Math.max(0, Math.floor(rect.y * dpr));
    const maxW = Math.max(0, bitmap.width - sx);
    const maxH = Math.max(0, bitmap.height - sy);
    const sw = Math.min(maxW, Math.max(1, Math.ceil(rect.width * dpr)));
    const sh = Math.min(maxH, Math.max(1, Math.ceil(rect.height * dpr)));

    if (!sw || !sh) {
      bitmap.close?.();
      return dataUrl;
    }

    const canvas = new OffscreenCanvas(sw, sh);
    const ctx = canvas.getContext("2d", { alpha: true });
    if (!ctx) {
      bitmap.close?.();
      return dataUrl;
    }

    ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
    bitmap.close?.();

    const croppedBlob = await canvas.convertToBlob({ type: "image/png" });
    const croppedBase64 = await blobToBase64(croppedBlob);
    return `data:image/png;base64,${croppedBase64}`;
  } catch {
    return dataUrl;
  }
}

async function blobToBase64(blob) {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";

  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }

  return btoa(binary);
}

function sanitizeFilename(name) {
  return String(name)
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^a-zA-Z0-9._-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 80) || "capture";
}

// Injeção defensiva: tenta enviar "PING"; se não houver receiver, injeta.
async function ensureInjected(tabId) {
  const hasReceiver = await ping(tabId);
  if (hasReceiver) return;

  await ext.scripting.executeScript({
    target: { tabId, allFrames: true },
    files: ["content.js"]
  });

  // Após injetar, confirmamos que está pronto.
  await ping(tabId);
}

async function ping(tabId) {
  try {
    await ext.tabs.sendMessage(tabId, { type: "PING" });
    return true;
  } catch {
    return false;
  }
}

async function withDebugger(tabId, fn) {
  if (!ext.debugger) {
    throw new Error("API debugger indisponível neste navegador.");
  }

  const target = { tabId };

  await ext.debugger.attach(target, "1.3");
  try {
    const send = (method, params = {}) =>
      ext.debugger.sendCommand(target, method, params);

    return await fn(send);
  } finally {
    try {
      await ext.debugger.detach(target);
    } catch {
      // ignora (aba fechada, debugger já removido etc.)
    }
  }
}
