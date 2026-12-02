const test = require('node:test');
const assert = require('node:assert');
const { codigoComprobante, codigosDe } = require('../helpers/comprobante');

const S = 'clave-de-prueba';
const base = { id: 10, empleadoId: 3, tipo: 'entrada', momento: '2026-12-02T12:00:00.123Z' };

test('codigoComprobante: formato XXXX-XXXX sin letras confusas', () => {
  const c = codigoComprobante(base, S);
  assert.match(c, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
});

test('codigoComprobante es estable para los mismos datos (Date o texto)', () => {
  assert.strictEqual(codigoComprobante(base, S), codigoComprobante({ ...base, momento: new Date(base.momento) }, S));
});

test('codigoComprobante cambia si cambia la hora, el tipo, el técnico, el número o la clave', () => {
  const c = codigoComprobante(base, S);
  assert.notStrictEqual(codigoComprobante({ ...base, momento: '2026-12-02T12:01:00.123Z' }, S), c);
  assert.notStrictEqual(codigoComprobante({ ...base, tipo: 'salida' }, S), c);
  assert.notStrictEqual(codigoComprobante({ ...base, empleadoId: 4 }, S), c);
  assert.notStrictEqual(codigoComprobante({ ...base, id: 11 }, S), c);
  assert.notStrictEqual(codigoComprobante(base, 'otra-clave'), c);
});

test('codigosDe: sin salida no hay código de salida', () => {
  process.env.COMPROBANTE_SECRET = S;
  const r = codigosDe({ id: 1, empleado_id: 2, entrada: '2026-12-02T12:00:00Z', salida: null });
  assert.ok(r.codigo_entrada);
  assert.strictEqual(r.codigo_salida, null);
  delete process.env.COMPROBANTE_SECRET;
});
