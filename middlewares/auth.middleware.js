const jwt = require('jsonwebtoken');
const { JWT_ALGORITMO } = require('../config/auth');
const authService = require('../services/auth.service');

const verificarToken = async (req, res, next) => {
  const authHeader = req.headers['authorization'];
  if (!authHeader) {
    return res.status(401).json({ message: 'Token no proporcionado' });
  }

  const [bearer, token] = authHeader.split(' ');
  if (bearer !== 'Bearer' || !token) {
    return res.status(401).json({ message: 'Formato de token inválido' });
  }

  let decoded;
  try {
    // Algoritmo fijado: no se acepta ningún otro aunque el token lo declare
    decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: [JWT_ALGORITMO] });
  } catch (err) {
    return res.status(401).json({ message: 'Token inválido o expirado' });
  }

  // Tokens de antes de las cuentas individuales no traen el id de la cuenta
  const id = Number(decoded.sub);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(401).json({ message: 'Token inválido o expirado' });
  }

  try {
    // La cuenta debe seguir activa: desactivarla corta el acceso al instante,
    // sin esperar a que venza el token
    const admin = await authService.adminActivo(id);
    if (!admin) return res.status(401).json({ message: 'Tu cuenta no está activa' });
    req.admin = admin;
    // Nombre visible de quien actúa: se guarda en el historial de cambios
    req.usuario = admin.nombre;
    return next();
  } catch (err) {
    return next(err);
  }
};

module.exports = { verificarToken };
