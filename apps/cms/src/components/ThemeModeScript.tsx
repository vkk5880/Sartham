export type ThemeColorScheme = 'auto' | 'light' | 'dark';

export interface ThemeModeScriptProps {
  defaultScheme?: ThemeColorScheme;
}

const SCHEMES: readonly ThemeColorScheme[] = ['auto', 'light', 'dark'];

/** Whitelists the scheme so no untrusted string can reach the inline script. */
function safeScheme(value: unknown): ThemeColorScheme {
  return typeof value === 'string' && (SCHEMES as readonly string[]).includes(value) ? (value as ThemeColorScheme) : 'auto';
}

/**
 * Builds the synchronous pre-paint script. An explicit `localStorage` choice wins over `defaultScheme`.
 * It touches no request-bound state (only localStorage), so the public page stays cache-pure.
 */
export function buildThemeModeInitScript(defaultScheme: ThemeColorScheme = 'auto'): string {
  const scheme = safeScheme(defaultScheme);
  return (
    "(function(){try{var d=document.documentElement,m=null;" +
    "try{m=window.localStorage.getItem('cms-theme-mode');}catch(e){}" +
    "var s=(m==='dark'||m==='light')?m:'" +
    scheme +
    "';var k=s==='dark'||(s==='auto'&&typeof window.matchMedia==='function'&&window.matchMedia('(prefers-color-scheme: dark)').matches);" +
    "d.classList.toggle('dark',k);}catch(e){}})();"
  );
}

export function ThemeModeScript({ defaultScheme = 'auto' }: ThemeModeScriptProps) {
  return <script dangerouslySetInnerHTML={{ __html: buildThemeModeInitScript(defaultScheme) }} />;
}
