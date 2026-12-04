const bcrypt = require('bcryptjs');
const { pool } = require('../db');
const AppError = require('../utils/AppError');
const turnosService = require('./turnos.service');
const configuracionService = require('./configuracion.service');
const { subconsultaEventoDe } = require('./eventos.service');
const { evaluarUbicacion } = require('../helpers/geo');
const { formatearHora } = require('../helpers/tiempo');
const { validarRango, fechaLocal, nombreCoincide } = require('../helpers/asistencia');
const { codigosDe } = require('../helpers/comprobante');
const {
  ZONA_HORARIA,
  PIN_MAX_INTENTOS,
  PIN_BLOQUEO_MINUTOS,
  MINUTOS_MINIMOS_ENTRE_MARCAS,
  TOLERANCIA_FUTURO_MS,
} = require('../config/asistencia');

const PG_UNIQUE_VIOLATION = '23505';
const PG_CHECK_VIOLATION = '23514';

// Campos comunes de lectura. $1 siempre es la zona horaria.
const CAMPOS = `
  a.id, a.empleado_id, a.entrada, a.salida, a.origen_entrada, a.origen_salida,
  a.observacion, a.turno_id, a.created_at, a.updated_at,
  a.ubicacion_entrada, a.ubicacion_salida,
  a.anulada_en, a.anulada_por, a.motivo_anulacion,
  e.nombre AS empleado_nombre,
  a.evento_id, ev.nombre AS evento_nombre, ev.empresa_id, em.nombre AS empresa_nombre,
  to_char((a.entrada AT TIME ZONE $1)::date, 'YYYY-MM-DD') AS fecha,
  (EXTRACT(EPOCH FROM (COALESCE(a.salida, NOW()) - a.entrada)) / 3600)::float8 AS horas
`;

const ORIGEN = `
  FROM asistencias a
  JOIN empleados e ON e.id = a.empleado_id
  LEFT JOIN eventos ev ON ev.id = a.evento_id
  LEFT JOIN empresas em ON em.id = ev.empresa_id
`;

const PG_FK_VIOLATION = '23503';

// Error de clave foránea al guardar una asistencia: ¿falló el empleado o el evento?
function errorReferencia(err) {
  if (err.code !== PG_FK_VIOLATION) return null;
  return /evento/.test(err.constraint || '')
    ? new AppError(404, 'Evento no encontrado')
    : new AppError(404, 'Técnico no encontrado');
}

// SQL para el evento_id de una asistencia según lo pedido:
// undefined → automático (según asignación y fecha de entrada), null → sin evento, número → ese evento.
function eventoSql(eventoId, params, empleadoSql, entradaSql) {
  if (eventoId === undefined) {
    params.push(ZONA_HORARIA);
    return subconsultaEventoDe(empleadoSql, entradaSql, `$${params.length}`);
  }
  if (eventoId === null || eventoId === '') return 'NULL';
  params.push(Number(eventoId));
  return `$${params.length}`;
}

function mapear(row) {
  if (!row) return row;
  return {
    ...row,
    horas: Number((row.horas || 0).toFixed(2)),
    abierta: row.salida == null && row.anulada_en == null,
    anulada: row.anulada_en != null,
    // Código de comprobante vigente de cada marca (ver helpers/comprobante.js)
    ...codigosDe(row),
  };
}

async function obtenerPorId(id, db = pool) {
  const { rows } = await db.query(
    `SELECT ${CAMPOS} ${ORIGEN} WHERE a.id = $2`,
    [ZONA_HORARIA, id]
  );
  return mapear(rows[0]) || null;
}

async function obtenerAbierta(empleadoId) {
  const { rows } = await pool.query(
    `SELECT ${CAMPOS} ${ORIGEN}
     WHERE a.empleado_id = $2 AND a.salida IS NULL AND a.anulada_en IS NULL`,
    [ZONA_HORARIA, empleadoId]
  );
  return mapear(rows[0]) || null;
}

function traducirErrorPg(err) {
  if (err.code === PG_UNIQUE_VIOLATION) {
    return new AppError(409, 'El técnico ya tiene una asistencia abierta (sin salida). Ciérrala antes de crear otra.');
  }
  if (err.code === PG_CHECK_VIOLATION) {
    return new AppError(400, 'La salida debe ser posterior a la entrada');
  }
  return err;
}

function describirMarca(valor) {
  return `${formatearHora(valor)} del ${fechaLocal(valor)}`;
}

// ---------------------------------------------------------------------------
// PIN
// ---------------------------------------------------------------------------

exports.asignarPin = async (empleadoId, pin) => {
  const { rows: [emp] } = await pool.query('SELECT activo FROM empleados WHERE id = $1', [empleadoId]);
  if (!emp) return false;
  if (!emp.activo) throw new AppError(409, 'El técnico está desactivado. Reactívalo antes de asignarle un PIN.');
  const hash = await bcrypt.hash(pin, 10);
  const { rowCount } = await pool.query(
    `UPDATE empleados SET pin_hash = $1, pin_intentos = 0, pin_bloqueado_hasta = NULL WHERE id = $2`,
    [hash, empleadoId]
  );
  return rowCount > 0;
};

exports.quitarPin = async (empleadoId) => {
  const { rowCount } = await pool.query(
    `UPDATE empleados SET pin_hash = NULL, pin_intentos = 0, pin_bloqueado_hasta = NULL WHERE id = $1`,
    [empleadoId]
  );
  return rowCount > 0;
};

// Hash de relleno: si el nombre no coincide con nadie igual se hace una comparación bcrypt,
// para que el tiempo de respuesta no delate si el nombre existe.
const HASH_RELLENO = bcrypt.hashSync('0000', 10);
const MSG_IDENTIDAD = 'Nombre o PIN incorrecto. Revisa que escribiste tu nombre y apellido.';

function bloqueadoHasta(emp) {
  return emp.pin_bloqueado_hasta && new Date(emp.pin_bloqueado_hasta) > new Date()
    ? new Date(emp.pin_bloqueado_hasta)
    : null;
}

// Identifica al técnico por el nombre que escribió y su PIN, sin publicar la lista de técnicos.
// Candidatos: técnicos con PIN cuyo nombre coincide (ver nombreCoincide). Entre ellos, el PIN
// decide quién es. Un PIN equivocado suma un intento fallido a cada candidato no bloqueado.
async function identificar(nombre, pin) {
  const { rows } = await pool.query(
    'SELECT id, nombre, pin_hash, pin_intentos, pin_bloqueado_hasta FROM empleados WHERE pin_hash IS NOT NULL AND activo'
  );
  const candidatos = rows.filter((e) => nombreCoincide(nombre, e.nombre));
  if (candidatos.length === 0) {
    await bcrypt.compare(pin, HASH_RELLENO);
    throw new AppError(401, MSG_IDENTIDAD);
  }

  const habilitados = candidatos.filter((e) => !bloqueadoHasta(e));
  if (habilitados.length === 0) {
    const hasta = Math.min(...candidatos.map((e) => bloqueadoHasta(e).getTime()));
    const minutos = Math.ceil((hasta - Date.now()) / 60000);
    throw new AppError(429, `PIN bloqueado por demasiados intentos. Intenta en ${minutos} min o avisa al administrador.`);
  }

  const aciertos = [];
  for (const emp of habilitados) {
    if (await bcrypt.compare(pin, emp.pin_hash)) aciertos.push(emp);
  }

  if (aciertos.length > 1) {
    throw new AppError(409, 'Hay más de un técnico con ese nombre y PIN. Escribe tu nombre completo o pide al administrador que cambie tu PIN.');
  }

  if (aciertos.length === 0) {
    const { rows: actualizados } = await pool.query(
      `UPDATE empleados SET pin_intentos = pin_intentos + 1 WHERE id = ANY($1::int[]) RETURNING id, pin_intentos`,
      [habilitados.map((e) => e.id)]
    );
    const aBloquear = actualizados.filter((r) => r.pin_intentos >= PIN_MAX_INTENTOS).map((r) => r.id);
    if (aBloquear.length) {
      await pool.query(
        `UPDATE empleados SET pin_intentos = 0, pin_bloqueado_hasta = NOW() + make_interval(mins => $2) WHERE id = ANY($1::int[])`,
        [aBloquear, PIN_BLOQUEO_MINUTOS]
      );
    }
    // Solo si ya no queda ningún candidato habilitado se avisa del bloqueo
    if (aBloquear.length === habilitados.length) {
      throw new AppError(429, `Demasiados intentos fallidos. PIN bloqueado por ${PIN_BLOQUEO_MINUTOS} minutos.`);
    }
    throw new AppError(401, MSG_IDENTIDAD);
  }

  const emp = aciertos[0];
  if (emp.pin_intentos > 0 || emp.pin_bloqueado_hasta) {
    await pool.query(
      'UPDATE empleados SET pin_intentos = 0, pin_bloqueado_hasta = NULL WHERE id = $1',
      [emp.id]
    );
  }
  return { id: emp.id, nombre: emp.nombre };
}

// ---------------------------------------------------------------------------
// Kiosco (público)
// ---------------------------------------------------------------------------

exports.configKiosco = async () => {
  const g = await configuracionService.obtenerGeocerca();
  return { geocerca_activa: g.activa };
};

// Valida la ubicación contra la geocerca. Devuelve lo que se guarda en la asistencia.
async function validarUbicacion(ubicacion) {
  const geocerca = await configuracionService.obtenerGeocerca();
  const r = evaluarUbicacion(geocerca, ubicacion);
  if (!r.permitido) {
    const status = r.motivo === 'sin_ubicacion' ? 400 : 403;
    throw new AppError(status, r.mensaje);
  }
  if (!ubicacion) return null;
  return {
    lat: Number(ubicacion.lat.toFixed(6)),
    lng: Number(ubicacion.lng.toFixed(6)),
    precision_m: Number.isFinite(ubicacion.precision_m) ? Math.round(ubicacion.precision_m) : null,
    distancia_m: r.distancia_m ?? null,
  };
}

// Eventos asignados al empleado cuyo rango incluye el día local de `momento` (por defecto, ahora).
// Mismo orden que subconsultaEventoDe: el primero es el que se usaría automáticamente.
// `completado`: ese día el empleado ya tiene una asistencia cerrada (entrada y salida) en el evento.
async function eventosDelDia(empleadoId, momento = new Date()) {
  const { rows } = await pool.query(`
    SELECT ev.id, ev.nombre, em.nombre AS empresa_nombre,
      EXISTS (
        SELECT 1 FROM asistencias a
        WHERE a.empleado_id = $1 AND a.evento_id = ev.id AND a.salida IS NOT NULL AND a.anulada_en IS NULL
          AND (a.entrada AT TIME ZONE $2)::date = ($3::timestamptz AT TIME ZONE $2)::date
      ) AS completado
    FROM eventos ev
    JOIN evento_empleados ee ON ee.evento_id = ev.id
    JOIN empresas em ON em.id = ev.empresa_id
    WHERE ee.empleado_id = $1
      AND ($3::timestamptz AT TIME ZONE $2)::date BETWEEN ev.fecha_inicio AND ev.fecha_fin
    ORDER BY ev.fecha_inicio DESC, ev.id DESC
  `, [empleadoId, ZONA_HORARIA, momento]);
  return rows;
}

// Evento de una marca del kiosco hecha para el día de `momento`. Con un solo evento ese día
// (o ninguno) se resuelve solo; con varios, el técnico debe elegir: devuelve { eventos }
// para que el kiosco pregunte.
// Con varios eventos, uno en el que ya marcó entrada y salida ese día queda cerrado:
// no se puede volver a marcar en él (se devuelve con completado: true para mostrarlo bloqueado).
async function resolverEvento(empleadoId, eventoId, momento) {
  const eventos = await eventosDelDia(empleadoId, momento);
  const varios = eventos.length > 1;
  if (eventoId != null) {
    const ev = eventos.find((e) => e.id === eventoId);
    if (!ev) {
      throw new AppError(400, 'No estás asignado a ese evento ese día. Elige otro o avisa al administrador.');
    }
    if (varios && ev.completado) {
      throw new AppError(409, `Ya marcaste entrada y salida en "${ev.nombre}" ese día. Elige otro evento.`);
    }
    return { eventoId };
  }
  if (varios) {
    if (eventos.every((e) => e.completado)) {
      throw new AppError(409, 'Ya marcaste entrada y salida en todos tus eventos de ese día. No puedes volver a marcar.');
    }
    return { eventos };
  }
  return { eventoId: eventos[0]?.id ?? null };
}

// Registra entrada o salida con la hora del SERVIDOR (no del dispositivo).
// La ubicación se valida DESPUÉS del PIN: sin PIN válido no se revela la distancia al local,
// y un rechazo por ubicación no cuenta como intento fallido de PIN.
// evento_id: el evento elegido cuando el técnico tiene varios ese día. En la entrada se pregunta
// siempre que haya varios; en la salida solo si la entrada abierta quedó sin evento
// (p. ej. se marcó antes de asignar los eventos o el administrador se lo quitó).
exports.marcar = async ({ nombre, pin, tipo, ubicacion, evento_id }) => {
  const empleado = await identificar(nombre, pin);
  const ubicacionValidada = await validarUbicacion(ubicacion);

  if (tipo === 'entrada') {
    // Antes de preguntar por el evento: si ya hay una entrada abierta no tiene sentido elegir
    const abiertaPrevia = await obtenerAbierta(empleado.id);
    if (abiertaPrevia) {
      throw new AppError(409, `Ya tienes una entrada registrada a las ${describirMarca(abiertaPrevia.entrada)}. Marca tu salida primero.`);
    }

    const { eventoId, eventos } = await resolverEvento(empleado.id, evento_id);
    if (eventos) return { tipo, empleado, requiere_evento: true, eventos };

    try {
      const { rows } = await pool.query(
        `INSERT INTO asistencias (empleado_id, entrada, origen_entrada, ubicacion_entrada, evento_id)
         VALUES ($1, NOW(), 'kiosco', $2, $3) RETURNING id`,
        [empleado.id, ubicacionValidada, eventoId]
      );
      return { tipo, empleado, asistencia: await obtenerPorId(rows[0].id) };
    } catch (err) {
      if (err.code === PG_UNIQUE_VIOLATION) {
        const abierta = await obtenerAbierta(empleado.id);
        throw new AppError(409, `Ya tienes una entrada registrada a las ${describirMarca(abierta.entrada)}. Marca tu salida primero.`);
      }
      throw err;
    }
  }

  // tipo === 'salida'
  // Entrada abierta sin evento: se resuelve con los eventos del día de la entrada
  let eventoSalida = null;
  const abiertaSinEvento = await obtenerAbierta(empleado.id);
  if (abiertaSinEvento && abiertaSinEvento.evento_id == null) {
    const { eventoId, eventos } = await resolverEvento(empleado.id, evento_id, abiertaSinEvento.entrada);
    if (eventos) return { tipo, empleado, requiere_evento: true, eventos };
    eventoSalida = eventoId;
  }

  // COALESCE: si la entrada ya tenía evento, se conserva
  const { rows } = await pool.query(
    `UPDATE asistencias
     SET salida = NOW(), origen_salida = 'kiosco', ubicacion_salida = $3, updated_at = NOW(),
         evento_id = COALESCE(evento_id, $4)
     WHERE empleado_id = $1 AND salida IS NULL AND anulada_en IS NULL
       AND entrada <= NOW() - make_interval(mins => $2)
     RETURNING id`,
    [empleado.id, MINUTOS_MINIMOS_ENTRE_MARCAS, ubicacionValidada, eventoSalida]
  );

  if (rows.length === 0) {
    const abierta = await obtenerAbierta(empleado.id);
    if (abierta) {
      throw new AppError(409, 'Acabas de marcar tu entrada. Espera al menos un minuto para marcar la salida.');
    }
    throw new AppError(409, 'No tienes una entrada abierta. Marca tu entrada primero.');
  }

  return { tipo, empleado, asistencia: await obtenerPorId(rows[0].id) };
};

// ---------------------------------------------------------------------------
// Mis marcas (kiosco): el técnico consulta sus propios registros con nombre y PIN
// ---------------------------------------------------------------------------

// Mes local actual (YYYY-MM)
function mesActual() {
  return fechaLocal(new Date()).slice(0, 7);
}

// Valor original del kiosco de una marca que la administración cambió: el "antes" del
// primer cambio en que esa marca todavía venía del kiosco. null si nunca vino del kiosco.
function originalDelKiosco(historial, campo) {
  const h = historial.find((x) => x.antes && x.antes[`origen_${campo}`] === 'kiosco' && x.antes[campo]);
  return h ? h.antes[campo] : null;
}

// Marcas de un mes, incluidas las corregidas (con su hora original) y las anuladas (con el motivo)
exports.misMarcas = async ({ nombre, pin, mes }) => {
  const empleado = await identificar(nombre, pin);
  const periodo = mes || mesActual();

  const { rows } = await pool.query(`
    SELECT ${CAMPOS} ${ORIGEN}
    WHERE a.empleado_id = $2 AND to_char(a.entrada AT TIME ZONE $1, 'YYYY-MM') = $3
    ORDER BY a.entrada
  `, [ZONA_HORARIA, empleado.id, periodo]);
  const asistencias = rows.map(mapear);

  const ids = asistencias.filter((a) => a.origen_entrada === 'admin' || a.origen_salida === 'admin').map((a) => a.id);
  const historiales = {};
  if (ids.length) {
    const { rows: hs } = await pool.query(`
      SELECT asistencia_id, antes FROM asistencias_historial
      WHERE asistencia_id = ANY($1::int[]) AND antes IS NOT NULL
      ORDER BY created_at, id
    `, [ids]);
    for (const h of hs) (historiales[h.asistencia_id] ||= []).push(h);
  }

  let totalHoras = 0;
  const marcas = asistencias.map((a) => {
    const hist = historiales[a.id] || [];
    const corregidaEntrada = a.origen_entrada === 'admin';
    const corregidaSalida = a.origen_salida === 'admin';
    if (a.salida && !a.anulada) totalHoras += a.horas;
    return {
      id: a.id,
      fecha: a.fecha,
      entrada: a.entrada,
      salida: a.salida,
      horas: a.salida ? a.horas : null,
      evento_nombre: a.evento_nombre,
      empresa_nombre: a.empresa_nombre,
      abierta: a.abierta,
      anulada: a.anulada,
      motivo_anulacion: a.motivo_anulacion,
      // La administración registró o cambió la hora: se muestra la original del kiosco si la hubo
      corregida_entrada: corregidaEntrada,
      corregida_salida: corregidaSalida,
      entrada_original: corregidaEntrada ? originalDelKiosco(hist, 'entrada') : null,
      salida_original: corregidaSalida ? originalDelKiosco(hist, 'salida') : null,
      distancia_entrada_m: a.ubicacion_entrada?.distancia_m ?? null,
      distancia_salida_m: a.ubicacion_salida?.distancia_m ?? null,
      codigo_entrada: a.codigo_entrada,
      codigo_salida: a.codigo_salida,
    };
  });

  return { empleado, mes: periodo, marcas, total_horas: Number(totalHoras.toFixed(2)) };
};

// ---------------------------------------------------------------------------
// Administración
// ---------------------------------------------------------------------------

function construirFiltros({ desde, hasta, empleado_id, estado, evento_id, empresa_id }) {
  const params = [ZONA_HORARIA];
  const cond = [];
  if (desde) {
    params.push(desde);
    cond.push(`(a.entrada AT TIME ZONE $1)::date >= $${params.length}`);
  }
  if (hasta) {
    params.push(hasta);
    cond.push(`(a.entrada AT TIME ZONE $1)::date <= $${params.length}`);
  }
  if (empleado_id) {
    params.push(empleado_id);
    cond.push(`a.empleado_id = $${params.length}`);
  }
  if (evento_id === 'ninguno') {
    cond.push('a.evento_id IS NULL');
  } else if (evento_id) {
    params.push(evento_id);
    cond.push(`a.evento_id = $${params.length}`);
  }
  if (empresa_id) {
    params.push(empresa_id);
    cond.push(`ev.empresa_id = $${params.length}`);
  }
  // Las anuladas solo se ven al pedirlas expresamente; no cuentan en horas ni exportaciones
  if (estado === 'anuladas') {
    cond.push('a.anulada_en IS NOT NULL');
  } else {
    cond.push('a.anulada_en IS NULL');
    if (estado === 'abiertas') cond.push('a.salida IS NULL');
    if (estado === 'cerradas') cond.push('a.salida IS NOT NULL');
  }
  return { where: cond.length ? `WHERE ${cond.join(' AND ')}` : '', params };
}

exports.listar = async ({ page = 1, limit = 50, ...filtros }) => {
  page = Math.max(1, parseInt(page, 10) || 1);
  limit = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
  const { where, params } = construirFiltros(filtros);

  // CTE con los mismos CAMPOS: reutiliza el cálculo de horas y siempre referencia $1
  const { rows: [resumen] } = await pool.query(`
    WITH f AS (
      SELECT ${CAMPOS}
      ${ORIGEN}
      ${where}
    )
    SELECT COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE salida IS NULL)::int AS abiertas,
           COALESCE(SUM(horas) FILTER (WHERE salida IS NOT NULL), 0)::float8 AS horas_cerradas
    FROM f
  `, params);

  const { rows } = await pool.query(`
    SELECT ${CAMPOS}
    ${ORIGEN}
    ${where}
    ORDER BY a.entrada DESC
    LIMIT $${params.length + 1} OFFSET $${params.length + 2}
  `, [...params, limit, (page - 1) * limit]);

  return {
    data: rows.map(mapear),
    total: resumen.total,
    resumen: {
      abiertas: resumen.abiertas,
      horasCerradas: Number(resumen.horas_cerradas.toFixed(2)),
    },
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(resumen.total / limit)),
  };
};

exports.listarTodas = async (filtros) => {
  const { where, params } = construirFiltros(filtros);
  const { rows } = await pool.query(`
    SELECT ${CAMPOS}
    ${ORIGEN}
    ${where}
    ORDER BY a.entrada, e.nombre
  `, params);
  return rows.map(mapear);
};

exports.activas = async () => {
  const { rows } = await pool.query(`
    SELECT ${CAMPOS}
    ${ORIGEN}
    WHERE a.salida IS NULL AND a.anulada_en IS NULL
    ORDER BY a.entrada
  `, [ZONA_HORARIA]);
  return rows.map(mapear);
};

// ---------------------------------------------------------------------------
// Historial de cambios (trazabilidad)
// ---------------------------------------------------------------------------

// Campos que se guardan en el historial (antes / después de cada cambio)
const CAMPOS_HISTORIAL = [
  'entrada', 'salida', 'evento_id', 'evento_nombre', 'observacion',
  'origen_entrada', 'origen_salida', 'turno_id', 'anulada_en', 'motivo_anulacion',
];

function foto(a) {
  if (!a) return null;
  return Object.fromEntries(CAMPOS_HISTORIAL.map((k) => [k, a[k] ?? null]));
}

async function registrarHistorial(db, { asistencia, accion, usuario, adminId, motivo, antes, despues }) {
  await db.query(`
    INSERT INTO asistencias_historial
      (asistencia_id, empleado_id, empleado_nombre, accion, usuario, motivo, antes, despues, admin_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
  `, [
    asistencia.id, asistencia.empleado_id, asistencia.empleado_nombre, accion,
    usuario || null, motivo?.trim() || null,
    antes ? JSON.stringify(foto(antes)) : null,
    despues ? JSON.stringify(foto(despues)) : null,
    adminId || null,
  ]);
}

async function enTransaccion(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await fn(client);
    await client.query('COMMIT');
    return r;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// Bloquea la fila durante la transacción y devuelve la asistencia completa (o null)
async function obtenerParaModificar(client, id) {
  const { rowCount } = await client.query('SELECT 1 FROM asistencias WHERE id = $1 FOR UPDATE', [id]);
  return rowCount ? obtenerPorId(id, client) : null;
}

exports.historial = async (id) => {
  const { rows } = await pool.query(`
    SELECT id, asistencia_id, accion, usuario, motivo, antes, despues, created_at
    FROM asistencias_historial
    WHERE asistencia_id = $1
    ORDER BY created_at, id
  `, [id]);
  return rows;
};

// ---------------------------------------------------------------------------
// Cambios del administrador: todos quedan en el historial
// ---------------------------------------------------------------------------

exports.crear = async ({ empleado_id, entrada, salida, observacion, evento_id }, { usuario, adminId, motivo } = {}) => {
  const errorRango = validarRango(entrada, salida, { toleranciaMs: TOLERANCIA_FUTURO_MS });
  if (errorRango) throw new AppError(400, errorRango);

  const params = [empleado_id, entrada, salida || null, salida ? 'admin' : null, observacion || null];
  const evento = eventoSql(evento_id, params, '$1::int', '$2::timestamptz');
  try {
    return await enTransaccion(async (client) => {
      const { rows } = await client.query(`
        INSERT INTO asistencias (empleado_id, entrada, salida, origen_entrada, origen_salida, observacion, evento_id)
        VALUES ($1, $2, $3, 'admin', $4, $5, ${evento})
        RETURNING id
      `, params);
      const creada = await obtenerPorId(rows[0].id, client);
      await registrarHistorial(client, {
        asistencia: creada, accion: 'creada', usuario, adminId, motivo: motivo || observacion, despues: creada,
      });
      return creada;
    });
  } catch (err) {
    throw errorReferencia(err) || traducirErrorPg(err);
  }
};

// evento_id: undefined conserva el evento actual, null lo quita, número lo cambia.
// El motivo es obligatorio (lo exige el validador) y queda en el historial con los valores anteriores.
exports.actualizar = async (id, { entrada, salida, observacion, evento_id }, { usuario, adminId, motivo, accion = 'corregida' } = {}) => {
  try {
    return await enTransaccion(async (client) => {
      const actual = await obtenerParaModificar(client, id);
      if (!actual) return null;
      if (actual.anulada) throw new AppError(409, 'Esta asistencia está anulada y no se puede modificar.');
      if (actual.turno_id) {
        throw new AppError(409, 'Esta asistencia ya fue convertida en turno. Edita el turno o elimínalo primero.');
      }

      const errorRango = validarRango(entrada, salida, { toleranciaMs: TOLERANCIA_FUTURO_MS });
      if (errorRango) throw new AppError(400, errorRango);

      // Si el admin agrega/cambia la salida, queda registrado como corrección manual
      const salidaCambio = !actual.salida || !salida
        || new Date(salida).getTime() !== new Date(actual.salida).getTime();
      const origenSalida = salida ? (salidaCambio ? 'admin' : actual.origen_salida) : null;
      // Si cambia la entrada, también queda como manual (la original sigue en el historial)
      const entradaCambio = new Date(entrada).getTime() !== new Date(actual.entrada).getTime();
      const origenEntrada = entradaCambio ? 'admin' : actual.origen_entrada;

      const eventoFinal = evento_id === undefined ? actual.evento_id : (evento_id ? Number(evento_id) : null);
      await client.query(`
        UPDATE asistencias
        SET entrada = $1, salida = $2, origen_entrada = $3, origen_salida = $4, observacion = $5,
            evento_id = $6, updated_at = NOW()
        WHERE id = $7
      `, [entrada, salida || null, origenEntrada, origenSalida, observacion ?? actual.observacion, eventoFinal, id]);

      const nueva = await obtenerPorId(id, client);
      await registrarHistorial(client, { asistencia: nueva, accion, usuario, adminId, motivo, antes: actual, despues: nueva });
      return nueva;
    });
  } catch (err) {
    throw errorReferencia(err) || traducirErrorPg(err);
  }
};

exports.cerrar = async (id, { salida, observacion }, { usuario, adminId, motivo } = {}) => {
  const actual = await obtenerPorId(id);
  if (!actual) return null;
  if (actual.anulada) throw new AppError(409, 'Esta asistencia está anulada');
  if (!actual.abierta) throw new AppError(409, 'La asistencia ya tiene salida registrada');
  const fin = salida || new Date().toISOString();
  return exports.actualizar(id, { entrada: actual.entrada, salida: fin, observacion }, {
    usuario, adminId, motivo: motivo || 'Salida registrada por el administrador', accion: 'cerrada',
  });
};

// Las asistencias no se borran: se anulan con motivo. Siguen en la base y en el historial,
// pero no cuentan en horas, exportaciones ni en el kiosco.
exports.anular = async (id, { usuario, adminId, motivo }) => enTransaccion(async (client) => {
  const actual = await obtenerParaModificar(client, id);
  if (!actual) return null;
  if (actual.anulada) throw new AppError(409, 'Esta asistencia ya estaba anulada');
  if (actual.turno_id) {
    throw new AppError(409, `Esta asistencia ya fue convertida en el turno #${actual.turno_id}. Elimina el turno antes de anularla.`);
  }
  await client.query(`
    UPDATE asistencias
    SET anulada_en = NOW(), anulada_por = $2, motivo_anulacion = $3, updated_at = NOW()
    WHERE id = $1
  `, [id, usuario || null, motivo.trim()]);
  const nueva = await obtenerPorId(id, client);
  await registrarHistorial(client, { asistencia: nueva, accion: 'anulada', usuario, adminId, motivo, antes: actual, despues: nueva });
  return nueva;
});

// Crea un turno (con cálculo de sueldo) a partir de una asistencia cerrada.
// Transaccional: o se crea el turno y se vincula, o no pasa nada.
exports.convertirEnTurno = async (id, { nombre_evento, area, empresa_id }, { usuario, adminId } = {}) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`
      SELECT a.id, a.empleado_id, a.entrada, a.salida, a.turno_id, a.anulada_en,
             to_char((a.entrada AT TIME ZONE $1)::date, 'YYYY-MM-DD') AS fecha,
             ev.nombre AS evento_nombre, ev.empresa_id AS evento_empresa_id
      FROM asistencias a
      LEFT JOIN eventos ev ON ev.id = a.evento_id
      WHERE a.id = $2 FOR UPDATE OF a
    `, [ZONA_HORARIA, id]);
    const a = rows[0];

    if (!a) throw new AppError(404, 'Asistencia no encontrada');
    if (a.anulada_en) throw new AppError(409, 'Esta asistencia está anulada y no se puede convertir en turno.');
    if (!a.salida) throw new AppError(409, 'La asistencia no tiene salida. Ciérrala antes de convertirla en turno.');
    if (a.turno_id) throw new AppError(409, 'Esta asistencia ya fue convertida en turno');

    // Por defecto el turno hereda el nombre y la empresa del evento de la asistencia
    const nombre = nombre_evento?.trim() || a.evento_nombre;
    if (!nombre) throw new AppError(400, 'El nombre del evento es obligatorio');

    const turno = await turnosService.crear({
      empleado_id: a.empleado_id,
      fecha: a.fecha,
      hora_entrada: a.entrada,
      hora_salida: a.salida,
      empresa_id: empresa_id || a.evento_empresa_id || null,
      nombre_evento: nombre,
      area,
    }, client);

    const antes = await obtenerPorId(id, client);
    await client.query(
      'UPDATE asistencias SET turno_id = $1, updated_at = NOW() WHERE id = $2',
      [turno.id, id]
    );
    const despues = await obtenerPorId(id, client);
    await registrarHistorial(client, {
      asistencia: despues, accion: 'convertida', usuario, adminId, motivo: `Turno #${turno.id}`, antes, despues,
    });
    await client.query('COMMIT');
    return { asistencia: await obtenerPorId(id), turno };
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23503') throw new AppError(404, 'Empresa no encontrada');
    throw err;
  } finally {
    client.release();
  }
};
