import type { SeltBridge } from "../shared/types";

declare global {
  interface Window {
    selt: SeltBridge;
  }
}

export {};