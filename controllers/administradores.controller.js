const service = require('../services/administradores.service');
const catchAsync = require('../middlewares/catchAsync');
const logger = require('../utils/logger');

const id = (req) => Number(req.params.id);
// Quién hizo qué con las cuentas queda en el log del servidor
const registrar = (req, accion, cuenta) => {
  logger.info(`[cuentas] ${req.admin.usuario} ${accion} la cuenta ${cuenta.usuario} (#${cuenta.id})`);
};

exports.listar = catchAsync(async (req, res) => {
  res.json(await service.listar());
});

exports.crear = catchAsync(async (req, res) => {
  const { usuario, nombre, contrasena } = req.body;
  const cuenta = await service.crear({ usuario, nombre, contrasena }, req.admin.id);
  registrar(req, 'creó', cuenta);
  res.status(201).json(cuenta);
});

exports.actualizar = catchAsync(async (req, res) => {
  const cuenta = await service.actualizar(id(req), { nombre: req.body.nombre });
  registrar(req, 'cambió el nombre de', cuenta);
  res.json(cuenta);
});

exports.restablecerContrasena = catchAsync(async (req, res) => {
  const cuenta = await service.restablecerContrasena(id(req), req.body.contrasena, req.admin.id);
  registrar(req, 'restableció la contraseña de', cuenta);
  res.json(cuenta);
});

exports.desactivar = catchAsync(async (req, res) => {
  const cuenta = await service.desactivar(id(req), req.admin.id);
  registrar(req, 'desactivó', cuenta);
  res.json(cuenta);
});

exports.reactivar = catchAsync(async (req, res) => {
  const cuenta = await service.reactivar(id(req));
  registrar(req, 'reactivó', cuenta);
  res.json(cuenta);
});

exports.cambiarMiContrasena = catchAsync(async (req, res) => {
  await service.cambiarMiContrasena(req.admin.id, req.body.actual, req.body.nueva);
  logger.info(`[cuentas] ${req.admin.usuario} cambió su contraseña`);
  res.json({ message: 'Contraseña cambiada. Inicia sesión con la nueva.' });
});
