const asistenciaService = require('../services/asistencia.service');
const configuracionService = require('../services/configuracion.service');
const exportService = require('../services/export.service');
const catchAsync = require('../middlewares/catchAsync');
const AppError = require('../utils/AppError');

// --- Kiosco (público) ---

exports.configKiosco = catchAsync(async (req, res) => {
  res.json(await asistenciaService.configKiosco());
});

exports.marcar = catchAsync(async (req, res) => {
  const { nombre, pin, tipo, ubicacion, evento_id } = req.body;
  const ubic = ubicacion
    ? { lat: Number(ubicacion.lat), lng: Number(ubicacion.lng), precision_m: ubicacion.precision_m == null ? undefined : Number(ubicacion.precision_m) }
    : null;
  const resultado = await asistenciaService.marcar({
    nombre,
    pin,
    tipo,
    ubicacion: ubic,
    evento_id: evento_id == null ? undefined : Number(evento_id),
  });
  // requiere_evento: aún no se registró nada, el técnico debe elegir el evento
  const creada = tipo === 'entrada' && !resultado.requiere_evento;
  res.status(creada ? 201 : 200).json(resultado);
});

// Mis marcas: POST para que el PIN no viaje en la URL (ni quede en logs ni en el historial)
exports.misMarcas = catchAsync(async (req, res) => {
  const { nombre, pin, mes } = req.body;
  res.json(await asistenciaService.misMarcas({ nombre, pin, mes }));
});

exports.misMarcasPdf = catchAsync(async (req, res) => {
  const { nombre, pin, mes } = req.body;
  const datos = await asistenciaService.misMarcas({ nombre, pin, mes });
  const archivo = `mis_marcas_${datos.mes}.pdf`;
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename=${archivo}`);
  // Datos personales: que ningún proxy ni el navegador los guarde
  res.setHeader('Cache-Control', 'no-store');
  exportService.generarPDFMisMarcas(datos, res);
});

// --- Geocerca (admin) ---

exports.obtenerGeocerca = catchAsync(async (req, res) => {
  res.json(await configuracionService.obtenerGeocerca());
});

exports.guardarGeocerca = catchAsync(async (req, res) => {
  const { activa, lat, lng } = req.body;
  if (activa && (lat == null || lng == null || lat === '' || lng === '')) {
    throw new AppError(400, 'Para activar la geocerca debes indicar la ubicación del local (latitud y longitud)');
  }
  res.json(await configuracionService.guardarGeocerca(req.body));
});

// --- PIN (admin) ---

exports.asignarPin = catchAsync(async (req, res) => {
  if (!(await asistenciaService.asignarPin(Number(req.params.id), req.body.pin))) {
    throw new AppError(404, 'Técnico no encontrado');
  }
  res.json({ message: 'PIN asignado correctamente' });
});

exports.quitarPin = catchAsync(async (req, res) => {
  if (!(await asistenciaService.quitarPin(Number(req.params.id)))) {
    throw new AppError(404, 'Técnico no encontrado');
  }
  res.json({ message: 'PIN eliminado. El técnico ya no puede marcar en el kiosco.' });
});

// --- Asistencias (admin) ---

exports.listar = catchAsync(async (req, res) => {
  res.json(await asistenciaService.listar(req.query));
});

exports.activas = catchAsync(async (req, res) => {
  res.json(await asistenciaService.activas());
});

// Quién hizo el cambio y por qué: queda en el historial de la asistencia
const autoria = (req) => ({ usuario: req.usuario, adminId: req.admin?.id, motivo: req.body?.motivo });

exports.crear = catchAsync(async (req, res) => {
  const { empleado_id, entrada, salida, observacion, evento_id } = req.body;
  const asistencia = await asistenciaService.crear(
    { empleado_id: Number(empleado_id), entrada, salida, observacion, evento_id }, autoria(req)
  );
  res.status(201).json(asistencia);
});

exports.actualizar = catchAsync(async (req, res) => {
  const { entrada, salida, observacion, evento_id } = req.body;
  const asistencia = await asistenciaService.actualizar(
    Number(req.params.id), { entrada, salida, observacion, evento_id }, autoria(req)
  );
  if (!asistencia) throw new AppError(404, 'Asistencia no encontrada');
  res.json(asistencia);
});

exports.cerrar = catchAsync(async (req, res) => {
  const { salida, observacion } = req.body || {};
  const asistencia = await asistenciaService.cerrar(Number(req.params.id), { salida, observacion }, autoria(req));
  if (!asistencia) throw new AppError(404, 'Asistencia no encontrada');
  res.json(asistencia);
});

// Reemplaza al borrado: la asistencia queda anulada, con motivo, y se conserva
exports.anular = catchAsync(async (req, res) => {
  const asistencia = await asistenciaService.anular(Number(req.params.id), autoria(req));
  if (!asistencia) throw new AppError(404, 'Asistencia no encontrada');
  res.json(asistencia);
});

exports.historial = catchAsync(async (req, res) => {
  res.json(await asistenciaService.historial(Number(req.params.id)));
});

exports.convertir = catchAsync(async (req, res) => {
  const { nombre_evento, area, empresa_id } = req.body;
  const resultado = await asistenciaService.convertirEnTurno(
    Number(req.params.id), { nombre_evento, area, empresa_id }, autoria(req)
  );
  res.status(201).json(resultado);
});

exports.excel = catchAsync(async (req, res) => {
  const rows = await asistenciaService.listarTodas(req.query);
  const workbook = exportService.generarExcelAsistencias(rows);
  const { desde, hasta } = req.query;
  const label = desde && hasta ? `${desde}_a_${hasta}` : 'completo';

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename=asistencias_${label}.xlsx`);
  await workbook.xlsx.write(res);
  res.end();
});
