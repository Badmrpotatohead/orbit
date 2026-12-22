import { useCallback, useEffect, useState } from 'react';
import { openPairing, savedPairing } from '../services/pairedCredential.js';
import { frameHandle } from '../services/accountSession';
import { api } from '../services/api';

const TOKEN_KEY = 'orbit-token';
const AUTH_ERROR_KEY = 'orbit-auth-error';

function clearPersistedToken() {
  localStorage.removeItem(TOKEN_KEY);
  document.cookie = 'orbit-token=; path=/; max-age=0; SameSite=Strict';
}

function consumeAuthError(): string | undefined {
  const reason = sessionStorage.getItem(AUTH_ERROR_KEY) || undefined;
  sessionStorage.removeItem(AUTH_ERROR_KEY);
  return reason;
}

export function useAuth() {
  const urlToken = (() => {
    const params = new URLSearchParams(window.location.search);
    return params.get('token');
  })();

  const [token, setTokenState] = useState<string | null>(() => frameHandle() || openPairing(urlToken, localStorage, document));
  const [validating, setValidating] = useState<boolean>(() => Boolean(
    frameHandle() || urlToken || savedPairing(localStorage, document),
  ));
  const [bootToken] = useState(token);
  const [authError, setAuthError] = useState<string | undefined>(consumeAuthError);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.has('token')) {
      const url = new URL(window.location.href);
      url.searchParams.delete('token');
      window.history.replaceState({}, '', url.pathname + url.hash);
    }
  }, []);

  useEffect(() => {
    const onInvalidated = () => {
      setTokenState(null);
      setAuthError('invalid_token');
    };
    window.addEventListener('orbit:auth-invalidated', onInvalidated);
    return () => window.removeEventListener('orbit:auth-invalidated', onInvalidated);
  }, []);

  const validateBootToken = useCallback(async (candidate: string) => {
    setValidating(true);
    const result = await api.validateToken();
    if (result.valid) {
      setTokenState(candidate);
      setAuthError(undefined);
    } else {
      // A single invalid response can be a tunnel/startup artifact. The API
      // service clears persistence and emits an invalidation only after two
      // consecutive definitive invalid_token responses for this bearer.
      if (result.invalidated) setTokenState(null);
      setAuthError(result.reason);
    }
    setValidating(false);
    return result.valid;
  }, []);

  useEffect(() => {
    if (!bootToken) {
      setValidating(false);
      return;
    }
    void validateBootToken(bootToken);
  }, [bootToken, validateBootToken]);

  const setToken = (t: string) => {
    openPairing(t, localStorage, document);
    setTokenState(t);
    setAuthError(undefined);
  };

  const clearToken = () => {
    if (frameHandle()) { window.dispatchEvent(new Event('orbit:machine-leave')); return; }
    clearPersistedToken();
    setTokenState(null);
    setAuthError(undefined);
  };

  const retryAuth = async () => {
    const candidate = savedPairing(localStorage, document);
    if (!candidate) return false;
    localStorage.setItem(TOKEN_KEY, candidate);
    return validateBootToken(candidate);
  };

  return { token, setToken, clearToken, validating, authError, retryAuth };
}
