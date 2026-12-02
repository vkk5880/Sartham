// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { THEME_COLOR_TOKEN_KEYS, type ThemeTokensPayload } from '@sartham/sdk/themes';

// Stand-in matching the 2C.1.4 presets contract (`presetId` key). Test-only.
vi.mock('@/lib/themes/presets', () => {
  const make = (c: string) => Object.fromEntries(THEME_COLOR_TOKEN_KEYS.map((k) => [k, c]));
  const presets = {
    'newsroom-classic': { presetId: 'newsroom-classic', lightTokens: make('oklch(0.98 0 0)'), darkTokens: make('oklch(0.2 0 0)') },
    'midnight-ink': { presetId: 'midnight-ink', lightTokens: make('oklch(0.9 0.02 260)'), darkTokens: make('oklch(0.15 0.03 260)') },
  } as const;
  return {
    THEME_PRESETS: presets,
    THEME_PRESET_LIST: Object.values(presets),
    getThemePreset: (id: keyof typeof presets) => presets[id],
  };
});

import { ColorTokenPicker } from '@/components/theme-customizer/ColorTokenPicker';
import { TypographyControls } from '@/components/theme-customizer/TypographyControls';

const colors = (c: string) => Object.fromEntries(THEME_COLOR_TOKEN_KEYS.map((k) => [k, c]));

function baseValue(): ThemeTokensPayload {
  return {
    activeThemeSlug: 'editorial-newsroom',
    presetId: 'newsroom-classic',
    lightTokens: colors('oklch(0.98 0 0)'),
    darkTokens: colors('oklch(0.2 0 0)'),
    radius: 0.5,
    typography: { headingFont: 'Newsreader', bodyFont: 'Inter', typesetSize: 'base', typesetLeading: 'normal' },
    layoutSettings: {
      colorScheme: 'auto',
      navigationLayout: 'inline',
      feedLayout: 'magazine',
      postLayout: 'post-classic',
      layoutWidth: 'boxed',
      showReadingProgress: false,
    },
  } as ThemeTokensPayload;
}

afterEach(cleanup);

function surface(node: React.ReactNode) {
  return render(<div className="cms-admin-surface">{node}</div>);
}

describe('ColorTokenPicker', () => {
  it('choosing midnight-ink emits that palette and keeps activeThemeSlug', () => {
    const onChange = vi.fn();
    surface(<ColorTokenPicker value={baseValue()} onChange={onChange} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Midnight Ink' }));
    expect(onChange).toHaveBeenCalledTimes(1);
    const next = onChange.mock.calls[0]![0] as ThemeTokensPayload;
    expect(next.presetId).toBe('midnight-ink');
    expect(next.activeThemeSlug).toBe('editorial-newsroom');
    expect(next.lightTokens.background).toBe('oklch(0.9 0.02 260)');
  });

  it('a valid oklch value calls onChange', () => {
    const onChange = vi.fn();
    surface(<ColorTokenPicker value={baseValue()} onChange={onChange} />);
    const input = screen.getByLabelText('primary (light)');
    fireEvent.change(input, { target: { value: 'oklch(0.55 0.2 250)' } });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect((onChange.mock.calls[0]![0] as ThemeTokensPayload).lightTokens.primary).toBe('oklch(0.55 0.2 250)');
    expect(input.getAttribute('aria-invalid')).toBeNull();
  });

  it('javascript:alert(1) is marked invalid and never reaches onChange', () => {
    const onChange = vi.fn();
    surface(<ColorTokenPicker value={baseValue()} onChange={onChange} />);
    const input = screen.getByLabelText('primary (light)');
    fireEvent.change(input, { target: { value: 'javascript:alert(1)' } });
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('TypographyControls', () => {
  it('the heading font select calls onChange with Playfair Display', () => {
    const onChange = vi.fn();
    surface(<TypographyControls value={baseValue()} onChange={onChange} />);
    fireEvent.change(screen.getByLabelText('Heading font'), { target: { value: 'Playfair Display' } });
    const next = onChange.mock.calls[0]![0] as ThemeTokensPayload;
    expect(next.typography.headingFont).toBe('Playfair Display');
    expect(next.typography.bodyFont).toBe('Inter');
  });

  it('the radius slider calls onChange with a numeric radius', () => {
    const onChange = vi.fn();
    surface(<TypographyControls value={baseValue()} onChange={onChange} />);
    const slider = screen.getByRole('slider');
    fireEvent.change(slider, { target: { value: '0.8' } });
    expect(onChange).toHaveBeenCalled();
    expect((onChange.mock.calls[0]![0] as ThemeTokensPayload).radius).toBeCloseTo(0.8);
  });
});
