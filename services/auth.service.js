const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { pool } = require('../db');
const AppError = require('../utils/AppError');
const logger = require('../utils/logger');
const {
  ACCESS_TTL, JWT_ALGORITMO, REFRESH_INACTIVIDAD_HORAS, SESION_MAX_DIAS, GRACIA_REUSO_SEGUNDOS,
} = require('../config/auth');

// Hash de relleno: si el usuario no existe se compara igual, para no revelar por tiempo
// de respuesta qué usuarios existen
const HASH_RELLENO = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10);

/** Cuenta activa con ese usuario y contraseña, o null. Registra el último acceso. */
exports.verificarCredenciales = async (usuario, contrasena) => {
  const { rows } = await pool.query(`
    SELECT id, usuario, nombre, contrasena_hash FROM administradores
    WHERE lower(usuario) = lower($1) AND activo
  `, [String(usuario).trim()]);
  const admin = rows[0];
  const passOk = await bcrypt.compare(contrasena, admin ? admin.contrasena_hash : HASH_RELLENO);
  if (!admin || !passOk) {
    logger.warn(`Inicio de sesión fallido (usuario "${String(usuario).slice(0, 60)}")`);
    return null;
  }
  await pool.query('UPDATE administradores SET ultimo_acceso = NOW() WHERE id = $1', [admin.id]);
  return { id: admin.id, usuario: admin.usuario, nombre: admin.nombre };
};

// El token lleva el id de la cuenta; el middleware comprueba en cada petición que siga activa
exports.generarToken = (admin) => jwt.sign(
  { sub: String(admin.id), usuario: admin.usuario, nombre: admin.nombre },
  process.env.JWT_SECRET,
  { expiresIn: ACCESS_TTL, algorithm: JWT_ALGORITMO },
);

// Solo se guarda el hash: si la tabla se filtra, los tokens no sirven
const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');
const nuevoToken = () => crypto.randomBytes(40).toString('hex');

const sesionInvalida = (mensaje) => new AppError(401, mensaje);

async function insertarToken(db, { adminId, usuario, familia, expiraAbsoluta }) {
  const token = nuevoToken();
  const hash = hashToken(token);
  // Vence por inactividad, pero nunca después del máximo absoluto de la sesión
  await db.query(`
    INSERT INTO refresh_tokens (token_hash, usuario, familia, expires_at, expira_absoluta, admin_id)
    VALUES ($1, $2, $3, LEAST(NOW() + make_interval(hours => $4), $5), $5, $6)
  `, [hash, usuario, familia, REFRESH_INACTIVIDAD_HORAS, expiraAbsoluta, adminId]);
  return { token, hash };
}

// Login: crea una sesión (familia) nueva
exports.crearSesion = async (admin) => {
  // Limpieza oportunista de sesiones vencidas hace más de un día
  await pool.query(`DELETE FROM refresh_tokens WHERE expira_absoluta < NOW() - interval '1 day'`);
  const familia = crypto.randomUUID();
  const { rows: [{ limite }] } = await pool.query(
    'SELECT NOW() + make_interval(days => $1) AS limite', [SESION_MAX_DIAS]
  );
  const { token } = await insertarToken(pool, {
    adminId: admin.id, usuario: admin.usuario, familia, expiraAbsoluta: limite,
  });
  return token;
};

/**
 * Rota un refresh token: lo marca como usado y emite uno nuevo de la misma sesión.
 * - Token ya usado dentro del margen de gracia → renovación concurrente (otra pestaña): se permite.
 * - Token ya usado fuera del margen → posible robo: se revoca TODA la sesión.
 * - Vencido por inactividad o por duración máxima → se rechaza.
 */
exports.rotarRefreshToken = async (token) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`
      SELECT t.id, t.usuario, t.familia, t.expires_at, t.expira_absoluta, t.usado_en, t.revocado_en,
             (t.usado_en IS NOT NULL AND t.usado_en > NOW() - make_interval(secs => $2)) AS en_gracia,
             t.expires_at <= NOW() AS vencido_inactividad,
             t.expira_absoluta <= NOW() AS vencido_absoluto,
             a.id AS admin_id, a.usuario AS admin_usuario, a.nombre AS admin_nombre, a.activo AS admin_activo
      FROM refresh_tokens t
      LEFT JOIN administradores a ON a.id = t.admin_id
      WHERE t.token_hash = $1
      FOR UPDATE OF t
    `, [hashToken(token), GRACIA_REUSO_SEGUNDOS]);
    const t = rows[0];

    if (!t) throw sesionInvalida('Sesión inválida. Inicia sesión nuevamente.');
    if (t.revocado_en) throw sesionInvalida('La sesión fue cerrada. Inicia sesión nuevamente.');

    if (t.usado_en && !t.en_gracia) {
      // Reuso de un token ya rotado: alguien tiene una copia. Se corta la sesión completa
      // (también para quien tenga el token más reciente).
      await client.query('UPDATE refresh_tokens SET revocado_en = NOW() WHERE familia = $1 AND revocado_en IS NULL', [t.familia]);
      await client.query('COMMIT');
      logger.warn(`Reuso de refresh token detectado (usuario ${t.usuario}, sesión ${t.familia}). Sesión revocada.`);
      throw sesionInvalida('Por seguridad se cerró la sesión. Inicia sesión nuevamente.');
    }
    if (t.vencido_absoluto) throw sesionInvalida('La sesión alcanzó su duración máxima. Inicia sesión nuevamente.');
    if (t.vencido_inactividad) throw sesionInvalida('La sesión expiró por inactividad. Inicia sesión nuevamente.');
    // Sesiones de antes de las cuentas individuales, o de una cuenta desactivada
    if (!t.admin_id || !t.admin_activo) throw sesionInvalida('Tu cuenta no está activa. Inicia sesión nuevamente.');

    const admin = { id: t.admin_id, usuario: t.admin_usuario, nombre: t.admin_nombre };
    const { token: siguiente, hash } = await insertarToken(client, {
      adminId: admin.id, usuario: admin.usuario, familia: t.familia, expiraAbsoluta: t.expira_absoluta,
    });
    // En gracia (renovación concurrente) se conserva la primera marca de uso
    await client.query(`
      UPDATE refresh_tokens SET usado_en = COALESCE(usado_en, NOW()), reemplazado_por = $2 WHERE id = $1
    `, [t.id, hash]);
    await client.query('COMMIT');
    return { admin, refreshToken: siguiente };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
};

// Logout: revoca la sesión completa a la que pertenece el token
exports.revocarSesion = async (token) => {
  await pool.query(`
    UPDATE refresh_tokens SET revocado_en = NOW()
    WHERE familia = (SELECT familia FROM refresh_tokens WHERE token_hash = $1) AND revocado_en IS NULL
  `, [hashToken(token)]);
};

exports.revocarSesionesDeAdmin = async (adminId, db = pool) => {
  await db.query('UPDATE refresh_tokens SET revocado_en = NOW() WHERE admin_id = $1 AND revocado_en IS NULL', [adminId]);
};

/** Cuenta activa por id (para el middleware), o null. */
exports.adminActivo = async (id) => {
  const { rows } = await pool.query(
    'SELECT id, usuario, nombre FROM administradores WHERE id = $1 AND activo', [id]
  );
  return rows[0] || null;
};

exports._hashToken = hashToken; // para pruebas
