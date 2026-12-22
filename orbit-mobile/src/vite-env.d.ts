/// <reference types="vite/client" />

interface BarcodeDetector {
  detect(image: HTMLVideoElement | HTMLImageElement | ImageBitmap): Promise<Array<{ rawValue: string }>>;
}

declare const BarcodeDetector: {
  new(options?: { formats: string[] }): BarcodeDetector;
};

declare const __APP_VERSION__: string;
declare const __BUILD_TIME__: string;
declare const __BUILD_REVISION__: string;
declare const __BUILD_PROMPT__: string | null;
declare const __BUILD_ID__: string;
declare const __BUILD_SOURCE_FINGERPRINT__: string | null;
declare const __BUILD_SOURCE_FINGERPRINT__: string | null;

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

interface Navigator {
  standalone?: boolean;
}
