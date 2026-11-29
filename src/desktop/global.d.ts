// `window.ussp`, defined by src/desktop/preload.ts. See contract.ts for the API.
import type { UsspApi } from './contract';

declare global {
  interface Window {
    readonly ussp: UsspApi;
  }
}

export {};
