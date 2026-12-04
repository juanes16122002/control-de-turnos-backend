const { pool } = require('../db');
const AppError = require('../utils/AppError');
const { TARIFA_HORA, TARIFA_HORA_EXTRA } = require('../config/tarifas');
const { ZONA_HORARIA } = require('../config/asistencia');

// Columnas públicas: nunca exponer pin_hash ni datos de bloqueo
const COLUMNAS = `id, nombre, tarifa_hora, tarifa_hora_extra, (pin_hash IS NOT NULL) AS tiene_pin, activo, desactivado_en`;

// Incluye a los inactivos (campo activo) y cuántos turnos, eventos y asistencias tiene cada técnico
exports.listar = async () => {
  const { rows } = await pool.query(`
    SELECT ${COLUMNAS},
      (SELECT COUNT(*)::int FROM turnos t WHERE t.empleado_id = empleados.id) AS total_turnos,
      (SELECT COUNT(*)::int FROM evento_empleados ee WHERE ee.empleado_id = empleados.id) AS total_eventos,
      (SELECT COUNT(*)::int FROM asistencias a WHERE a.empleado_id = empleados.id) AS total_asistencias
    FROM empleados ORDER BY nombre
  `);
  return rows;
};

// Evita dos técnicos con el mismo nombre (sin distinguir mayúsculas ni espacios extra):
// en el kiosco y en los listados serían indistinguibles
async function verificarNombreLibre(nombre, excluirId = null) {
  const { rows } = await pool.query(
    `SELECT nombre FROM empleados
     WHERE lower(btrim(nombre)) = lower(btrim($1)) AND ($2::int IS NULL OR id <> $2)
     LIMIT 1`,
    [nombre, excluirId]
  );
  if (rows[0]) {
    throw new AppError(409, `Ya existe un técnico llamado "${rows[0].nombre}". Agrega el apellido para distinguirlos.`);
  }
}

exports.obtener = async (id) => {
  const { rows } = await pool.query(`SELECT ${COLUMNAS} FROM empleados WHERE id = $1`, [id]);
  return rows[0] || null;
};

exports.crear = async (nombre, tarifaHora, tarifaHoraExtra) => {
  await verificarNombreLibre(nombre);
  const { rows } = await pool.query(
    'INSERT INTO empleados (nombre, tarifa_hora, tarifa_hora_extra) VALUES ($1, $2, $3) RETURNING ' + COLUMNAS,
    [nombre, tarifaHora ?? TARIFA_HORA, tarifaHoraExtra ?? TARIFA_HORA_EXTRA]
  );
  return rows[0];
};

exports.actualizar = async (id, data) => {
  const fields = [];
  const params = [];
  let idx = 1;

  if (data.nombre !== undefined) {
    await verificarNombreLibre(data.nombre, id);
    fields.push(`nombre = $${idx++}`);
    params.push(data.nombre);
  }
  if (data.tarifa_hora !== undefined) {
    fields.push(`tarifa_hora = $${idx++}`);
    params.push(data.tarifa_hora);
  }
  if (data.tarifa_hora_extra !== undefined) {
    fields.push(`tarifa_hora_extra = $${idx++}`);
    params.push(data.tarifa_hora_extra);
  }

  if (fields.length === 0) return null;

  params.push(id);
  const { rows } = await pool.query(
    `UPDATE empleados SET ${fields.join(', ')} WHERE id = $${idx} RETURNING ${COLUMNAS}`,
    params
  );
  return rows[0] || null;
};

// Desactivar en vez de borrar: conserva turnos, asistencias e historial. Quita el PIN (ya no
// puede marcar) y lo saca de los eventos que aún no terminan; los eventos pasados lo conservan.
exports.desactivar = async (id) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [emp] } = await client.query('SELECT id, activo FROM empleados WHERE id = $1 FOR UPDATE', [id]);
    if (!emp) throw new AppError(404, 'Técnico no encontrado');
    if (!emp.activo) throw new AppError(409, 'El técnico ya estaba desactivado');
    const { rows: [abierta] } = await client.query(
      'SELECT 1 FROM asistencias WHERE empleado_id = $1 AND salida IS NULL AND anulada_en IS NULL LIMIT 1', [id]
    );
    if (abierta) {
      throw new AppError(409, 'El técnico tiene una entrada sin salida. Registra su salida o anúlala antes de desactivarlo.');
    }
    const { rowCount: eventosQuitados } = await client.query(`
      DELETE FROM evento_empleados ee USING eventos ev
      WHERE ee.evento_id = ev.id AND ee.empleado_id = $1
        AND ev.fecha_fin >= (NOW() AT TIME ZONE $2)::date
    `, [id, ZONA_HORARIA]);
    const { rows: [actualizado] } = await client.query(`
      UPDATE empleados
      SET activo = FALSE, desactivado_en = NOW(), pin_hash = NULL, pin_intentos = 0, pin_bloqueado_hasta = NULL
      WHERE id = $1 RETURNING ${COLUMNAS}
    `, [id]);
    await client.query('COMMIT');
    return { empleado: actualizado, eventosQuitados };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
};

// Vuelve a habilitarlo. Para marcar necesita un PIN nuevo (el anterior se borró al desactivarlo).
exports.reactivar = async (id) => {
  const { rows: [emp] } = await pool.query(
    `UPDATE empleados SET activo = TRUE, desactivado_en = NULL WHERE id = $1 RETURNING ${COLUMNAS}`, [id]
  );
  if (!emp) throw new AppError(404, 'Técnico no encontrado');
  return emp;
};

// Solo se borra un técnico sin turnos ni asistencias (p. ej. creado por error). Si tiene
// registros, hay que desactivarlo: borrarlo se llevaría en cascada su historial de trabajo.
exports.eliminar = async (id) => {
  const { rows: [emp] } = await pool.query(`
    SELECT
      (SELECT COUNT(*)::int FROM turnos WHERE empleado_id = $1) AS turnos,
      (SELECT COUNT(*)::int FROM asistencias WHERE empleado_id = $1) AS asistencias
    FROM empleados WHERE id = $1
  `, [id]);
  if (!emp) return false;
  if (emp.turnos > 0 || emp.asistencias > 0) {
    throw new AppError(409, 'Este técnico tiene turnos o asistencias registrados y no se puede eliminar. Desactívalo: se conserva su historial y deja de poder marcar.');
  }
  const result = await pool.query('DELETE FROM empleados WHERE id = $1', [id]);
  return result.rowCount > 0;
};
