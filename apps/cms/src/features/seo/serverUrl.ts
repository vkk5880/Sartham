/** Env-derived public origin candidate: `NEXT_PUBLIC_SERVER_URL`, then Render's `RENDER_EXTERNAL_URL`. */
export function envServerUrls(): Array<string | undefined> {
  return [process.env.NEXT_PUBLIC_SERVER_URL, process.env.RENDER_EXTERNAL_URL];
}

/** First non-empty env candidate (trimmed), or ''. Callers still validate the origin. */
export function envServerUrl(): string {
  for (const v of envServerUrls()) {
    const t = (v ?? '').trim();
    if (t) return t;
  }
  return '';
}
