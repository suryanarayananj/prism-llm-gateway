import { useCallback, useEffect, useState } from 'react';

const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '');

/**
 * Turn raw fetch/API errors into a short title + user-facing body.
 * @param {unknown} errOrMessage
 * @param {'error' | 'success'} [tone]
 */
export function formatFlash(errOrMessage, tone = 'error') {
  const raw =
    typeof errOrMessage === 'string'
      ? errOrMessage
      : errOrMessage?.message || String(errOrMessage || 'Unexpected error');

  if (tone === 'success') {
    return {
      tone: 'success',
      title: 'Saved',
      message: raw,
    };
  }

  if (/failed to fetch|networkerror|load failed|network request failed/i.test(raw)) {
    const health = API_BASE ? `${API_BASE}/health` : 'the gateway /health URL';
    return {
      tone: 'error',
      title: 'Backend unavailable',
      message: `Prism could not reach the API. On the free Render plan the service sleeps when idle. Open ${health}, wait until it returns status ok, then try again.`,
    };
  }

  if (/sign in|unauthorized|401/i.test(raw)) {
    return {
      tone: 'error',
      title: 'Sign in required',
      message: 'Your session expired or is not authorized. Sign in again to continue.',
    };
  }

  return {
    tone: 'error',
    title: 'Something went wrong',
    message: raw,
  };
}

export function MessagePopup({ open, tone = 'error', title, message, onClose }) {
  useEffect(() => {
    if (!open || tone !== 'success') {
      return undefined;
    }
    const timer = window.setTimeout(() => onClose?.(), 3200);
    return () => window.clearTimeout(timer);
  }, [open, tone, onClose]);

  if (!open) {
    return null;
  }

  return (
    <div className="message-overlay" role="presentation" onClick={onClose}>
      <div
        className={`message-dialog message-${tone}`}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="message-dialog-title"
        aria-describedby="message-dialog-body"
        onClick={(event) => event.stopPropagation()}
      >
        <h3 id="message-dialog-title">{title}</h3>
        <p id="message-dialog-body">{message}</p>
        <div className="message-actions">
          <button type="button" onClick={onClose}>
            OK
          </button>
        </div>
      </div>
    </div>
  );
}

/** @returns {{ showSuccess: (message: string) => void, showError: (err: unknown) => void, clear: () => void, popup: import('react').ReactNode }} */
export function useFlash() {
  const [flash, setFlash] = useState(null);

  const clear = useCallback(() => setFlash(null), []);

  const showSuccess = useCallback((message) => {
    setFlash(formatFlash(message, 'success'));
  }, []);

  const showError = useCallback((err) => {
    setFlash(formatFlash(err, 'error'));
  }, []);

  const popup = (
    <MessagePopup
      open={Boolean(flash)}
      tone={flash?.tone}
      title={flash?.title}
      message={flash?.message}
      onClose={clear}
    />
  );

  return { showSuccess, showError, clear, popup };
}
