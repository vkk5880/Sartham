import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const appDir = path.resolve(__dirname, '../src/app');
const read = (p: string) => readFileSync(p, 'utf8');
const previewLayout = read(path.join(appDir, '(frontend-preview)/__preview/layout.tsx'));

describe('preview layout theme mounting', () => {
  it('imports the listener, mode script and token compiler', () => {
    expect(previewLayout).toContain("from '@/components/runtime/ThemePreviewListener'");
    expect(previewLayout).toContain("from '@/components/ThemeModeScript'");
    expect(previewLayout).toContain("from '@/lib/themes/tokenCompiler'");
    expect(previewLayout).toContain('compileThemeTokensCss(');
    expect(previewLayout).toContain('<ThemePreviewListener');
    expect(previewLayout).toContain('id="cms-theme-tokens"');
  });

  it('keeps the dock gate and force-dynamic', () => {
    expect(previewLayout).toContain('AdminFrontendDock');
    expect(previewLayout).toContain("sec-fetch-dest')?.toLowerCase() === 'iframe'");
    expect(previewLayout).toMatch(/export const dynamic = 'force-dynamic'/);
  });

  it('authenticates before reading drafts and never uses overrideAccess true', () => {
    expect(previewLayout.indexOf('payload.auth(')).toBeLessThan(previewLayout.indexOf('payload.findGlobal('));
    expect(previewLayout).toContain('overrideAccess: false');
    expect(previewLayout).not.toContain('overrideAccess: true');
  });

  // 2C.6.3 mounts InlineVisualProvider here; it must come from the inline-editor feature only.
  it('imports nothing from theme-customizer, @payloadcms/ui or custom.css and mounts InlineVisualProvider from the feature', () => {
    expect(previewLayout).not.toMatch(/theme-customizer/);
    expect(previewLayout).not.toMatch(/@payloadcms\/ui/);
    expect(previewLayout).not.toMatch(/custom\.css/);
    expect(previewLayout).toContain("from '@/features/inline-editor/InlineVisualProvider'");
  });

  it('(frontend) layout has no listener reference or request-scoped calls', () => {
    const src = read(path.join(appDir, '(frontend)/layout.tsx'));
    expect(src).not.toContain('ThemePreviewListener');
    expect(src).not.toMatch(/\b(cookies|headers|draftMode)\s*\(/);
  });

  it('%5F_preview bridge re-exports the layout', () => {
    const src = read(path.join(appDir, '(frontend-preview)/%5F_preview/layout.tsx'));
    expect(src).toContain("@/app/(frontend-preview)/__preview/layout");
  });
});
