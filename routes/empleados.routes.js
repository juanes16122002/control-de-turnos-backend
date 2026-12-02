const express = require('express');
const router = express.Router();
const { verificarToken } = require('../middlewares/auth.middleware');
const {
  empleadoValidator, empleadoActualizarValidator, idParam, handleErrors,
} = require('../middlewares/validation.middleware');
const empleados = require('../controllers/empleados.controller');

router.use(verificarToken);

router.get('/empleados', empleados.listar);
router.get('/empleados/:id', empleados.obtener);
router.post('/empleados', empleadoValidator, empleados.crear);
router.put('/empleados/:id', empleadoActualizarValidator, empleados.actualizar);
router.post('/empleados/:id/desactivar', idParam, handleErrors, empleados.desactivar);
router.post('/empleados/:id/reactivar', idParam, handleErrors, empleados.reactivar);
// Solo técnicos sin turnos ni asistencias; con registros → 409 (hay que desactivarlo)
router.delete('/empleados/:id', idParam, handleErrors, empleados.eliminar);

module.exports = router;
