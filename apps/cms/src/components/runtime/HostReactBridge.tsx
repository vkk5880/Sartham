'use client';

import * as React from 'react';
import * as ReactDOM from 'react-dom';
import * as ReactDOMClient from 'react-dom/client';
import * as JSXRuntime from 'react/jsx-runtime';

export interface CmsReactHost {
  readonly React: typeof React;
  readonly ReactDOM: typeof ReactDOM;
  readonly ReactDOMClient: typeof ReactDOMClient;
  readonly JSXRuntime: typeof JSXRuntime;
}

declare global {
  // eslint-disable-next-line no-var
  var __CMS_REACT_HOST__: CmsReactHost | undefined;
}

/**
 * Idempotently publishes the host React singletons on `globalThis.__CMS_REACT_HOST__`.
 * The bridge object is frozen and the global is non-writable and non-configurable,
 * so Zone 3 bundles cannot replace or patch it.
 */
export function ensureHostReactBridge(): CmsReactHost {
  const existing = Object.getOwnPropertyDescriptor(globalThis, '__CMS_REACT_HOST__');
  if (existing && existing.value) return existing.value as CmsReactHost;

  const bridge: CmsReactHost = Object.freeze({
    React,
    ReactDOM,
    ReactDOMClient,
    JSXRuntime,
  });
  Object.defineProperty(globalThis, '__CMS_REACT_HOST__', {
    value: bridge,
    writable: false,
    configurable: false,
    enumerable: false,
  });
  return bridge;
}

ensureHostReactBridge();

export function HostReactBridge(): null {
  ensureHostReactBridge();
  return null;
}

export default HostReactBridge;
