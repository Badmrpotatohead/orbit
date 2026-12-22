import { useState, useEffect, useRef } from 'react';
import { api } from '../services/api';

function errorMessage(reason: string | undefined): string {
  if (reason === 'invalid_token') return 'Invalid token — check you copied the full token from Orbit Desktop';
  if (reason === 'timeout') return 'Orbit did not respond in time — check the desktop app and your connection';
  if (reason === 'server_error') return 'Server error — try again in a moment';
  if (reason === 'unreachable') return 'Cannot reach Orbit server — check your connection';
  return 'Invalid token or server unreachable';
}

interface Props {
  onConnect: (token: string) => void;
  initialError?: string;
  onRetry?: () => Promise<boolean>;
}

const barcodeDetectorSupported = typeof BarcodeDetector !== 'undefined';

export default function ConnectScreen({ onConnect, initialError, onRetry }: Props) {
  const [input, setInput] = useState('');
  const [error, setError] = useState(initialError ? errorMessage(initialError) : '');
  const [loading, setLoading] = useState(false);
  const [scanning, setScanning] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const animFrameRef = useRef<number>(0);

  const stopCamera = () => {
    cancelAnimationFrame(animFrameRef.current);
    streamRef.current?.getTracks().forEach(t => t.stop());
    streamRef.current = null;
    setScanning(false);
  };

  useEffect(() => () => stopCamera(), []);

  const startScan = async () => {
    setError('');
    setScanning(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }
      const detector = new BarcodeDetector({ formats: ['qr_code'] });
      const scan = async () => {
        if (!streamRef.current || !videoRef.current) return;
        try {
          const codes = await detector.detect(videoRef.current);
          if (codes.length > 0) {
            let token = codes[0].rawValue;
            // QR may encode a full URL with ?token= — extract it if so
            try {
              const url = new URL(token);
              const urlToken = url.searchParams.get('token');
              if (urlToken) token = urlToken;
            } catch { /* raw token value, use as-is */ }
            stopCamera();
            setInput(token);
            setLoading(true);
            localStorage.setItem('orbit-token', token);
            const result = await api.validateToken();
            if (result.valid) {
              onConnect(token);
            } else {
              localStorage.removeItem('orbit-token');
              setError(errorMessage(result.reason));
            }
            setLoading(false);
            return;
          }
        } catch { /* frame not ready */ }
        animFrameRef.current = requestAnimationFrame(scan);
      };
      animFrameRef.current = requestAnimationFrame(scan);
    } catch {
      stopCamera();
      setError('Camera access denied');
    }
  };

  const handleConnect = async () => {
    const trimmed = input.trim();
    if (!trimmed) return;
    setLoading(true);
    setError('');

    localStorage.setItem('orbit-token', trimmed);
    const result = await api.validateToken();
    if (result.valid) {
      onConnect(trimmed);
    } else {
      localStorage.removeItem('orbit-token');
      setError(errorMessage(result.reason));
    }
    setLoading(false);
  };

  const handleRetry = () => {
    if (!onRetry) return;
    setError('');
    void onRetry();
  };

  const recovering = Boolean(initialError);

  return (
    <div className="flex flex-col items-center justify-center h-full px-6">
      <div className="w-16 h-16 rounded-2xl bg-orbit-blue flex items-center justify-center mb-6">
        <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2">
          <circle cx="12" cy="12" r="10" />
          <circle cx="12" cy="12" r="3" />
          <path d="M12 2a15 15 0 0 1 4 10 15 15 0 0 1-4 10" />
          <path d="M12 2a15 15 0 0 0-4 10 15 15 0 0 0 4 10" />
        </svg>
      </div>

      <h1 className="text-2xl font-bold mb-2">{recovering ? 'Reconnect Orbit' : 'Orbit'}</h1>
      <p className="text-orbit-muted text-center mb-8 text-sm">
        {recovering
          ? 'Your session has expired or the connection is unavailable. Try again, or re-scan the QR code from Orbit Desktop → Mobile Setup and paste the new token below.'
          : 'Scan the QR code from Orbit Desktop → Mobile Setup. Pair once to switch between supported machines on your Sivants account.'}
      </p>

      {scanning && (
        <div className="w-full max-w-sm mb-4 relative">
          <video
            ref={videoRef}
            className="w-full rounded-lg"
            playsInline
            muted
          />
          <button
            onClick={stopCamera}
            className="absolute top-2 right-2 bg-black/60 text-white rounded-full px-3 py-1 text-sm min-h-[44px] min-w-[44px]"
          >
            ✕
          </button>
        </div>
      )}

      <div className="w-full max-w-sm space-y-4">
        <div className="flex gap-2">
          <input
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && handleConnect()}
            placeholder="Paste mobile token..."
            className="flex-1 px-4 py-3 rounded-lg bg-orbit-surface border border-orbit-border text-orbit-text placeholder-orbit-muted focus:outline-none focus:border-orbit-blue"
          />
          {barcodeDetectorSupported && (
            <button
              onClick={scanning ? stopCamera : startScan}
              disabled={loading}
              className="flex items-center justify-center rounded-lg bg-orbit-surface border border-orbit-border text-orbit-text disabled:opacity-50 min-h-[44px] min-w-[44px] px-3"
              aria-label="Scan QR code"
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                <circle cx="12" cy="13" r="4" />
              </svg>
            </button>
          )}
        </div>

        {error && <p className="text-red-600 text-sm text-center">{error}</p>}

        {onRetry && (
          <button
            onClick={handleRetry}
            disabled={loading}
            className="w-full py-3 rounded-lg bg-orbit-surface border border-orbit-border text-orbit-text font-semibold disabled:opacity-50 min-h-[44px]"
          >
            Try saved session again
          </button>
        )}

        <button
          onClick={handleConnect}
          disabled={loading || !input.trim()}
          className="w-full py-3 rounded-lg bg-orbit-blue text-white font-semibold disabled:opacity-50 min-h-[44px]"
        >
          Connect
        </button>
      </div>
    </div>
  );
}
