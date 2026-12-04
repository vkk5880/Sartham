import { afterEach, describe, expect, it } from 'vitest';

import { envServerUrl, envServerUrls } from '../src/features/seo/serverUrl';

const env = process.env as Record<string, string | undefined>;
const saved = { a: env.NEXT_PUBLIC_SERVER_URL, b: env.RENDER_EXTERNAL_URL };

afterEach(() => {
  for (const [k, v] of [['NEXT_PUBLIC_SERVER_URL', saved.a], ['RENDER_EXTERNAL_URL', saved.b]] as const) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
});

describe('seo env server URL', () => {
  it('prefers NEXT_PUBLIC_SERVER_URL', () => {
    env.NEXT_PUBLIC_SERVER_URL = 'https://a.example';
    env.RENDER_EXTERNAL_URL = 'https://b.onrender.com';
    expect(envServerUrl()).toBe('https://a.example');
    expect(envServerUrls()).toEqual(['https://a.example', 'https://b.onrender.com']);
  });

  it('falls back to RENDER_EXTERNAL_URL when the first is unset or blank', () => {
    delete env.NEXT_PUBLIC_SERVER_URL;
    env.RENDER_EXTERNAL_URL = 'https://b.onrender.com';
    expect(envServerUrl()).toBe('https://b.onrender.com');
    env.NEXT_PUBLIC_SERVER_URL = '  ';
    expect(envServerUrl()).toBe('https://b.onrender.com');
  });

  it('returns an empty string when neither is set', () => {
    delete env.NEXT_PUBLIC_SERVER_URL;
    delete env.RENDER_EXTERNAL_URL;
    expect(envServerUrl()).toBe('');
  });
});
