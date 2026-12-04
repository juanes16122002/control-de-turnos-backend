const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const { claveLimite } = require('../config/proxy');
const { marcarAsistenciaValidator, misMarcasValidator } = require('../middlewares/validation.middleware');
const asistencia = require('../controllers/asistencia.controller');

// Rutas PÚBLICAS del kiosco de asistencia (sin JWT): el empleado se identifica con su nombre y su PIN.
// El límite por IP es amplio porque un kiosco comparte IP entre todos los trabajadores
// (cambios de turno); la protección fuerte contra fuerza bruta es el bloqueo por empleado.
const marcarLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  message: { error: 'Demasiadas solicitudes desde este dispositivo. Espera un momento.' },
  standardHeaders: true,
  legacyHeaders: false,
  // IP real del cliente (Cloudflare en Render, trust proxy en otros entornos)
  keyGenerator: claveLimite,
});

// No hay ruta pública con la lista de técnicos: cada uno escribe su nombre al marcar.
router.get('/kiosco/config', asistencia.configKiosco);
router.post('/kiosco/marcar', marcarLimiter, marcarAsistenciaValidator, asistencia.marcar);
// El técnico consulta sus propias marcas (derecho de acceso), con nombre y PIN
router.post('/kiosco/mis-marcas', marcarLimiter, misMarcasValidator, asistencia.misMarcas);
router.post('/kiosco/mis-marcas/pdf', marcarLimiter, misMarcasValidator, asistencia.misMarcasPdf);

module.exports = router;
