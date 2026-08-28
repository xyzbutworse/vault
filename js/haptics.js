// VAULT haptics.
//
// Uses navigator.vibrate where the WebView genuinely supports it (Android;
// iOS Safari/WebKit does not expose it to the web). Every call is guarded and
// degrades to a no-op. Patterns are short and restrained.
//
// Type = 'light' | 'medium' | 'success' | 'error'

const PATTERNS = {
  light: 6,
  medium: 12,
  success: [10, 40, 14],
  error: [30, 40, 30],
};

let available = null;

function supported() {
  if (available !== null) return available;
  try {
    available = typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function';
  } catch {
    available = false;
  }
  return available;
}

export function haptic(type = 'light') {
  if (!supported()) return;
  try {
    if (!document.hasFocus()) return;
    // Chromium requires transient user activation for navigator.vibrate and
    // logs a console error when it is missing. Skip quietly when there is no
    // real tap in flight — this degrades gracefully and keeps the console clean.
    const activation = navigator.userActivation;
    if (activation && !activation.isActive) return;
    navigator.vibrate(PATTERNS[type] ?? PATTERNS.light);
  } catch (_) {}
}

export function hapticsSupported() {
  return supported();
}