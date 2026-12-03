/** Hooks run inside the QuickJS-Wasm isolate. They receive plain JSON and return plain JSON. */
export interface HelloRecord {
  title?: string;
  [key: string]: unknown;
}

export const hooks = {
  beforeChange(data: HelloRecord): HelloRecord {
    const title = typeof data.title === 'string' ? data.title.trim() : '';
    return { ...data, title: title || 'Hello, world' };
  },
  afterRead(data: HelloRecord): HelloRecord {
    return { ...data, greeting: `Hello, ${typeof data.title === 'string' ? data.title : 'world'}` };
  },
};
