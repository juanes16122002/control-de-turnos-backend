const express = require('express');
const router = express.Router();
const { verificarToken } = require('../middlewares/auth.middleware');
const {
  adminCrearValidator, adminNombreValidator, adminContrasenaValidator, miContrasenaValidator, idParam, handleErrors,
} = require('../middlewares/validation.middleware');
const c = require('../controllers/administradores.controller');

// Middleware por ruta (no router.use): este router se monta en la raíz
router.get('/administradores', verificarToken, c.listar);
router.post('/administradores', verificarToken, adminCrearValidator, c.crear);
router.put('/administradores/:id', verificarToken, idParam, adminNombreValidator, c.actualizar);
router.post('/administradores/:id/contrasena', verificarToken, idParam, adminContrasenaValidator, c.restablecerContrasena);
router.post('/administradores/:id/desactivar', verificarToken, idParam, handleErrors, c.desactivar);
router.post('/administradores/:id/reactivar', verificarToken, idParam, handleErrors, c.reactivar);
router.post('/mi-cuenta/contrasena', verificarToken, miContrasenaValidator, c.cambiarMiContrasena);

module.exports = router;
