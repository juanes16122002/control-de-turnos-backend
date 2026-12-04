const logger = require('../utils/logger');
const AppError = require('../utils/AppError');

// Campos que nunca deben quedar en los logs: PIN del kiosco, contraseñas (incluidas la actual y la
// nueva al cambiarla) y tokens. Se comparan sin distinguir mayúsculas.
const SENSITIVE_KEYS = new Set([
  'pin', 'contrasena', 'actual', 'nueva', 'password', 'pass', 'token', 'refreshtoken', 'authorization',
]);

function sanitizarBody(body) {
  if (!body || typeof body !== 'object') return body;
  if (Array.isArray(body)) return body.map(sanitizarBody);
  const copy = {};
  for (const [key, valor] of Object.entries(body)) {
    copy[key] = SENSITIVE_KEYS.has(key.toLowerCase()) ? '[REDACTED]' : sanitizarBody(valor);
  }
  return copy;
}

const errorHandler = (err, req, res, next) => {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({ error: err.message });
  }

  if (err.status === 429) {
    return res.status(429).json({ error: err.message || 'Demasiadas solicitudes' });
  }

  logger.error(`${req.method} ${req.originalUrl} - ${err.message}`, {
    stack: err.stack,
    body: sanitizarBody(req.body),
    params: req.params,
    query: req.query,
  });

  res.status(500).json({ error: 'Error interno del servidor' });
};

module.exports = errorHandler;
module.exports.sanitizarBody = sanitizarBody; // para pruebas
