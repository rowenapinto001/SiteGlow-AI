import { validateCloudflareConnection } from './lib/cloudflare';
import { generateWithConfiguredProvider } from './lib/providerRunner';
import { buildYPositions } from './lib/captureMath';
import { normalizePublicUrl } from './lib/url';
import {
  deleteApiKey,
  getPrivateConfig,
  getPublicConfig,
  markConnectionInactive,
  saveValidatedConfig
} from './lib/storage';
import { SiteGlowException, toSiteGlowError } from './lib/errors';
import type {
  BackgroundRequest,
  BackgroundResponse,
  CapturedPage,
  CaptureSlice,
  StitchResponse
} from './shared/types';

chrome.runtime.onInstalled.addListener(() => {
  configureSidePanel().catch(() => undefined);
});

chrome.runtime.onStartup.addListener(() => {
  configureSidePanel().catch(() => undefined);
});

chrome.action.onClicked.addListener((tab) => {
  openSidePanel(tab.windowId).catch(() => undefined);
});

chrome.runtime.onMessage.addListener((request: BackgroundRequest, _sender, sendResponse) => {
  if (!request || typeof request !== 'object' || !('type' in request)) {
    return false;
  }

  handleMessage(request)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((error) => sendResponse({ ok: false, error: toSiteGlowError(error) }));

  return true;
});

async function handleMessage(request: BackgroundRequest): Promise<unknown> {
  switch (request.type) {
    case 'GET_CONFIG':
      return getPublicConfig();
    case 'SAVE_CONFIG':
      return saveValidatedConfig(request.payload);
    case 'DELETE_KEY':
      return deleteApiKey();
    case 'TEST_CLOUDFLARE':
      return testCloudflareConnection(request.payload);
    case 'CAPTURE_SITE':
      return captureWebsite(request.payload.url);
    case 'GENERATE_REDESIGN':
      return generateFromStoredKey(request.payload);
    case 'DOWNLOAD_IMAGE':
      return downloadImage(request.payload.dataUrl, request.payload.filename);
    default:
      throw new SiteGlowException({
        code: 'unknown_message',
        message: 'The extension received an unknown command.'
      });
  }
}

async function configureSidePanel(): Promise<void> {
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  await chrome.sidePanel.setOptions({
    path: 'index.html',
    enabled: true
  });
}

async function openSidePanel(windowId?: number): Promise<void> {
  if (windowId) {
    // Call synchronously before any await so Chrome preserves the user gesture.
    await chrome.sidePanel.open({ windowId });
    return;
  }

  await configureSidePanel();
  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (activeTab?.windowId) {
    await chrome.sidePanel.open({ windowId: activeTab.windowId });
  }
}

async function testCloudflareConnection(payload?: { accountId?: string; apiToken?: string; model?: string }) {
  const config = await getPrivateConfig();
  const inputAccountId = payload?.accountId?.trim();
  const inputApiToken = payload?.apiToken?.trim();
  const accountId = inputAccountId || config.cloudflareAccountId;
  const apiToken = inputApiToken || config.cloudflareToken;
  const testingUnsaved = Boolean(
    inputApiToken || (inputAccountId && inputAccountId !== config.cloudflareAccountId)
  );

  if (!accountId || !apiToken) {
    throw new SiteGlowException({
      code: 'cloudflare_missing_credentials',
      message: 'Enter and save your Cloudflare Account ID and Workers AI API token before testing.'
    });
  }

  try {
    return { ...await validateCloudflareConnection({ accountId, apiToken }), testedAt: new Date().toISOString() };
  } catch (error) {
    if (!testingUnsaved) {
      await markConnectionInactive();
    }
    throw error;
  }
}

async function generateFromStoredKey(payload: {
  beforeDataUrl: string;
  url: string;
  instructions?: string;
  pageTitle?: string;
  beforeWidth?: number;
  beforeHeight?: number;
}) {
  return generateWithConfiguredProvider(await getPrivateConfig(), payload);
}

async function captureWebsite(inputUrl: string): Promise<CapturedPage> {
  const url = normalizePublicUrl(inputUrl);
  const tab = await chrome.tabs.create({ url, active: true });

  if (!tab.id || !tab.windowId) {
    if (tab.id) {
      await chrome.tabs.remove(tab.id).catch(() => undefined);
    }
    throw new SiteGlowException({
      code: 'capture_tab_failed',
      message: 'Chrome could not open a capture tab for this URL.'
    });
  }

  try {
    await waitForTabComplete(tab.id);
    await sleep(900);

    const metrics = await getPageMetrics(tab.id);
    const yPositions = buildYPositions(metrics.pageHeight, metrics.viewportHeight);
    const slices: CaptureSlice[] = [];

    for (const y of yPositions) {
      await scrollTabTo(tab.id, y);
      await sleep(CAPTURE_INTERVAL_MS);
      const dataUrl = await captureVisible(tab.windowId);
      slices.push({
        dataUrl,
        y,
        viewportWidth: metrics.viewportWidth,
        viewportHeight: metrics.viewportHeight,
        pageWidth: metrics.viewportWidth,
        pageHeight: metrics.pageHeight,
        deviceScaleFactor: metrics.deviceScaleFactor
      });
    }

    await scrollTabTo(tab.id, 0);
    const stitched = await stitchSlices(slices);
    const latest = await chrome.tabs.get(tab.id);

    return {
      dataUrl: stitched.dataUrl,
      url: latest.url || url,
      title: latest.title || '',
      width: stitched.width,
      height: stitched.height,
      deviceScaleFactor: metrics.deviceScaleFactor,
      slices: slices.length,
      scaled: stitched.scaled
    };
  } finally {
    await chrome.tabs.remove(tab.id).catch(() => undefined);
  }
}

async function stitchSlices(slices: CaptureSlice[]): Promise<StitchResponse> {
  await ensureOffscreenDocument();
  const response = (await chrome.runtime.sendMessage({
    type: 'STITCH_SCREENSHOTS',
    slices
  })) as StitchResponse;

  if (!response?.dataUrl) {
    throw new SiteGlowException({
      code: 'stitch_failed',
      message: 'Chrome could not stitch the full-page screenshot.',
      detail: response?.error || JSON.stringify(response)
    });
  }

  return response;
}

let creatingOffscreen: Promise<void> | null = null;

async function ensureOffscreenDocument(): Promise<void> {
  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }

  const pending = (async () => {
    if (await chrome.offscreen.hasDocument()) {
      return;
    }

    await chrome.offscreen.createDocument({
      url: chrome.runtime.getURL('offscreen.html'),
      reasons: [chrome.offscreen.Reason.BLOBS],
      justification: 'Stitch full-page website screenshots with canvas before sending them to the selected AI provider.'
    });
  })();

  creatingOffscreen = pending;
  try {
    await pending;
  } finally {
    creatingOffscreen = null;
  }
}

function waitForTabComplete(tabId: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      clearTimeout(timeout);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
    };

    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error !== undefined) {
        reject(error);
      } else {
        resolve();
      }
    };

    const timeout = setTimeout(() => {
      finish(new SiteGlowException({
        code: 'capture_timeout',
        message: 'The website took too long to load for capture.'
      }));
    }, 30_000);

    const onUpdated = (updatedTabId: number, changeInfo: chrome.tabs.OnUpdatedInfo) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        finish();
      }
    };

    const onRemoved = (removedTabId: number) => {
      if (removedTabId === tabId) {
        finish(new SiteGlowException({
          code: 'capture_tab_closed',
          message: 'The capture tab was closed before the screenshot finished.'
        }));
      }
    };

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    chrome.tabs.get(tabId).then((tab) => {
      if (tab.status === 'complete') {
        finish();
      }
    }).catch((error) => finish(error));
  });
}

async function getPageMetrics(tabId: number) {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const doc = document.documentElement;
      const body = document.body;
      const pageHeight = Math.max(
        doc.scrollHeight,
        body?.scrollHeight || 0,
        doc.offsetHeight,
        body?.offsetHeight || 0,
        window.innerHeight
      );

      return {
        pageHeight,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        deviceScaleFactor: window.devicePixelRatio || 1
      };
    }
  });

  if (!result.result) {
    throw new SiteGlowException({
      code: 'capture_metrics_failed',
      message: 'Could not read the page dimensions for screenshot capture.'
    });
  }

  return result.result;
}

async function scrollTabTo(tabId: number, y: number): Promise<void> {
  await chrome.scripting.executeScript({
    target: { tabId },
    args: [y],
    func: (scrollY: number) => {
      window.scrollTo({ top: scrollY, left: 0, behavior: 'instant' });
    }
  });
}

async function downloadImage(dataUrl: string, filename: string) {
  const id = await chrome.downloads.download({
    url: dataUrl,
    filename,
    saveAs: true
  });

  return { id };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Chrome caps captureVisibleTab at MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND,
 * which is two per second, so calls must be at least 500ms apart. This was
 * 450ms, under the limit by just enough that a full-page capture failed on any
 * page tall enough to need several slices:
 *
 *   This request exceeds the MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND quota.
 */
const CAPTURE_INTERVAL_MS = 600;

/**
 * Even at a safe interval the quota is shared across the whole window, so
 * anything else capturing at the same time can still trip it. Back off and
 * retry rather than failing the entire capture on one slice.
 */
async function captureVisible(windowId: number, attempt = 0): Promise<string> {
  try {
    return await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (attempt < 3 && /quota|MAX_CAPTURE_VISIBLE_TAB/i.test(message)) {
      await sleep(CAPTURE_INTERVAL_MS * (attempt + 2));
      return captureVisible(windowId, attempt + 1);
    }
    throw error;
  }
}

export type MessageResult<T> = BackgroundResponse<T>;
