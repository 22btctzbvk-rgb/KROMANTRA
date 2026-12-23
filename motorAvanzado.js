// motorAvanzado.js — Motor conversacional propio Kromantra (Mongoose + 100% local)
const crypto = require('crypto');

const FUENTES_VALIDAS = ['Moderna', 'Elegante', 'Vintage', 'Cursiva'];
const MAX_MENSAJE_CHARS = 1200;

function normalizar(texto = '') {
  return String(texto)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizar(texto = '') {
  return normalizar(texto).split(' ').filter(t => t.length > 1);
}

function scoreBM25(queryTokens, docTokens, avgLen, k1 = 1.4, b = 0.75) {
  const tf = new Map();
  for (const tok of docTokens) tf.set(tok, (tf.get(tok) || 0) + 1);
  let score = 0;
  for (const q of queryTokens) {
    const f = tf.get(q) || 0;
    if (!f) continue;
    const denom = f + k1 * (1 - b + b * (docTokens.length / Math.max(avgLen, 1)));
    score += (f * (k1 + 1)) / denom;
  }
  return score;
}

function calcularRangoProducto(producto, cantidad) {
  const rangos = Array.isArray(producto.rangos) ? [...producto.rangos] : [];
  if (!rangos.length) {
    return { precioUnitario: 0, total: 0, esTexto: false, textoPrecio: '' };
  }
  rangos.sort((a, b) => (a.min || 0) - (b.min || 0));
  let elegido = rangos[0];
  for (const r of rangos) {
    if (cantidad >= (r.min || 1) && cantidad <= (r.max ?? 999999)) {
      elegido = r;
      break;
    }
    if (cantidad > (r.max ?? 999999)) elegido = r;
  }
  const esTexto = typeof elegido.precio === 'string' && Number.isNaN(Number(elegido.precio));
  const precioNum = esTexto ? 0 : Number(elegido.precio || 0);
  return {
    precioUnitario: precioNum,
    total: cantidad * precioNum,
    esTexto,
    textoPrecio: String(elegido.precio ?? '')
  };
}

function extraerFolioNumerico(texto = '') {
  const m = String(texto).match(/\b(?:folio\s*#?|#)?(\d{3,8})\b/i);
  return m ? Number(m[1]) : null;
}

function extraerTelefono(texto = '') {
  const digits = String(texto).replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : null;
}

function extraerNombre(texto = '') {
  const m = String(texto).match(/(?:me llamo|soy|a nombre de|cliente[:\s-]+)\s*([a-zA-ZÁÉÍÓÚÑáéíóúñ\s]{2,40})/i);
  if (!m) return null;
  return m[1].trim().replace(/\s+/g, ' ').slice(0, 50);
}

function extraerLineasMultiItem(texto, productos, lexicon) {
  const norm = normalizar(texto);
  const lineas = [];
  const regex = /(\d{1,4})\s*(?:piezas?|pzas?|unidades?|de)?\s*([a-z0-9\s-]{2,30})/g;
  let m;

  while ((m = regex.exec(norm)) !== null) {
    const cantidad = Number(m[1]);
    const frag = m[2].trim();
    if (!Number.isFinite(cantidad) || cantidad <= 0) continue;

    const prod = productos.find(p => {
      const aliases = [p.id, p.nombre, ...(lexicon.aliases?.[String(p.id)] || [])];
      return aliases.some(a => {
        const an = normalizar(a);
        return an && (frag.includes(an) || an.includes(frag));
      });
    });

    if (prod) lineas.push({ producto: prod, cantidad });
  }
  return lineas;
}

function evaluarIntencion(texto, knowledgeDocs, lexicon) {
  const norm = normalizar(texto);
  const tokens = tokenizar(texto);

  if (/(rastrear|estatus|estado|va mi pedido|folio)/.test(norm)) {
    return { intencion: 'rastreo', confianza: 0.98, faq: null };
  }
  if (/(reclamo|queja|mal hecho|devolucion|cobro doble|furioso|encargada|humano)/.test(norm)) {
    return { intencion: 'escalar', confianza: 0.95, faq: null };
  }
  if (/(transferencia|spei|clabe|deposito|efectivo|tarjeta|metodo de pago)/.test(norm)) {
    return { intencion: 'pago', confianza: 0.9, faq: null };
  }

  const avgLen = knowledgeDocs.reduce((acc, d) => acc + (d.tokens?.length || 4), 0) / Math.max(knowledgeDocs.length, 1);
  let mejor = { intencion: 'pedido', confianza: 0.55, faq: null };

  for (const doc of knowledgeDocs) {
    const s = scoreBM25(tokens, doc.tokens || tokenizar(doc.pregunta || ''), avgLen);
    if (s > 1.8 && s > mejor.confianza) {
      mejor = { intencion: doc.intencion || 'faq', confianza: Math.min(0.95, 0.5 + s * 0.1), faq: doc };
    }
  }

  if (/(mayoreo|precio|cuanto cuesta|cotiz|descuento)/.test(norm) || (lexicon.cotizarTokens || []).some(t => tokens.includes(t))) {
    return { intencion: 'cotizar', confianza: 0.88, faq: null };
  }

  return mejor;
}

function siguienteHueco(draft) {
  if (!draft.items.length) return '¿Qué productos de Kromantra te gustaría cotizar o personalizar y cuántas piezas necesitas?';
  const sinGrabado = draft.items.find(i => !i.textoGrabado);
  if (sinGrabado) return `¿Qué texto o nombre quieres grabar en ${sinGrabado.nombre}? (máx. 30 caracteres).`;
  const sinFuente = draft.items.find(i => !i.tipografia);
  if (sinFuente) return `¿Qué tipografía prefieres para ${sinFuente.nombre}: ${FUENTES_VALIDAS.join(', ')}?`;
  if (!draft.cliente.nombre || !draft.cliente.telefono) return '¿A qué nombre y teléfono (10 dígitos) registramos el folio?';
  if (!draft.metodoPago) return '¿Prefieres pagar en Efectivo / Al Recoger o por Tarjeta / Transferencia?';
  return 'LISTO';
}

function crearControladoresMongoose({ mongoose, Pedido, Producto }) {
  const db = () => mongoose.connection.db;
  const sessions = () => db().collection('agent_sessions');
  const knowledgeCol = () => db().collection('agent_knowledge');
  const feedbackCol = () => db().collection('agent_feedback');
  const eventsCol = () => db().collection('agent_events');

  async function ensureAgentIndexes() {
    if (mongoose.connection.readyState !== 1) return;
    await Promise.all([
      sessions().createIndex({ sessionId: 1 }, { unique: true }),
      sessions().createIndex({ estado: 1, updatedAt: -1 }),
      eventsCol().createIndex({ at: -1 }),
      knowledgeCol().createIndex({ tipo: 1, version: -1 }),
      feedbackCol().createIndex({ aprobado: 1, consolidado: 1 })
    ]);
  }

  async function cargarLexicoActivo() {
    const doc = await knowledgeCol().findOne({ tipo: 'lexicon_activo' });
    return doc || { version: 0, aliases: {}, cotizarTokens: ['mayoreo', 'lote'] };
  }

  async function guardarSnapshotLexico(lexiconActual) {
    const version = lexiconActual?.version ?? 0;
    await knowledgeCol().updateOne(
      { tipo: 'lexicon_snapshot', version },
      {
        $set: {
          tipo: 'lexicon_snapshot',
          version,
          aliases: lexiconActual?.aliases || {},
          cotizarTokens: lexiconActual?.cotizarTokens || ['mayoreo', 'lote'],
          guardadoEn: new Date()
        }
      },
      { upsert: true }
    );
  }

  async function chatAvanzado(req, res) {
    const body = req.body || {};
    const confirmar = Boolean(body.confirmar);
    const rawMensaje = typeof body.mensaje === 'string' ? body.mensaje : '';

    if (rawMensaje.length > MAX_MENSAJE_CHARS) {
      return res.status(400).json({ error: `El mensaje excede ${MAX_MENSAJE_CHARS} caracteres.` });
    }

    const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim()
      ? body.sessionId.trim().slice(0, 80)
      : crypto.randomUUID();
    const texto = rawMensaje.trim();
    const norm = normalizar(texto);

    let session = await sessions().findOne({ sessionId }) || {
      sessionId,
      estado: 'abierta',
      escalado: false,
      cambios: 0,
      draft: {
        items: [],
        cliente: { nombre: null, telefono: null, direccion: 'Asistente IA / Recoger' },
        metodoPago: null
      },
      historial: []
    };

    const [productos, knowledgeDocs, lexicon] = await Promise.all([
      Producto.find().lean(),
      knowledgeCol().find({ tipo: 'faq_aprobada', activo: true }).toArray(),
      cargarLexicoActivo()
    ]);

    const { intencion, confianza, faq } = evaluarIntencion(texto, knowledgeDocs, lexicon);

    if (intencion === 'rastreo' && !confirmar) {
      const folio = extraerFolioNumerico(texto);
      const tel = extraerTelefono(texto);
      let respuesta = 'Comparte tu folio numérico (ej. 1001) o teléfono para consultar tu pedido.';
      if (folio || tel) {
        const filtro = folio ? { folio } : { 'cliente.telefono': new RegExp(tel, 'i') };
        const pedidos = await Pedido.find(filtro).limit(3).lean();
        respuesta = pedidos.length
          ? pedidos.map(p => `Folio #${p.folio}: estado "${p.estado}" · Total $${Number(p.total || 0).toFixed(2)}.`).join(' ')
          : 'No encontré pedidos con ese folio o teléfono.';
      }
      await eventsCol().insertOne({ sessionId, intencion, confianza, escalado: false, at: new Date() });
      return res.json({ sessionId, intencion, confianza, draft: session.draft, respuesta });
    }

    if (/(quita|elimina|borra|cancela)/.test(norm)) {
      const antes = session.draft.items.length;
      session.draft.items = session.draft.items.filter(i => !norm.includes(normalizar(i.nombre)));
      if (session.draft.items.length !== antes) session.cambios += 1;
    }

    const lineas = extraerLineasMultiItem(texto, productos, lexicon);
    const avisos = [];

    for (const { producto, cantidad } of lineas) {
      const stockDisp = Number(producto.stock ?? 0);
      if (stockDisp > 0 && cantidad > stockDisp) {
        avisos.push(`Solo hay ${stockDisp} piezas disponibles de ${producto.nombre}; ajusta la cantidad.`);
        continue;
      }
      const calc = calcularRangoProducto(producto, cantidad);
      const idx = session.draft.items.findIndex(i => String(i.productoId) === String(producto.id));
      const item = {
        productoId: producto.id,
        nombre: producto.nombre,
        cantidad,
        precioUnitario: calc.precioUnitario,
        total: calc.total,
        esTextoPrecio: calc.esTexto,
        textoPrecio: calc.textoPrecio,
        textoGrabado: idx >= 0 ? session.draft.items[idx].textoGrabado : null,
        tipografia: idx >= 0 ? session.draft.items[idx].tipografia : null
      };
      if (idx >= 0) {
        session.draft.items[idx] = item;
        session.cambios += 1;
      } else {
        session.draft.items.push(item);
      }
    }

    const fuente = FUENTES_VALIDAS.find(f => norm.includes(normalizar(f)));
    if (fuente) {
      session.draft.items.forEach(i => {
        if (!i.tipografia || /cambia|mejor|fuente/.test(norm)) i.tipografia = fuente;
      });
    }

    const grab = texto.match(/(?:grabar|texto|dice|nombre)\s*[:\-]?\s*["']?([^"'\n]{1,60})["']?/i);
    if (grab) {
      const target = session.draft.items.find(i => !i.textoGrabado) || session.draft.items[0];
      if (target) target.textoGrabado = grab[1].trim().slice(0, 30);
    }

    const nombreExtraido = extraerNombre(texto);
    if (nombreExtraido) session.draft.cliente.nombre = nombreExtraido;
    const tel = extraerTelefono(texto);
    if (tel) session.draft.cliente.telefono = tel;

    if (/transferencia|spei|clabe|deposito|tarjeta/.test(norm)) session.draft.metodoPago = 'Tarjeta / Transferencia';
    if (/efectivo|recoger/.test(norm)) session.draft.metodoPago = 'Efectivo / Al Recoger';

    if (intencion === 'escalar') {
      session.escalado = true;
      session.estado = 'requiere_atencion';
    }

    const hueco = siguienteHueco(session.draft);
    let respuesta = '';
    let folioCreado = null;

    if (confirmar && hueco === 'LISTO') {
      const ultimoPedido = await Pedido.findOne().sort({ folio: -1 }).lean();
      folioCreado = ultimoPedido && ultimoPedido.folio ? Number(ultimoPedido.folio) + 1 : 1001;

      const productosPedido = [];
      let totalGeneral = 0;

      for (const item of session.draft.items) {
        const prodFresca = await Producto.findOne({ id: item.productoId }).lean();
        const calc = prodFresca ? calcularRangoProducto(prodFresca, item.cantidad) : item;
        totalGeneral += Number(calc.total || 0);
        productosPedido.push({
          id: item.productoId,
          nombre: item.nombre,
          cantidad: item.cantidad,
          precioUnitario: calc.precioUnitario,
          total: calc.total,
          esTextoPrecio: calc.esTexto,
          textoPrecio: calc.textoPrecio,
          personalizacion: `Texto: "${item.textoGrabado}" (${item.tipografia}). [Motor IA Kromantra]`
        });

        if (prodFresca && typeof prodFresca.stock === 'number' && prodFresca.stock >= item.cantidad) {
          await Producto.updateOne({ id: item.productoId }, { $inc: { stock: -item.cantidad } });
        }
      }

      const nuevoPedido = new Pedido({
        folio: folioCreado,
        cliente: session.draft.cliente,
        productos: productosPedido,
        total: totalGeneral,
        metodoPago: session.draft.metodoPago,
        estado: 'Pendiente'
      });
      await nuevoPedido.save();

      session.estado = 'confirmado';
      respuesta = `Listo, registré tu pedido con folio #${folioCreado} por $${totalGeneral.toFixed(2)}.`;
    } else if (intencion === 'escalar') {
      respuesta = 'Pasé tu caso a "Requiere atención" en el panel de administración con el borrador guardado.';
    } else if (faq && !session.draft.items.length) {
      respuesta = `${faq.respuesta} Si quieres armar tu orden, dime qué producto y cuántas piezas buscas.`;
    } else if (hueco === 'LISTO') {
      const total = session.draft.items.reduce((s, i) => s + Number(i.total || 0), 0);
      const resumen = session.draft.items
        .map(i => `${i.cantidad}x ${i.nombre} ("${i.textoGrabado}", ${i.tipografia})`)
        .join(' + ');
      respuesta = `${avisos.join(' ')} Resumen: ${resumen}. Total: $${total.toFixed(2)} (${session.draft.metodoPago}). Confirma para generar folio.`.trim();
    } else {
      respuesta = `${avisos.join(' ')} ${hueco}`.trim();
    }

    session.historial = [
      ...session.historial,
      ...(texto ? [{ role: 'user', text: texto }] : []),
      { role: 'assistant', text: respuesta }
    ].slice(-24);
    session.updatedAt = new Date();

    await Promise.all([
      sessions().updateOne({ sessionId }, { $set: session }, { upsert: true }),
      eventsCol().insertOne({ sessionId, intencion, confianza, escalado: session.escalado, at: new Date() })
    ]);

    return res.json({ sessionId, folio: folioCreado, intencion, confianza, draft: session.draft, respuesta });
  }

  async function registrarFeedback(req, res) {
    const { sessionId, textoCliente, correccion, productoId, intencion = 'pedido', respuestaAprobada = null } = req.body || {};
    if (!textoCliente || typeof textoCliente !== 'string') {
      return res.status(400).json({ error: 'textoCliente es obligatorio.' });
    }
    await feedbackCol().insertOne({
      sessionId: sessionId || null,
      textoCliente: textoCliente.trim().slice(0, 500),
      tokens: tokenizar(textoCliente),
      correccion: correccion || {},
      productoId: productoId || null,
      intencion: String(intencion).slice(0, 30),
      respuestaAprobada: respuestaAprobada ? String(respuestaAprobada).trim().slice(0, 600) : null,
      aprobado: true,
      consolidado: false,
      creadoEn: new Date()
    });
    return res.json({ ok: true });
  }

  async function consolidarAprendizaje() {
    const pendientes = await feedbackCol().find({ aprobado: true, consolidado: { $ne: true } }).toArray();
    if (!pendientes.length) return { actualizados: 0 };

    const actual = await cargarLexicoActivo();
    await guardarSnapshotLexico(actual);

    const nuevaVersion = (actual.version || 0) + 1;
    const aliases = { ...(actual.aliases || {}) };
    const ids = [];

    for (const fb of pendientes) {
      ids.push(fb._id);
      if (fb.productoId && fb.textoCliente) {
        const key = String(fb.productoId);
        const set = new Set([...(aliases[key] || []), ...(fb.tokens || []).filter(t => t.length > 3).slice(0, 4)]);
        aliases[key] = [...set];
      }
      if (fb.respuestaAprobada && fb.textoCliente) {
        await knowledgeCol().insertOne({
          tipo: 'faq_aprobada',
          intencion: fb.intencion,
          pregunta: fb.textoCliente,
          tokens: fb.tokens || tokenizar(fb.textoCliente),
          respuesta: fb.respuestaAprobada,
          versionLexico: nuevaVersion,
          activo: true
        });
      }
    }

    await knowledgeCol().updateOne(
      { tipo: 'lexicon_activo' },
      {
        $set: {
          tipo: 'lexicon_activo',
          version: nuevaVersion,
          aliases,
          cotizarTokens: actual.cotizarTokens || ['mayoreo', 'lote'],
          actualizadoEn: new Date()
        }
      },
      { upsert: true }
    );
    await feedbackCol().updateMany({ _id: { $in: ids } }, { $set: { consolidado: true, versionLexico: nuevaVersion } });
    return { actualizados: pendientes.length, version: nuevaVersion };
  }

  async function obtenerPanel(req, res) {
    const [escalados, eventos, lexicon] = await Promise.all([
      sessions().find({ estado: 'requiere_atencion' }).sort({ updatedAt: -1 }).limit(30).toArray(),
      eventsCol().find({}).sort({ at: -1 }).limit(200).toArray(),
      knowledgeCol().findOne({ tipo: 'lexicon_activo' })
    ]);

    const totalEventos = eventos.length;
    const escaladosCount = eventos.filter(e => e.escalado).length;
    const sinMatchCount = eventos.filter(e => (e.confianza || 0) < 0.6).length;

    return res.json({
      versionLexico: lexicon ? lexicon.version : 0,
      metricas: {
        totalEventos,
        tasaEscalamiento: totalEventos ? Number(((escaladosCount / totalEventos) * 100).toFixed(1)) : 0,
        tasaBajaConfianza: totalEventos ? Number(((sinMatchCount / totalEventos) * 100).toFixed(1)) : 0
      },
      escalados
    });
  }

  async function rollbackLexico(req, res) {
    const targetVersion = Number(req.body?.version);
    if (!Number.isFinite(targetVersion) || targetVersion < 0) {
      return res.status(400).json({ error: 'Versión inválida' });
    }
    const historico = await knowledgeCol().findOne({ tipo: 'lexicon_snapshot', version: targetVersion });
    if (!historico) {
      return res.status(404).json({ error: 'Snapshot de versión no encontrado' });
    }
    await knowledgeCol().updateOne(
      { tipo: 'lexicon_activo' },
      {
        $set: {
          tipo: 'lexicon_activo',
          version: historico.version,
          aliases: historico.aliases || {},
          cotizarTokens: historico.cotizarTokens || ['mayoreo', 'lote'],
          restauradoEn: new Date()
        }
      },
      { upsert: true }
    );
    return res.json({ ok: true, versionActiva: historico.version });
  }

  return {
    ensureAgentIndexes,
    chatAvanzado,
    registrarFeedback,
    consolidarAprendizaje,
    obtenerPanel,
    rollbackLexico
  };
}

module.exports = { crearControladoresMongoose };
