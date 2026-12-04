// Cuentas de administrador del panel. Cada persona tiene la suya, así el historial de
// cambios dice quién hizo cada corrección. Las cuentas no se borran (el historial las
// nombra): se desactivan, lo que corta su acceso al instante.
const bcrypt = require('bcryptjs');
const { pool } = require('../db');
const AppError = require('../utils/AppError');
const authService = require('./auth.service');

const COLUMNAS = `
  a.id, a.usuario, a.nombre, a.activo, a.creado_en, a.desactivado_en, a.ultimo_acceso,
  a.contrasena_cambiada_en, c.nombre AS creado_por_nombre, d.nombre AS desactivado_por_nombre
`;
const DESDE = `
  FROM administradores a
  LEFT JOIN administradores c ON c.id = a.creado_por
  LEFT JOIN administradores d ON d.id = a.desactivado_por
`;

const hashContrasena = (contrasena) => bcrypt.hash(contrasena, 10);

async function obtener(id, db = pool) {
  const { rows } = await db.query(`SELECT ${COLUMNAS} ${DESDE} WHERE a.id = $1`, [id]);
  return rows[0] || null;
}

async function obtenerOFallar(id, db = pool) {
  const admin = await obtener(id, db);
  if (!admin) throw new AppError(404, 'Cuenta no encontrada');
  return admin;
}

async function enTransaccion(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await fn(client);
    await client.query('COMMIT');
    return r;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

exports.listar = async () => {
  const { rows } = await pool.query(`SELECT ${COLUMNAS} ${DESDE} ORDER BY a.activo DESC, lower(a.nombre)`);
  return rows;
};

exports.crear = async ({ usuario, nombre, contrasena }, actorId) => {
  const hash = await hashContrasena(contrasena);
  try {
    const { rows: [{ id }] } = await pool.query(`
      INSERT INTO administradores (usuario, nombre, contrasena_hash, creado_por, contrasena_cambiada_en)
      VALUES ($1, $2, $3, $4, NOW()) RETURNING id
    `, [usuario.trim(), nombre.trim(), hash, actorId]);
    return obtener(id);
  } catch (err) {
    if (err.code === '23505') throw new AppError(409, `Ya existe una cuenta con el usuario «${usuario.trim()}»`);
    throw err;
  }
};

exports.actualizar = async (id, { nombre }) => {
  await obtenerOFallar(id);
  await pool.query('UPDATE administradores SET nombre = $2 WHERE id = $1', [id, nombre.trim()]);
  return obtener(id);
};

// Otro administrador asigna una contraseña nueva (p. ej. si alguien la olvidó).
// Las sesiones abiertas de esa cuenta se cierran.
exports.restablecerContrasena = async (id, contrasena, actorId) => {
  if (id === actorId) throw new AppError(400, 'Para cambiar tu propia contraseña usa «Mi cuenta»');
  const hash = await hashContrasena(contrasena);
  return enTransaccion(async (client) => {
    await obtenerOFallar(id, client);
    await client.query(
      'UPDATE administradores SET contrasena_hash = $2, contrasena_cambiada_en = NOW() WHERE id = $1', [id, hash]
    );
    await authService.revocarSesionesDeAdmin(id, client);
    return obtener(id, client);
  });
};

// Cambio de la propia contraseña: exige la actual. Cierra todas las sesiones de la cuenta
// (también la de este navegador, que vuelve al login).
exports.cambiarMiContrasena = async (id, actual, nueva) => {
  const { rows } = await pool.query('SELECT contrasena_hash FROM administradores WHERE id = $1 AND activo', [id]);
  if (!rows[0] || !(await bcrypt.compare(actual, rows[0].contrasena_hash))) {
    throw new AppError(400, 'La contraseña actual no es correcta');
  }
  if (actual === nueva) throw new AppError(400, 'La contraseña nueva debe ser distinta de la actual');
  const hash = await hashContrasena(nueva);
  await enTransaccion(async (client) => {
    await client.query(
      'UPDATE administradores SET contrasena_hash = $2, contrasena_cambiada_en = NOW() WHERE id = $1', [id, hash]
    );
    await authService.revocarSesionesDeAdmin(id, client);
  });
};

exports.desactivar = async (id, actorId) => {
  if (id === actorId) throw new AppError(409, 'No puedes desactivar tu propia cuenta');
  return enTransaccion(async (client) => {
    // Bloqueo de la tabla: dos desactivaciones a la vez no pueden dejarla sin cuentas activas
    await client.query('LOCK TABLE administradores IN SHARE ROW EXCLUSIVE MODE');
    const admin = await obtenerOFallar(id, client);
    if (!admin.activo) throw new AppError(409, 'La cuenta ya estaba desactivada');
    const { rows: [{ otras }] } = await client.query(
      'SELECT COUNT(*)::int AS otras FROM administradores WHERE activo AND id <> $1', [id]
    );
    if (otras === 0) throw new AppError(409, 'Debe quedar al menos una cuenta activa');
    await client.query(`
      UPDATE administradores SET activo = FALSE, desactivado_en = NOW(), desactivado_por = $2 WHERE id = $1
    `, [id, actorId]);
    await authService.revocarSesionesDeAdmin(id, client);
    return obtener(id, client);
  });
};

exports.reactivar = async (id) => {
  const admin = await obtenerOFallar(id);
  if (admin.activo) throw new AppError(409, 'La cuenta ya estaba activa');
  await pool.query(`
    UPDATE administradores SET activo = TRUE, desactivado_en = NULL, desactivado_por = NULL WHERE id = $1
  `, [id]);
  return obtener(id);
};
