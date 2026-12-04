const test = require('node:test');
const assert = require('node:assert');
const { sanitizarBody } = require('../middlewares/errorHandler');

test('oculta el PIN del kiosco y las contraseñas', () => {
  const r = sanitizarBody({ nombre: 'Ana Pérez', pin: '1234', actual: 'vieja', nueva: 'nueva-clave', contrasena: 'x' });
  assert.deepStrictEqual(r, {
    nombre: 'Ana Pérez', pin: '[REDACTED]', actual: '[REDACTED]', nueva: '[REDACTED]', contrasena: '[REDACTED]',
  });
});

test('oculta tokens sin distinguir mayúsculas y en objetos anidados', () => {
  const r = sanitizarBody({ refreshToken: 'abc', datos: { Pin: '0000', tipo: 'entrada' }, lista: [{ token: 't' }] });
  assert.deepStrictEqual(r, {
    refreshToken: '[REDACTED]', datos: { Pin: '[REDACTED]', tipo: 'entrada' }, lista: [{ token: '[REDACTED]' }],
  });
});

test('no modifica el cuerpo original', () => {
  const body = { pin: '1234' };
  sanitizarBody(body);
  assert.strictEqual(body.pin, '1234');
});
