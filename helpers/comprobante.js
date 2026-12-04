const crypto = require('crypto');

// Código de comprobante de una marca del kiosco.
//
// Es una firma corta (HMAC) del número de la asistencia, el técnico, el tipo de marca y la
// hora exacta. El técnico lo ve al marcar y en "Mis marcas"; la administración ve el código
// vigente de cada marca. Si alguien cambia la hora después, el código vigente deja de coincidir
// con el que recibió el técnico. Sin la clave del servidor no se puede fabricar un código válido.
//
// La clave es COMPROBANTE_SECRET (o, si no existe, JWT_SECRET). Si la clave cambia, cambian
// todos los códigos: conviene definir COMPROBANTE_SECRET y no rotarla.

// Alfabeto Crockford base32: sin I, L, O ni U, para que no se confundan al leerlos
const ALFABETO = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function clave() {
  const k = process.env.COMPROBANTE_SECRET || process.env.JWT_SECRET;
  if (!k) throw new Error('Falta COMPROBANTE_SECRET o JWT_SECRET para firmar comprobantes');
  return k;
}

// 8 caracteres base32 (40 bits) en formato XXXX-XXXX
function codigoComprobante({ id, empleadoId, tipo, momento }, secreto = clave()) {
  if (id == null || empleadoId == null || !momento) return null;
  const hora = new Date(momento).toISOString();
  const mac = crypto.createHmac('sha256', secreto).update(`${id}|${empleadoId}|${tipo}|${hora}`).digest();
  let bits = 0n;
  for (let i = 0; i < 5; i++) bits = (bits << 8n) | BigInt(mac[i]);
  let texto = '';
  for (let i = 0; i < 8; i++) {
    texto = ALFABETO[Number(bits & 31n)] + texto;
    bits >>= 5n;
  }
  return `${texto.slice(0, 4)}-${texto.slice(4)}`;
}

// Códigos de entrada y salida de una asistencia ya leída de la base
function codigosDe(a) {
  return {
    codigo_entrada: codigoComprobante({ id: a.id, empleadoId: a.empleado_id, tipo: 'entrada', momento: a.entrada }),
    codigo_salida: a.salida
      ? codigoComprobante({ id: a.id, empleadoId: a.empleado_id, tipo: 'salida', momento: a.salida })
      : null,
  };
}

module.exports = { codigoComprobante, codigosDe };
