import type { ThemeTokensPayload } from '@sartham/sdk/themes';
import { THEME_PREVIEW_MESSAGE_TYPE } from '@/components/runtime/ThemePreviewListener';

export { THEME_PREVIEW_MESSAGE_TYPE };

/** Typed envelope posted to the preview iframe. Carries tokens only, never manifest settings. */
export interface ThemePreviewMessage {
  type: typeof THEME_PREVIEW_MESSAGE_TYPE;
  channelId: string;
  payload: ThemeTokensPayload;
}

/** Posts a theme preview envelope to the iframe, targeting only the current origin. No-op without a window. */
export function sendThemePreview(
  iframe: HTMLIFrameElement | null,
  channelId: string,
  payload: ThemeTokensPayload,
): void {
  const target = iframe?.contentWindow;
  if (!target) return;
  const message: ThemePreviewMessage = { type: THEME_PREVIEW_MESSAGE_TYPE, channelId, payload };
  target.postMessage(message, window.location.origin);
}
