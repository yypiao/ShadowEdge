import type { JueJieBridge } from '@shadowedge/core/local-bridge';

declare global {
  interface Window {
    juejieBridge?: JueJieBridge;
  }
}

export {};
