const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');
const { formatearHora, calcularHorasBaseYExtra } = require('../helpers/tiempo');
const { fechaLocal } = require('../helpers/asistencia');
const { calcular } = require('./sueldo.service');
const { TARIFA_HORA, TARIFA_HORA_EXTRA } = require('../config/tarifas');

// Estilos de tabla de Excel con encabezado y franjas bien visibles. Cada exportación
// usa uno al azar.
const ESTILOS_TABLA = Array.from({ length: 28 }, (_, i) => `TableStyleMedium${i + 1}`);
const estiloAleatorio = () => ESTILOS_TABLA[Math.floor(Math.random() * ESTILOS_TABLA.length)];

// Escribe los datos como una tabla de Excel (Insertar > Tabla) desde A1, con filtros,
// filas en franjas y un estilo al azar. `columnas`: [{ nombre, ancho, formato?, total? }]
// donde total es 'sum' o un texto de etiqueta para la fila de totales.
function agregarTabla(sheet, { nombre, columnas, filas }) {
  const conTotales = columnas.some((c) => c.total);
  sheet.addTable({
    name: nombre,
    ref: 'A1',
    headerRow: true,
    totalsRow: conTotales,
    style: { theme: estiloAleatorio(), showRowStripes: true },
    columns: columnas.map((c) => ({
      name: c.nombre,
      filterButton: true,
      ...(c.total === 'sum' ? { totalsRowFunction: 'sum' } : c.total ? { totalsRowLabel: c.total } : {}),
    })),
    // Excel no admite una tabla sin filas de datos
    rows: filas.length ? filas : [columnas.map(() => null)],
  });
  columnas.forEach((c, i) => {
    const col = sheet.getColumn(i + 1);
    col.width = c.ancho;
    if (c.formato) col.numFmt = c.formato;
  });

  // Bordes en todas las celdas de la tabla (encabezado, datos y totales) y ajuste de texto:
  // un texto largo baja de línea dentro de su celda y Excel agranda la fila al abrir.
  const ultimaFila = 1 + Math.max(filas.length, 1) + (conTotales ? 1 : 0);
  for (let f = 1; f <= ultimaFila; f++) {
    for (let c = 1; c <= columnas.length; c++) {
      const celda = sheet.getCell(f, c);
      celda.border = BORDES;
      celda.alignment = { wrapText: true, vertical: 'top' };
    }
  }
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
}

const LINEA = { style: 'thin', color: { argb: 'FF7F7F7F' } };
const BORDES = { top: LINEA, left: LINEA, bottom: LINEA, right: LINEA };

// Número o celda vacía (antes se exportaba '' para los ceros/vacíos)
const numOVacio = (v) => (v ? v : null);

function calcularFila(row) {
  const tarifaHora = row.tarifa_hora != null ? row.tarifa_hora : TARIFA_HORA;
  const tarifaHoraExtra = row.tarifa_hora_extra != null ? row.tarifa_hora_extra : TARIFA_HORA_EXTRA;

  const v = calcular({
    horaEntrada: row.hora_entrada,
    horaSalida: row.hora_salida,
    tarifaHora,
    tarifaHoraExtra,
  });

  return {
    horasTrab: row.horas_trabajadas != null ? row.horas_trabajadas : v.horasTrab,
    horasExtra: row.horas_extra != null ? row.horas_extra : v.horasExtra,
    valor_horas_extra: row.valor_horas_extra != null ? row.valor_horas_extra : v.valor_horas_extra,
    valor_fijo: row.valor_fijo != null ? row.valor_fijo : v.valor_fijo,
    sueldo_total: row.sueldo_total != null ? row.sueldo_total : v.sueldo_total,
  };
}

exports.generarExcelEmpleado = (empleado, rows) => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Turnos');

  const filas = rows.map((row) => {
    const v = calcularFila(row);
    return [empleado.nombre, row.fecha || '', row.empresa_nombre || '',
      row.nombre_evento || '', row.area || '',
      formatearHora(row.hora_entrada), formatearHora(row.hora_salida),
      numOVacio(v.horasTrab), numOVacio(v.horasExtra),
      numOVacio(v.valor_horas_extra), numOVacio(v.valor_fijo), numOVacio(v.sueldo_total)];
  });

  // Mismo orden de columnas que antes; la fila TOTALES ahora es la fila de totales de la tabla
  agregarTabla(sheet, {
    nombre: 'TurnosTecnico',
    filas,
    columnas: [
      { nombre: 'Técnico', ancho: 26, total: 'TOTALES' },
      { nombre: 'Fecha', ancho: 12 },
      { nombre: 'Empresa', ancho: 22 },
      { nombre: 'Evento', ancho: 26 },
      { nombre: 'Área', ancho: 16 },
      { nombre: 'Hora entrada', ancho: 13 },
      { nombre: 'Hora salida', ancho: 13 },
      { nombre: 'Horas trabajadas', ancho: 17, formato: '0.00', total: 'sum' },
      { nombre: 'Horas extra', ancho: 13, formato: '0.00', total: 'sum' },
      { nombre: 'Valor horas extra', ancho: 18, formato: '#,##0', total: 'sum' },
      { nombre: 'Valor fijo', ancho: 13, formato: '#,##0', total: 'sum' },
      { nombre: 'Sueldo total', ancho: 14, formato: '#,##0', total: 'sum' },
    ],
  });

  return workbook;
};

exports.generarPDFEmpleado = (empleado, periodo, rows, res) => {
  const doc = new PDFDocument({ margin: 30, size: 'A4' });
  doc.pipe(res);

  doc.fontSize(14).text(`Turnos de ${empleado.nombre} - ${periodo}`, { align: 'center' });
  doc.moveDown();

  const startX = 30;
  let y = doc.y;
  doc.fontSize(10);
  doc.text('Fecha', startX, y); doc.text('Empresa', startX + 60, y, { width: 80 });
  doc.text('Evento', startX + 140, y, { width: 80 }); doc.text('Área', startX + 220, y, { width: 50 });
  doc.text('Ent', startX + 270, y); doc.text('Sal', startX + 295, y);
  doc.text('Trab', startX + 320, y); doc.text('Extra', startX + 360, y);
  doc.text('$Ext', startX + 395, y); doc.text('$Fijo', startX + 440, y); doc.text('Total', startX + 485, y);
  doc.moveTo(startX, y + 12).lineTo(580, y + 12).stroke();
  y += 16;

  let totalHorasTrab = 0, totalHorasExtra = 0;
  let totalValorHorasExtra = 0, totalValorFijo = 0, totalSueldo = 0;

  for (const row of rows) {
    if (y > 760) { doc.addPage(); y = 40; }
    const v = calcularFila(row);
    totalHorasTrab += v.horasTrab; totalHorasExtra += v.horasExtra;
    totalValorHorasExtra += v.valor_horas_extra || 0;
    totalValorFijo += v.valor_fijo || 0; totalSueldo += v.sueldo_total || 0;

    doc.fontSize(9);
    doc.text(row.fecha || '', startX, y);
    doc.text(row.empresa_nombre || '', startX + 60, y, { width: 80 });
    doc.text(row.nombre_evento || '', startX + 140, y, { width: 80 });
    doc.text(row.area || '', startX + 220, y, { width: 50 });
    doc.text(formatearHora(row.hora_entrada), startX + 270, y);
    doc.text(formatearHora(row.hora_salida), startX + 295, y);
    doc.text(v.horasTrab ? v.horasTrab.toFixed(2) : '', startX + 320, y);
    doc.text(v.horasExtra ? v.horasExtra.toFixed(2) : '', startX + 360, y);
    doc.text(v.valor_horas_extra ? v.valor_horas_extra.toFixed(0) : '', startX + 395, y);
    doc.text(v.valor_fijo ? v.valor_fijo.toFixed(0) : '', startX + 440, y);
    doc.text(v.sueldo_total ? v.sueldo_total.toFixed(0) : '', startX + 485, y);
    y += 14;
  }

  if (y > 720) { doc.addPage(); y = 40; }
  doc.moveDown(); y = doc.y + 10;
  doc.fontSize(11).text('RESUMEN DE TOTALES', startX, y); y += 18;
  doc.fontSize(10);
  doc.text(`Total horas trabajadas: ${totalHorasTrab.toFixed(2)}`, startX, y); y += 14;
  doc.text(`Total horas extra: ${totalHorasExtra.toFixed(2)}`, startX, y); y += 14;
  doc.text(`Total valor horas extra: ${totalValorHorasExtra.toFixed(0)}`, startX, y); y += 14;
  doc.text(`Total valor fijo: ${totalValorFijo.toFixed(0)}`, startX, y); y += 14;
  doc.text(`Sueldo total: ${totalSueldo.toFixed(0)}`, startX, y);
  doc.end();
};

exports.generarExcelGlobal = (rows) => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Turnos');

  const filas = rows.map((row) => {
    let base = row.horas_trabajadas;
    let extra = row.horas_extra;
    if (base == null || extra == null) {
      const calc = calcularHorasBaseYExtra(row.hora_entrada, row.hora_salida);
      base = calc.base; extra = calc.extra;
    }
    return [row.fecha || '', row.nombre_evento || '', row.area || '',
      row.empleado_nombre || '',
      formatearHora(row.hora_entrada), formatearHora(row.hora_salida),
      base != null ? base : null, extra != null ? extra : null, ''];
  });

  // Formato cliente: mismas columnas y orden que antes
  agregarTabla(sheet, {
    nombre: 'TurnosCliente',
    filas,
    columnas: [
      { nombre: 'FECHA', ancho: 12 },
      { nombre: 'FIESTA O EVENTO', ancho: 28 },
      { nombre: 'OPERACION', ancho: 16 },
      { nombre: 'NOMBRE TECNICO', ancho: 26 },
      { nombre: 'DESDE', ancho: 9 },
      { nombre: 'HASTA', ancho: 9 },
      { nombre: 'HORAS TRABAJADAS', ancho: 18, formato: '0.00' },
      { nombre: 'HORA EXTRA', ancho: 12, formato: '0.00' },
      { nombre: 'COMENTARIO', ancho: 30 },
    ],
  });

  return workbook;
};

exports.generarPDFGlobal = (titulo, rows, res) => {
  const doc = new PDFDocument({ margin: 30, size: 'A4' });
  doc.pipe(res);

  doc.fontSize(14).text(titulo, { align: 'center' });
  doc.moveDown();

  const startX = 30;
  let y = doc.y;

  doc.fontSize(10);
  doc.text('Fecha', startX, y); doc.text('Técnico', startX + 60, y, { width: 80 });
  doc.text('Empresa', startX + 140, y, { width: 70 }); doc.text('Evento', startX + 210, y, { width: 80 });
  doc.text('Área', startX + 290, y, { width: 50 }); doc.text('Ent', startX + 340, y);
  doc.text('Sal', startX + 365, y); doc.text('Trab', startX + 390, y);
  doc.text('Extra', startX + 420, y); doc.text('$Ext', startX + 455, y);
  doc.text('$Fijo', startX + 495, y); doc.text('Total', startX + 535, y);
  doc.moveTo(startX, y + 12).lineTo(580, y + 12).stroke();
  y += 16;

  for (const row of rows) {
    if (y > 760) { doc.addPage(); y = 40; }
    const v = calcularFila(row);

    doc.fontSize(9);
    doc.text(row.fecha || '', startX, y);
    doc.text(row.empleado_nombre || '', startX + 60, y, { width: 80 });
    doc.text(row.empresa_nombre || '', startX + 140, y, { width: 70 });
    doc.text(row.nombre_evento || '', startX + 210, y, { width: 80 });
    doc.text(row.area || '', startX + 290, y, { width: 50 });
    doc.text(formatearHora(row.hora_entrada), startX + 340, y);
    doc.text(formatearHora(row.hora_salida), startX + 365, y);
    doc.text(v.horasTrab ? v.horasTrab.toFixed(2) : '', startX + 390, y);
    doc.text(v.horasExtra ? v.horasExtra.toFixed(2) : '', startX + 420, y);
    doc.text(v.valor_horas_extra ? v.valor_horas_extra.toFixed(0) : '', startX + 455, y);
    doc.text(v.valor_fijo ? v.valor_fijo.toFixed(0) : '', startX + 495, y);
    doc.text(v.sueldo_total ? v.sueldo_total.toFixed(0) : '', startX + 535, y);
    y += 14;
  }

  doc.end();
};

exports.generarExcelAsistencias = (rows) => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Asistencias');

  sheet.columns = [
    { header: 'Técnico', key: 'empleado', width: 28 },
    { header: 'Fecha', key: 'fecha', width: 12 },
    { header: 'Evento', key: 'evento', width: 28 },
    { header: 'Empresa', key: 'empresa', width: 22 },
    { header: 'Entrada', key: 'entrada', width: 10 },
    { header: 'Salida', key: 'salida', width: 18 },
    { header: 'Horas', key: 'horas', width: 9 },
    { header: 'Estado', key: 'estado', width: 12 },
    { header: 'Origen entrada', key: 'origenEntrada', width: 15 },
    { header: 'Origen salida', key: 'origenSalida', width: 15 },
    { header: 'Dist. entrada (m)', key: 'distEntrada', width: 16 },
    { header: 'Dist. salida (m)', key: 'distSalida', width: 15 },
    { header: 'Turno', key: 'turno', width: 10 },
    { header: 'Observación', key: 'observacion', width: 40 },
  ];
  sheet.getRow(1).font = { bold: true };

  let totalHoras = 0;
  for (const r of rows) {
    // Si la salida cae en otro día (turno nocturno), se antepone la fecha
    let salida = '';
    if (r.salida) {
      const fechaSalida = fechaLocal(r.salida);
      salida = fechaSalida !== r.fecha
        ? `${fechaSalida} ${formatearHora(r.salida)}`
        : formatearHora(r.salida);
      // Las anuladas solo se exportan al filtrar por ellas, y no suman horas
      if (!r.anulada) totalHoras += r.horas;
    }
    sheet.addRow({
      empleado: r.empleado_nombre,
      fecha: r.fecha,
      evento: r.evento_nombre || '',
      empresa: r.empresa_nombre || '',
      entrada: formatearHora(r.entrada),
      salida,
      horas: r.salida ? r.horas : '',
      estado: r.anulada ? 'Anulada' : (r.salida ? 'Cerrada' : 'En curso'),
      origenEntrada: r.origen_entrada,
      origenSalida: r.origen_salida || '',
      distEntrada: r.ubicacion_entrada?.distancia_m ?? '',
      distSalida: r.ubicacion_salida?.distancia_m ?? '',
      turno: r.turno_id ? `#${r.turno_id}` : '',
      observacion: r.anulada
        ? `ANULADA: ${r.motivo_anulacion || ''}${r.observacion ? ` · ${r.observacion}` : ''}`
        : (r.observacion || ''),
    });
  }

  sheet.addRow({});
  const total = sheet.addRow({ empleado: 'TOTAL HORAS (cerradas)', horas: Number(totalHoras.toFixed(2)) });
  total.font = { bold: true };
  return workbook;
};

// Hora local HH:mm; con la fecha si cae en otro día que `fecha` (turno nocturno)
function horaConFecha(valor, fecha) {
  if (!valor) return '';
  const dia = fechaLocal(valor);
  return dia !== fecha ? `${dia.slice(8, 10)}/${dia.slice(5, 7)} ${formatearHora(valor)}` : formatearHora(valor);
}

// PDF de "Mis marcas": lo descarga el propio técnico desde el kiosco (derecho de acceso)
exports.generarPDFMisMarcas = ({ empleado, mes, marcas, total_horas: totalHoras }, res) => {
  const doc = new PDFDocument({ margin: 36, size: 'A4' });
  doc.pipe(res);

  const [anio, m] = mes.split('-');
  const nombreMes = new Date(Number(anio), Number(m) - 1, 1).toLocaleDateString('es-CL', { month: 'long', year: 'numeric' });
  doc.fontSize(15).text('Registro de asistencia', { align: 'center' });
  doc.fontSize(11).text(`${empleado.nombre} · ${nombreMes}`, { align: 'center' });
  doc.fontSize(8).fillColor('#555')
    .text(`Generado el ${new Date().toLocaleString('es-CL', { timeZone: 'America/Santiago' })} · Horas en horario de Chile`, { align: 'center' });
  doc.fillColor('#000').moveDown();

  const x = 36;
  const col = { fecha: x, evento: x + 52, entrada: x + 172, salida: x + 232, horas: x + 292, notas: x + 330 };
  const anchoNotas = 559 - col.notas;
  let y = doc.y;
  const encabezado = () => {
    doc.fontSize(8).font('Helvetica-Bold');
    doc.text('Fecha', col.fecha, y); doc.text('Evento', col.evento, y);
    doc.text('Entrada', col.entrada, y); doc.text('Salida', col.salida, y);
    doc.text('Horas', col.horas, y); doc.text('Comprobantes y notas', col.notas, y);
    doc.font('Helvetica').moveTo(x, y + 11).lineTo(559, y + 11).strokeColor('#999').stroke();
    y += 15;
  };
  encabezado();

  if (marcas.length === 0) {
    doc.fontSize(9).text('Sin marcas en este mes.', x, y);
    y += 14;
  }

  for (const r of marcas) {
    const notas = [`Entrada ${r.codigo_entrada}${r.codigo_salida ? ` · Salida ${r.codigo_salida}` : ''} (N.º ${r.id})`];
    if (r.corregida_entrada) {
      notas.push(r.entrada_original
        ? `Entrada corregida por la administración (marcaste ${horaConFecha(r.entrada_original, r.fecha)})`
        : 'Entrada registrada por la administración');
    }
    if (r.corregida_salida) {
      notas.push(r.salida_original
        ? `Salida corregida por la administración (marcaste ${horaConFecha(r.salida_original, r.fecha)})`
        : 'Salida registrada por la administración');
    }
    if (r.anulada) notas.push(`ANULADA: ${r.motivo_anulacion || 'sin motivo'}`);
    if (r.abierta) notas.push('Sin salida registrada');
    const textoNotas = notas.join('\n');
    const evento = r.evento_nombre || '—';

    doc.fontSize(8);
    const alto = Math.max(
      doc.heightOfString(textoNotas, { width: anchoNotas }),
      doc.heightOfString(evento, { width: 116 }),
      10
    );
    if (y + alto > 790) { doc.addPage(); y = 40; encabezado(); doc.fontSize(8); }

    doc.fillColor(r.anulada ? '#888' : '#000');
    doc.text(`${r.fecha.slice(8, 10)}/${r.fecha.slice(5, 7)}`, col.fecha, y);
    doc.text(evento, col.evento, y, { width: 116 });
    doc.text(horaConFecha(r.entrada, r.fecha), col.entrada, y);
    doc.text(horaConFecha(r.salida, r.fecha), col.salida, y);
    doc.text(r.horas != null ? r.horas.toFixed(2) : '', col.horas, y);
    doc.text(textoNotas, col.notas, y, { width: anchoNotas });
    doc.fillColor('#000');
    y += alto + 6;
    doc.moveTo(x, y - 3).lineTo(559, y - 3).strokeColor('#e0e0e0').stroke();
  }

  if (y > 740) { doc.addPage(); y = 40; }
  doc.fontSize(10).font('Helvetica-Bold').text(`Total de horas (marcas cerradas, sin anuladas): ${totalHoras.toFixed(2)}`, x, y + 6);
  doc.font('Helvetica').fontSize(7.5).fillColor('#555').text(
    'Cada marca tiene un código de comprobante que depende de su hora exacta. Si una hora se cambia, su código '
    + 'también cambia: compara estos códigos con los que viste al marcar. Para pedir una corrección o hacer una '
    + 'consulta sobre tus datos, escribe al contacto indicado en el aviso de privacidad.',
    x, doc.y + 8, { width: 523 }
  );
  doc.end();
};
