// VAULT structured logger.
//
// Levels: debug < info < warn < error. Every entry is a plain object with a
// timestamp, level, scope and message. `data` must be a sanitized object —
// session tokens, signatures and private keys are NEVER passed here by
// convention (see events.js for the sanitizer).

function write(level, scope, message, data) {
  const line = `[vault:${scope}] ${message}`;
  const payload = data === undefined ? '' : data;
  if (level === 'error') console.error(line, payload);
  else if (level === 'warn') console.warn(line, payload);
  else console.info(line, payload);
  return { t: Date.now(), level, scope, message };
}

export const logger = {
  debug: (scope, message, data) => write('debug', scope, message, data),
  info: (scope, message, data) => write('info', scope, message, data),
  warn: (scope, message, data) => write('warn', scope, message, data),
  error: (scope, message, data) => write('error', scope, message, data),
};