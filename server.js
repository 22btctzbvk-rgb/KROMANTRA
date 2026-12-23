const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const cookieParser = require('cookie-parser');
const { crearControladoresMongoose } = require('./motorAvanzado');

const app = express();

// Confía en el proxy de Render para rate-limit y cookies Secure
app.set('trust proxy', 1);

app.use(helmet({
    contentSecurityPolicy: false
}));

app.use(cors({
    origin: true,
    credentials: true
}));

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));
app.use(cookieParser());

const MONGO_URI = process.env.MONGO_URI;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const SESSION_SECRET = process.env.SESSION_SECRET;
const ADMIN_PATH = process.env.ADMIN_PATH || '/panel-km-9f8a2c7e';
const COOKIE_NAME = 'km_admin_session';

if (!SESSION_SECRET) {
    console.warn('Advertencia: falta SESSION_SECRET; usando clave temporal en memoria.');
}
const EFFECTIVE_SECRET = SESSION_SECRET || crypto.randomBytes(32).toString('hex');

function generarToken() {
    const exp = Date.now() + 1000 * 60 * 60 * 8; // 8 horas
    const payload = String(exp);
    const sig = crypto.createHmac('sha256', EFFECTIVE_SECRET).update(payload).digest('hex');
    return `${payload}.${sig}`;
}

function verificarToken(token) {
    if (!token || typeof token !== 'string' || !token.includes('.')) return false;
    const parts = token.split('.');
    if (parts.length !== 2) return false;
    const [payload, sig] = parts;
    const exp = Number(payload);
    if (!Number.isFinite(exp) || Date.now() >= exp) return false;

    const expected = crypto.createHmac('sha256', EFFECTIVE_SECRET).update(payload).digest('hex');
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

function compararSecretoSeguro(aStr, bStr) {
    const a = Buffer.from(String(aStr || ''), 'utf8');
    const b = Buffer.from(String(bStr || ''), 'utf8');
    if (a.length === 0 || a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 5,
    message: { error: 'Demasiados intentos. Espera 15 minutos.' },
    standardHeaders: true,
    legacyHeaders: false
});

function requiereAdmin(req, res, next) {
    const token = req.cookies[COOKIE_NAME];
    if (!verificarToken(token)) {
        return res.status(401).json({ error: 'No autorizado' });
    }
    return next();
}

// Modelos
const pedidoSchema = new mongoose.Schema({
    folio: { type: Number, required: true, unique: true },
    cliente: { nombre: String, telefono: String, direccion: String },
    productos: Array,
    total: Number,
    estado: { type: String, default: 'Pendiente' },
    metodoPago: String,
    fecha: { type: String, default: () => new Date().toLocaleString() }
});
const Pedido = mongoose.model('Pedido', pedidoSchema);

const productoSchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true },
    nombre: String,
    categoria: { type: String, default: 'Grabado láser' },
    stock: { type: Number, default: 0 },
    imagen: String,
    rangos: Array
});
const Producto = mongoose.model('Producto', productoSchema);

const configSchema = new mongoose.Schema({
    key: { type: String, unique: true, default: 'main' },
    titulo: String, subtitulo: String, quienesSomos: String,
    whatsapp: String, banco: String, tarjeta: String, titular: String,
    tiempoElaboracion: String, horarios: String, instagram: String, tiktok: String,
    materiales: Array, galeria: Array
});
const Config = mongoose.model('Config', configSchema);

const reseñaSchema = new mongoose.Schema({
    nombre: String,
    comentario: String,
    estrellas: { type: Number, default: 5 },
    fecha: { type: String, default: () => new Date().toLocaleDateString() }
});
const Reseña = mongoose.model('Reseña', reseñaSchema);

const motorIA = crearControladoresMongoose({ mongoose, Pedido, Producto });

mongoose.connect(MONGO_URI)
    .then(async () => {
        console.log('Conectado a MongoDB Atlas');
        await motorIA.ensureAgentIndexes();
    })
    .catch(err => console.error('Error al conectar a MongoDB:', err));

// Autenticación Admin
app.post('/api/admin/login', loginLimiter, (req, res) => {
    const { password } = req.body || {};
    if (!ADMIN_PASSWORD) {
        return res.status(500).json({ error: 'ADMIN_PASSWORD no configurada en Render' });
    }
    if (!compararSecretoSeguro(password, ADMIN_PASSWORD)) {
        return res.status(401).json({ error: 'Contraseña incorrecta' });
    }

    const token = generarToken();
    res.cookie(COOKIE_NAME, token, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production' || req.secure || req.headers['x-forwarded-proto'] === 'https',
        sameSite: 'strict',
        path: '/',
        maxAge: 1000 * 60 * 60 * 8
    });

    return res.json({ ok: true });
});

app.post('/api/admin/logout', (req, res) => {
    res.clearCookie(COOKIE_NAME, { path: '/' });
    return res.json({ ok: true });
});

app.get('/api/admin/session', requiereAdmin, (req, res) => {
    return res.json({ ok: true });
});

// Ruta secreta para servir tu admin.html existente
app.get(ADMIN_PATH, (req, res) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path.join(__dirname, 'admin.html'), (err) => {
        if (err && !res.headersSent) {
            res.status(err.statusCode || 404).send('Not Found');
        }
    });
});

// Bloquear rutas obvias y archivos internos
const ARCHIVOS_BLOQUEADOS = new Set([
    '/admin',
    '/admin.html',
    '/privado/panel.html',
    '/server.js',
    '/motorAvanzado.js',
    '/package.json',
    '/package-lock.json'
]);

app.use((req, res, next) => {
    const cleanPath = req.path.replace(/\/+$/, '') || '/';
    if (
        ARCHIVOS_BLOQUEADOS.has(cleanPath) ||
        cleanPath === '/privado' ||
        cleanPath.startsWith('/privado/')
    ) {
        return res.status(404).send('Not Found');
    }
    return next();
});

// Rutas Config
app.get('/api/config', async (req, res) => {
    try { const cfg = await Config.findOne({ key: 'main' }); res.json(cfg || {}); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/config', requiereAdmin, async (req, res) => {
    try {
        await Config.findOneAndUpdate({ key: 'main' }, { ...req.body, key: 'main' }, { upsert: true, new: true });
        res.json({ exito: true });
    } catch (err) { res.status(500).json({ exito: false, error: err.message }); }
});

// Rutas Productos
app.get('/api/productos', async (req, res) => {
    try { res.json(await Producto.find()); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/productos', requiereAdmin, async (req, res) => {
    try {
        const { id, ...datos } = req.body;
        await Producto.findOneAndUpdate(
            { id: id },
            { id, ...datos },
            { upsert: true, new: true }
        );
        res.json({ exito: true });
    } catch (err) { res.status(500).json({ exito: false, error: err.message }); }
});

app.put('/api/productos/:id', requiereAdmin, async (req, res) => {
    try {
        await Producto.findOneAndUpdate({ id: req.params.id }, req.body, { new: true, upsert: true });
        res.json({ exito: true });
    } catch (err) { res.status(500).json({ exito: false, error: err.message }); }
});

app.delete('/api/productos/:id', requiereAdmin, async (req, res) => {
    try { await Producto.findOneAndDelete({ id: req.params.id }); res.json({ exito: true }); }
    catch (err) { res.status(500).json({ exito: false, error: err.message }); }
});

// Rutas Reseñas
app.get('/api/resenas', async (req, res) => {
    try { res.json(await Reseña.find().sort({ _id: -1 })); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/resenas', async (req, res) => {
    try { await new Reseña(req.body).save(); res.json({ exito: true }); }
    catch (err) { res.status(500).json({ exito: false, error: err.message }); }
});

app.delete('/api/resenas/:id', requiereAdmin, async (req, res) => {
    try { await Reseña.findByIdAndDelete(req.params.id); res.json({ exito: true }); }
    catch (err) { res.status(500).json({ exito: false, error: err.message }); }
});

// Rutas Pedidos
app.get('/api/pedidos', requiereAdmin, async (req, res) => {
    try { res.json(await Pedido.find().sort({ folio: -1 })); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

app.post(['/api/pedidos', '/api/pedido'], async (req, res) => {
    try {
        const ultimoPedido = await Pedido.findOne().sort({ folio: -1 });
        const nuevoFolio = ultimoPedido && ultimoPedido.folio ? ultimoPedido.folio + 1 : 1001;
        const nuevoPedido = new Pedido({
            folio: req.body.folio || nuevoFolio,
            cliente: req.body.cliente,
            productos: req.body.productos,
            total: req.body.total,
            metodoPago: req.body.metodoPago,
            estado: req.body.estado || 'Pendiente'
        });
        const guardado = await nuevoPedido.save();
        res.status(201).json({ exito: true, folio: guardado.folio, pedido: guardado });
    } catch (err) { res.status(500).json({ exito: false, error: err.message }); }
});

app.put('/api/pedidos/:folio', requiereAdmin, async (req, res) => {
    try { await Pedido.findOneAndUpdate({ folio: req.params.folio }, { estado: req.body.estado }, { new: true }); res.json({ exito: true }); }
    catch (err) { res.status(500).json({ exito: false, error: err.message }); }
});

app.delete('/api/pedidos/:folio', requiereAdmin, async (req, res) => {
    try { await Pedido.findOneAndDelete({ folio: req.params.folio }); res.json({ exito: true }); }
    catch (err) { res.status(500).json({ exito: false, error: err.message }); }
});

// Rastreo Inteligente
app.get('/api/rastreo', async (req, res) => {
    try {
        const q = req.query.q;
        if (!q) return res.json([]);
        const numQ = Number(q);
        const condiciones = [
            { 'cliente.telefono': new RegExp(q, 'i') },
            { 'cliente.nombre': new RegExp(q, 'i') }
        ];
        if (!isNaN(numQ)) condiciones.push({ folio: numQ });
        res.json(await Pedido.find({ $or: condiciones }));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Motor IA Propio Kromantra (100% local, sin APIs externas)
app.post('/api/chat', motorIA.chatAvanzado);
app.get('/api/agent/panel', requiereAdmin, motorIA.obtenerPanel);
app.post('/api/agent/feedback', requiereAdmin, motorIA.registrarFeedback);
app.post('/api/agent/consolidar', requiereAdmin, async (req, res) => res.json(await motorIA.consolidarAprendizaje()));
app.post('/api/agent/rollback', requiereAdmin, motorIA.rollbackLexico);

// Servir tienda pública desde la raíz (sin exponer archivos internos)
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

app.use(express.static(path.join(__dirname), {
    index: false
}));

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => console.log(`Servidor en puerto ${PORT}`));
