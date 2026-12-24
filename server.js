const express = require('express');
const mongoose = require('mongoose');
const crypto = require('crypto');
const path = require('path');
const { crearControladoresMongoose } = require('./motorAvanzado');

const app = express();
const PORT = process.env.PORT || 3000;
const MONGO_URI = process.env.MONGO_URI || '';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'KM-Admin-2026!';
const SESSION_SECRET = process.env.SESSION_SECRET || 'km-secret-fijo-2026';
const ADMIN_PATH = (process.env.ADMIN_PATH || '/panel-km-9f8a2c7e').startsWith('/')
  ? (process.env.ADMIN_PATH || '/panel-km-9f8a2c7e')
  : `/${process.env.ADMIN_PATH}`;
const COOKIE_NAME = 'km_admin_session';

app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));

// Schemas y Modelos
const rangoSchema = new mongoose.Schema(
  { min: Number, max: Number, precio: mongoose.Schema.Types.Mixed },
  { _id: false }
);

const productoSchema = new mongoose.Schema({
  id: { type: String, unique: true, required: true },
  nombre: { type: String, required: true },
  categoria: { type: String, default: 'Grabado láser' },
  stock: { type: Number, default: 0 },
  imagen: { type: String, default: '' },
  rangos: [rangoSchema]
});

const materialSchema = new mongoose.Schema(
  { titulo: String, descripcion: String },
  { _id: false }
);

const configSchema = new mongoose.Schema({
  titulo: String,
  subtitulo: String,
  quienesSomos: String,
  whatsapp: String,
  banco: String,
  tarjeta: String,
  titular: String,
  tiempoElaboracion: String,
  horarios: String,
  instagram: String,
  facebook: String,
  tiktok: String,
  materiales: [materialSchema],
  galeria: [String]
});

const pedidoSchema = new mongoose.Schema({
  folio: { type: Number, unique: true, required: true },
  fecha: { type: String, default: () => new Date().toLocaleString('es-MX') },
  estado: { type: String, default: 'Pendiente' },
  metodoPago: { type: String, default: 'Efectivo' },
  total: { type: Number, default: 0 },
  cliente: {
    nombre: String,
    telefono: String,
    direccion: String
  },
  productos: [
    {
      id: String,
      nombre: String,
      cantidad: Number,
      precio: Number,
      precioUnitario: Number,
      total: Number,
      esTextoPrecio: Boolean,
      textoPrecio: String,
      personalizacion: String,
      diseno: String
    }
  ]
});

const resenaSchema = new mongoose.Schema({
  nombre: String,
  estrellas: { type: Number, default: 5 },
  comentario: String,
  fecha: String
});

const Producto = mongoose.models.Producto || mongoose.model('Producto', productoSchema);
const Config = mongoose.models.Config || mongoose.model('Config', configSchema);
const Pedido = mongoose.models.Pedido || mongoose.model('Pedido', pedidoSchema);
const Resena = mongoose.models.Resena || mongoose.model('Resena', resenaSchema);

// Controladores del Motor IA Propio (con Config y Resena conectados)
const ctrl = crearControladoresMongoose({
  mongoose,
  Pedido,
  Producto,
  Config,
  Resena
});

// Auth & Rate Limit
const intentosLogin = new Map();

function parseCookies(req) {
  const header = req.headers.cookie || '';
  return header.split(';').reduce((acc, part) => {
    const idx = part.indexOf('=');
    if (idx > -1) {
      const k = part.slice(0, idx).trim();
      const v = decodeURIComponent(part.slice(idx + 1).trim());
      acc[k] = v;
    }
    return acc;
  }, {});
}

function firmarToken(payloadBase64) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(payloadBase64).digest('base64url');
}

function crearCookieSesion() {
  const exp = Date.now() + 1000 * 60 * 60 * 8;
  const payload = Buffer.from(JSON.stringify({ role: 'admin', exp })).toString('base64url');
  const firma = firmarToken(payload);
  return `${payload}.${firma}`;
}

function verificarCookieSesion(req) {
  const cookies = parseCookies(req);
  const token = cookies[COOKIE_NAME];
  if (!token) return false;
  const [payload, firma] = token.split('.');
  if (!payload || !firma) return false;
  const esperada = firmarToken(payload);
  const a = Buffer.from(firma);
  const b = Buffer.from(esperada);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return data.role === 'admin' && Number(data.exp) > Date.now();
  } catch (_) {
    return false;
  }
}

function requiereAdmin(req, res, next) {
  if (!verificarCookieSesion(req)) {
    return res.status(401).json({ error: 'No autorizado' });
  }
  return next();
}

function loginLimiter(req, res, next) {
  const ip = req.ip || req.connection?.remoteAddress || 'unknown';
  const ahora = Date.now();
  const ventana = 1000 * 60 * 15;
  const registro = (intentosLogin.get(ip) || []).filter(ts => ahora - ts < ventana);
  if (registro.length >= 5) {
    return res.status(429).json({ error: 'Demasiados intentos. Intenta en 15 minutos.' });
  }
  req._intentosRegistro = registro;
  req._ipLogin = ip;
  return next();
}

// Rutas de sesión Admin
app.post('/api/admin/login', loginLimiter, (req, res) => {
  const { password } = req.body || {};
  if (String(password || '') !== ADMIN_PASSWORD) {
    req._intentosRegistro.push(Date.now());
    intentosLogin.set(req._ipLogin, req._intentosRegistro);
    return res.status(401).json({ error: 'Contraseña incorrecta.' });
  }
  intentosLogin.delete(req._ipLogin);
  res.cookie(COOKIE_NAME, crearCookieSesion(), {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 1000 * 60 * 60 * 8,
    path: '/'
  });
  return res.json({ ok: true });
});

app.post('/api/admin/logout', (req, res) => {
  res.clearCookie(COOKIE_NAME, { path: '/' });
  return res.json({ ok: true });
});

app.get('/api/admin/session', (req, res) => {
  if (!verificarCookieSesion(req)) return res.status(401).json({ ok: false });
  return res.json({ ok: true });
});

app.get(ADMIN_PATH, (req, res) => {
  res.sendFile(path.join(__dirname, 'admin.html'));
});

// Rutas públicas / tienda
app.get('/api/productos', async (req, res) => {
  const docs = await Producto.find({}).lean();
  res.json(docs);
});

app.get('/api/config', async (req, res) => {
  const cfg = (await Config.findOne({}).lean()) || {};
  res.json(cfg);
});

app.get('/api/resenas', async (req, res) => {
  const docs = await Resena.find({}).sort({ _id: -1 }).lean();
  res.json(docs);
});

app.post('/api/resenas', async (req, res) => {
  const { nombre, estrellas, comentario } = req.body || {};
  const doc = await Resena.create({
    nombre: String(nombre || 'Cliente').trim(),
    estrellas: Number(estrellas) || 5,
    comentario: String(comentario || '').trim(),
    fecha: new Date().toLocaleDateString('es-MX')
  });
  res.json({ exito: true, resena: doc });
});

app.post('/api/pedidos', async (req, res) => {
  const body = req.body || {};
  const ultimo = await Pedido.findOne({}).sort({ folio: -1 }).lean();
  const folio = Number(body.folio) || (ultimo && ultimo.folio ? Number(ultimo.folio) + 1 : 1001);
  const doc = await Pedido.create({
    folio,
    fecha: new Date().toLocaleString('es-MX'),
    estado: 'Pendiente',
    metodoPago: body.metodoPago || 'Efectivo',
    total: Number(body.total) || 0,
    cliente: body.cliente || { nombre: '', telefono: '', direccion: '' },
    productos: Array.isArray(body.productos) ? body.productos : []
  });
  res.json({ exito: true, folio: doc.folio, pedido: doc });
});

app.get('/api/rastreo', async (req, res) => {
  const raw = String(req.query.folio || '').replace(/\D/g, '');
  const folio = Number(raw);
  if (!folio) return res.status(400).json({ error: 'Folio requerido' });
  const pedido = await Pedido.findOne({ folio }).lean();
  if (!pedido) return res.status(404).json({ error: 'Pedido no encontrado' });
  res.json({ folio: pedido.folio, estado: pedido.estado, total: pedido.total, fecha: pedido.fecha });
});

app.post('/api/chat', async (req, res) => {
  try {
    return await ctrl.chatAvanzado(req, res);
  } catch (err) {
    return res.status(500).json({ error: 'Error en el motor IA local.' });
  }
});

// Rutas protegidas Admin
app.post('/api/productos', requiereAdmin, async (req, res) => {
  const { id, nombre, categoria, stock, imagen, rangos } = req.body || {};
  const doc = await Producto.findOneAndUpdate(
    { id },
    { id, nombre, categoria, stock, imagen, rangos },
    { upsert: true, new: true }
  );
  res.json({ exito: true, producto: doc });
});

app.put('/api/productos/:id', requiereAdmin, async (req, res) => {
  const { nombre, categoria, stock, imagen, rangos } = req.body || {};
  const doc = await Producto.findOneAndUpdate(
    { id: req.params.id },
    { nombre, categoria, stock, imagen, rangos },
    { new: true }
  );
  res.json({ exito: true, producto: doc });
});

app.delete('/api/productos/:id', requiereAdmin, async (req, res) => {
  await Producto.deleteOne({ id: req.params.id });
  res.json({ exito: true });
});

app.post('/api/config', requiereAdmin, async (req, res) => {
  const data = req.body || {};
  const doc = await Config.findOneAndUpdate({}, data, { upsert: true, new: true });
  res.json({ exito: true, config: doc });
});

app.get('/api/pedidos', requiereAdmin, async (req, res) => {
  const docs = await Pedido.find({}).sort({ folio: -1 }).lean();
  res.json(docs);
});

app.put('/api/pedidos/:folio', requiereAdmin, async (req, res) => {
  const folio = Number(String(req.params.folio).replace(/\D/g, ''));
  const doc = await Pedido.findOneAndUpdate(
    { folio },
    { estado: req.body?.estado },
    { new: true }
  );
  res.json({ exito: true, pedido: doc });
});

app.delete('/api/pedidos/:folio', requiereAdmin, async (req, res) => {
  const folio = Number(String(req.params.folio).replace(/\D/g, ''));
  await Pedido.deleteOne({ folio });
  res.json({ exito: true });
});

app.delete('/api/resenas/:id', requiereAdmin, async (req, res) => {
  await Resena.findByIdAndDelete(req.params.id);
  res.json({ exito: true });
});

// Rutas IA Propia (Admin)
app.get('/api/agent/panel', requiereAdmin, async (req, res) => {
  try {
    return await ctrl.obtenerPanel(req, res);
  } catch (err) {
    return res.status(500).json({ error: 'Error al cargar panel IA.' });
  }
});

app.post('/api/agent/feedback', requiereAdmin, async (req, res) => {
  try {
    return await ctrl.registrarFeedback(req, res);
  } catch (err) {
    return res.status(500).json({ error: 'Error al guardar feedback.' });
  }
});

app.post('/api/agent/consolidar', requiereAdmin, async (req, res) => {
  try {
    const result = await ctrl.consolidarAprendizaje();
    return res.json({ ok: true, ...result });
  } catch (err) {
    return res.status(500).json({ error: 'Error al consolidar aprendizaje.' });
  }
});

app.post('/api/agent/rollback', requiereAdmin, async (req, res) => {
  try {
    return await ctrl.rollbackLexico(req, res);
  } catch (err) {
    return res.status(500).json({ error: 'Error al hacer rollback.' });
  }
});

// Archivos estáticos excluyendo archivos privados
app.use((req, res, next) => {
  const bloqueados = ['/admin.html', '/server.js', '/motorAvanzado.js'];
  if (bloqueados.some(p => req.path.toLowerCase().startsWith(p))) {
    return res.status(404).end();
  }
  return next();
});
app.use(express.static(path.join(__dirname)));

async function iniciar() {
  if (MONGO_URI) {
    await mongoose.connect(MONGO_URI);
    await ctrl.ensureAgentIndexes();
  }
  app.listen(PORT, () => {
    console.log(`Kromantra escuchando en puerto ${PORT}`);
  });
}

iniciar().catch(err => {
  console.error('Error al iniciar servidor:', err);
  process.exit(1);
});
