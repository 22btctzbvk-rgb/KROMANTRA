// motorAvanzado.js — Motor conversacional propio Kromantra (Mongoose + 100% local)
const crypto = require('crypto');

const FUENTES_VALIDAS = ['Moderna', 'Elegante', 'Vintage', 'Cursiva'];
const MAX_MENSAJE_CHARS = 1200;

const TEMAS_PERMITIDOS = new Set([
  'default',
  'laser',
  'sublimado',
  'mayoreo',
  'temporada',
  'contraste'
]);

const DENSIDADES_PERMITIDAS = new Set(['normal', 'compacta', 'enfoque']);

const SINONIMOS_BASE = {
  taza: ['tazas', 'tarro', 'mug', 'sublimacion'],
  termo: ['termos', 'cilindro', 'cantimplora'],
  vaso: ['vasos', 'cubero', 'cuberos'],
  tequilero: ['tequileros', 'caballito', 'shot'],
  mayoreo: ['volumen', 'lote', 'evento', 'corporativo', 'cantidad'],
  rastreo: ['estatus', 'estado', 'seguimiento', 'folio', 'envio'],
  recompra: ['repetir', 'otra vez', 'igual', 'mismo pedido']
};

const STOPWORDS_ALIAS = new Set([
  'termo', 'termos', 'vaso', 'vasos', 'taza', 'tazas', 'tequilero', 'tequileros',
  'pieza', 'piezas', 'pza', 'pzas', 'unidad', 'unidades', 'grabar', 'texto', 'nombre',
  'mayoreo', 'precio', 'precios', 'cotizar', 'pedido', 'quiero', 'para', 'con', 'sin'
]);

const TOKENS_NO_ALIAS = new Set([
  ...STOPWORDS_ALIAS,
  'combo', 'combos', 'paquete', 'kit', 'ambos', 'todos', 'todas',
  'igual', 'mismo', 'folio', 'total', 'cuesta'
]);

function normalizar(texto = '') {
  return String(texto)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/(.)\1{2,}/g, '$1$1')
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function singularizarToken(tok = '') {
  if (tok.endsWith('es') && tok.length > 4) return tok.slice(0, -2);
  if (tok.endsWith('s') && tok.length > 3) return tok.slice(0, -1);
  return tok;
}

function limpiarAliasProducto(aliases = []) {
  return [...new Set(
    (aliases || [])
      .map(a => singularizarToken(normalizar(a)))
      .filter(a => a && a.length >= 3 && !TOKENS_NO_ALIAS.has(a))
  )].slice(0, 12);
}

function trigramas(str = '') {
  const s = `  ${normalizar(str)}  `;
  const set = new Set();
  for (let i = 0; i < s.length - 2; i++) set.add(s.slice(i, i + 3));
  return set;
}

function similitudTrigramas(a = '', b = '') {
  const ta = trigramas(a);
  const tb = trigramas(b);
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return (2 * inter) / (ta.size + tb.size);
}

function expandirTokens(tokens = [], lexiconAliases = {}) {
  const set = new Set(tokens);
  for (const t of tokens) {
    const sing = singularizarToken(t);
    set.add(sing);
    for (const [clave, lista] of Object.entries(SINONIMOS_BASE)) {
      if (t === clave || sing === clave || lista.includes(t) || lista.includes(sing)) {
        set.add(clave);
        lista.forEach(s => set.add(s));
      }
    }
    for (const [prodId, aliases] of Object.entries(lexiconAliases || {})) {
      const limpios = limpiarAliasProducto(aliases);
      if (limpios.some(na => na === t || singularizarToken(na) === sing)) {
        set.add(String(prodId));
      }
    }
  }
  return [...set];
}

function tokenizar(texto = '', lexiconAliases = {}) {
  const base = normalizar(texto).split(' ').filter(t => t.length > 1);
  return expandirTokens(base, lexiconAliases);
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
    return {
      precioUnitario: 0,
      precioBase: 0,
      ahorroUnitario: 0,
      total: 0,
      esTexto: false,
      textoPrecio: '',
      siguienteTramo: null,
      rangosOrdenados: []
    };
  }
  const ordenados = [...rangos].sort((a, b) => (a.min || 0) - (b.min || 0));
  const baseEsTexto = typeof ordenados[0].precio === 'string' && Number.isNaN(Number(ordenados[0].precio));
  const precioBase = baseEsTexto ? 0 : Number(ordenados[0].precio || 0);

  let elegido = ordenados[0];
  for (const r of ordenados) {
    if (cantidad >= (r.min || 1) && cantidad <= (r.max ?? 999999)) {
      elegido = r;
      break;
    }
    if (cantidad > (r.max ?? 999999)) elegido = r;
  }
  const siguienteTramo = ordenados.find(r => (r.min || 0) > cantidad) || null;
  const esTexto = typeof elegido.precio === 'string' && Number.isNaN(Number(elegido.precio));
  const precioNum = esTexto ? 0 : Number(elegido.precio || 0);
  const ahorroUnitario = !esTexto && precioBase > precioNum ? precioBase - precioNum : 0;

  return {
    precioUnitario: precioNum,
    precioBase,
    ahorroUnitario,
    total: cantidad * precioNum,
    esTexto,
    textoPrecio: String(elegido.precio ?? ''),
    siguienteTramo,
    rangosOrdenados: ordenados
  };
}

function sincronizarTotalesDraft(draft, productos) {
  if (!draft || !Array.isArray(draft.items)) return;
  for (const item of draft.items) {
    const prod = productos.find(p => String(p.id) === String(item.productoId));
    if (!prod) continue;
    const calc = calcularRangoProducto(prod, Number(item.cantidad || 1));
    item.precioUnitario = calc.precioUnitario;
    item.total = calc.total;
    item.esTextoPrecio = calc.esTexto;
    item.textoPrecio = calc.textoPrecio;
    if (!item.material) item.material = prod.material || prod.categoria || null;
  }
}

function fusionarItemsSinResiduos(draft, productos) {
  const mapa = new Map();
  for (const item of (draft.items || [])) {
    const prod = productos.find(
      p => String(p.id) === String(item.productoId) || normalizar(p.nombre) === normalizar(item.nombre)
    );
    const clave = prod ? String(prod.id) : `raw:${normalizar(item.nombre || item.productoId)}`;
    const cantidad = Math.max(1, Number(item.cantidad || 1));

    if (!mapa.has(clave)) {
      mapa.set(clave, {
        ...item,
        productoId: prod ? prod.id : item.productoId,
        nombre: prod ? prod.nombre : item.nombre,
        cantidad
      });
    } else {
      const prev = mapa.get(clave);
      prev.cantidad = Math.max(prev.cantidad, cantidad);
      prev.textoGrabado = prev.textoGrabado || item.textoGrabado || null;
      prev.tipografia = prev.tipografia || item.tipografia || null;
      prev.material = prev.material || item.material || null;
    }
  }
  draft.items = [...mapa.values()];
  sincronizarTotalesDraft(draft, productos);
}

function normalizarAlcanceGrabado(textoNorm = '') {
  return /^(ambos|ambos productos|todos|todas|igual|el mismo|mismo texto|mismo diseno|mismo diseño|lo mismo)$/i.test(
    textoNorm.trim()
  );
}

function construirDesgloseInteligente(draft, productos) {
  let suma = 0;
  let hayPrecioTexto = false;
  const lineas = (draft.items || []).map(i => {
    const prod = productos.find(p => String(p.id) === String(i.productoId));
    const calc = prod ? calcularRangoProducto(prod, Number(i.cantidad || 1)) : null;
    const unit = calc ? calc.precioUnitario : Number(i.precioUnitario || 0);
    const subtotal = calc ? calc.total : Number(i.total || 0);
    const esTexto = calc ? calc.esTexto : Boolean(i.esTextoPrecio);
    const textoPrecio = calc ? calc.textoPrecio : (i.textoPrecio || '');
    const grabTxt = i.textoGrabado ? ` · Grabado: "${i.textoGrabado}"` : '';

    if (esTexto) {
      hayPrecioTexto = true;
      return `• ${i.cantidad}x ${i.nombre}: ${textoPrecio}${grabTxt}`;
    }
    suma += subtotal;
    return `• ${i.cantidad}x ${i.nombre}: $${subtotal.toFixed(2)} ($${unit} c/u)${grabTxt}`;
  });

  const totalTxt = hayPrecioTexto
    ? `Subtotal numérico: $${suma.toFixed(2)} (incluye ítems por cotizar)`
    : `Total estimado: $${suma.toFixed(2)}`;

  return `${lineas.join('\n')}\n${totalTxt}`;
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

function extraerCantidadSuelta(norm = '') {
  const m = norm.match(/\b(\d{1,4})\s*(?:piezas?|pzas?|unidades?|u|und|c\/u)?\b/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function extraerPresupuesto(norm = '') {
  const m = norm.match(/(?:presupuesto|tengo|maximo|tope|hasta)\s*(?:de)?\s*\$?\s*(\d{2,6})/);
  return m ? Number(m[1]) : null;
}

function extraerMaterialesDisponibles(config, contextoPagina, producto) {
  const pool = [];
  const pushItem = (val) => {
    const clean = String(val || '').trim();
    if (clean) pool.push(clean);
  };

  if (producto?.material) pushItem(producto.material);
  if (producto?.categoria) pushItem(producto.categoria);

  for (const m of (contextoPagina?.estudio?.materiales || contextoPagina?.materiales || [])) {
    pushItem(m?.titulo);
  }
  for (const m of (config?.materiales || [])) {
    pushItem(m?.titulo);
  }

  const vistos = new Set();
  return pool.filter(item => {
    const key = normalizar(item);
    if (!key || vistos.has(key)) return false;
    vistos.add(key);
    return true;
  });
}

function detectarMaterialDesdePagina(textoNorm, opcionesMateriales = [], producto = null) {
  for (const mat of opcionesMateriales) {
    const matNorm = normalizar(mat);
    if (matNorm && textoNorm.includes(matNorm)) return mat;
  }
  if (producto?.material) return String(producto.material).trim();
  if (producto?.categoria) return String(producto.categoria).trim();
  return null;
}

function esPreguntaLibre(texto = '', norm = '') {
  const t = String(texto).trim();
  const tieneSigno = /[?¿]/.test(t);
  const empiezaInterrogativo = /^(que|qué|como|cómo|cuando|cuándo|donde|dónde|cual|cuál|cuales|cuáles|por que|porque|cuanto|cuánto|se puede|puedo|aceptan|manejan|tienen|hacen)\b/i.test(norm);
  return tieneSigno || empiezaInterrogativo;
}

function puntuarProducto(fragmento, producto, lexicon) {
  const norm = normalizar(fragmento);
  if (!norm) return 0;

  const rawTokens = norm.split(' ').filter(t => t.length > 1);
  const expandedTokens = expandirTokens(rawTokens, {});

  const nombreNorm = normalizar(producto.nombre || '');
  const idNorm = normalizar(producto.id || '');
  const catNorm = normalizar(producto.categoria || '');

  const nombreTokens = nombreNorm.split(' ').filter(t => t.length > 1).map(singularizarToken);
  const catTokens = catNorm.split(' ').filter(t => t.length > 1).map(singularizarToken);

  let scoreCatalogo = 0;

  if (nombreNorm && (norm === nombreNorm || norm.includes(nombreNorm) || nombreNorm.includes(norm))) {
    scoreCatalogo = Math.max(scoreCatalogo, 1.25);
  }
  if (idNorm && (norm === idNorm || norm.includes(idNorm))) {
    scoreCatalogo = Math.max(scoreCatalogo, 1.2);
  }

  for (const tok of expandedTokens) {
    const sTok = singularizarToken(tok);
    if (nombreTokens.includes(sTok)) scoreCatalogo = Math.max(scoreCatalogo, 1.05);
    else if (nombreNorm.includes(sTok) && sTok.length >= 4) scoreCatalogo = Math.max(scoreCatalogo, 0.92);
    else if (catTokens.includes(sTok)) scoreCatalogo = Math.max(scoreCatalogo, 0.55);
  }

  if (nombreNorm) {
    const triNombre = similitudTrigramas(norm, nombreNorm);
    if (triNombre >= 0.65) scoreCatalogo = Math.max(scoreCatalogo, triNombre * 0.95);
  }

  if (scoreCatalogo >= 0.85) return scoreCatalogo;

  const aliases = limpiarAliasProducto(lexicon?.aliases?.[String(producto.id)] || []);
  let scoreAlias = 0;
  for (const alias of aliases) {
    if (norm.includes(alias)) scoreAlias = Math.max(scoreAlias, 0.72);
    const tri = similitudTrigramas(norm, alias);
    if (tri >= 0.78) scoreAlias = Math.max(scoreAlias, tri * 0.75);
  }

  return Math.max(scoreCatalogo, scoreAlias);
}

function buscarProductoPorTexto(texto, productos, lexicon) {
  let mejor = null;
  let mejorScore = 0;

  for (const p of productos) {
    const score = puntuarProducto(texto, p, lexicon);
    if (score > mejorScore) {
      mejorScore = score;
      mejor = p;
    }
  }

  return mejorScore >= 0.55 ? mejor : null;
}

function extraerLineasMultiItem(texto, productos, lexicon) {
  const norm = normalizar(texto);
  const lineas = [];
  const regex = /(\d{1,4})\s*(?:piezas?|pzas?|unidades?|de)?\s*([a-z0-9\s-]{2,35})/g;
  let m;

  while ((m = regex.exec(norm)) !== null) {
    const cantidad = Number(m[1]);
    const frag = m[2].trim();
    if (!Number.isFinite(cantidad) || cantidad <= 0) continue;

    let mejorProd = null;
    let mejorScore = 0;
    for (const p of productos) {
      const score = puntuarProducto(frag, p, lexicon);
      if (score > mejorScore) {
        mejorScore = score;
        mejorProd = p;
      }
    }

    if (mejorProd && mejorScore >= 0.55) {
      lineas.push({ producto: mejorProd, cantidad });
    }
  }
  return lineas;
}

function evaluarIntencion(texto, knowledgeDocs, lexicon) {
  const norm = normalizar(texto);
  const tokens = tokenizar(texto, lexicon.aliases);

  if (/(rastrear|estatus|estado|va mi pedido|folio|seguimiento)/.test(norm)) {
    return { intencion: 'rastreo', confianza: 0.98, faq: null };
  }
  if (/(reclamo|queja|mal hecho|devolucion|cobro doble|furioso|encargada|humano)/.test(norm)) {
    return { intencion: 'escalar', confianza: 0.95, faq: null };
  }
  if (/(comparar|vs|diferencia entre|cual conviene)/.test(norm)) {
    return { intencion: 'comparar', confianza: 0.9, faq: null };
  }
  if (/(combo|paquete|kit|presupuesto|tengo\s+\$?\d+)/.test(norm)) {
    return { intencion: 'combo', confianza: 0.89, faq: null };
  }
  if (/(repetir|recompra|mismo pedido|otra vez)/.test(norm)) {
    return { intencion: 'recompra', confianza: 0.9, faq: null };
  }
  if (/(resena|opiniones|calificacion|confiable|recomiendan)/.test(norm)) {
    return { intencion: 'resenas', confianza: 0.88, faq: null };
  }
  if (/(transferencia|spei|clabe|deposito|tarjeta|metodo de pago|metodos de pago|banco)/.test(norm)) {
    return { intencion: 'pago', confianza: 0.94, faq: null };
  }
  if (/(horario|abren|cierran|atienden|ubicacion|donde estan)/.test(norm)) {
    return { intencion: 'horarios', confianza: 0.94, faq: null };
  }
  if (/(tardan|tiempo|tiempos|elaboracion|entrega|envio|demora)/.test(norm)) {
    return { intencion: 'tiempos', confianza: 0.94, faq: null };
  }
  if (/(mayoreo|precio|cuanto cuesta|cotiz|descuento|stock|disponible)/.test(norm) || (lexicon.cotizarTokens || []).some(t => tokens.includes(t))) {
    return { intencion: 'cotizar', confianza: 0.9, faq: null };
  }

  const avgLen = knowledgeDocs.reduce((acc, d) => acc + (d.tokens?.length || 4), 0) / Math.max(knowledgeDocs.length, 1);
  let mejor = { intencion: 'pedido', confianza: 0.65, faq: null };

  for (const doc of knowledgeDocs) {
    const s = scoreBM25(tokens, doc.tokens || tokenizar(doc.pregunta || ''), avgLen);
    const tri = similitudTrigramas(norm, doc.pregunta || '');
    const combinado = Math.max(s * 0.25, tri);
    if (s > 1.3 && combinado > mejor.confianza) {
      mejor = { intencion: doc.intencion || 'faq', confianza: Math.min(0.95, 0.55 + combinado * 0.35), faq: doc };
    }
  }

  return mejor;
}

function responderDesdeEstudioPagina({ texto, norm, estudio, productos, lexicon }) {
  if (!estudio) return null;
  const docs = [];

  for (const sec of (estudio.secciones || [])) {
    const fragmentos = String(sec.texto || '')
      .split(/\s*\|\s*|(?<=[.!?])\s+/)
      .map(s => s.trim())
      .filter(Boolean);
    for (const frag of (fragmentos.length ? fragmentos : [sec.texto || ''])) {
      docs.push({
        titulo: sec.titulo || sec.id,
        cuerpo: frag,
        tokens: tokenizar(`${sec.titulo || ''} ${frag}`, lexicon?.aliases || {})
      });
    }
  }
  for (const p of (estudio.productos || productos || [])) {
    const rangosTxt = Array.isArray(p.rangos) ? p.rangos.join(', ') : '';
    const cuerpo = `Categoría: ${p.categoria || 'general'}. Stock: ${p.stock ?? 0}. Precios: ${rangosTxt}`;
    docs.push({
      titulo: p.nombre,
      cuerpo,
      tokens: tokenizar(`${p.nombre} ${cuerpo}`, lexicon?.aliases || {})
    });
  }
  if (!docs.length) return null;

  const qTokens = tokenizar(texto, lexicon?.aliases || {});
  const avgLen = docs.reduce((s, d) => s + d.tokens.length, 0) / docs.length;

  let mejor = null;
  let mejorScore = 0;
  for (const d of docs) {
    const bm25 = scoreBM25(qTokens, d.tokens, avgLen);
    const tri = similitudTrigramas(norm, `${d.titulo} ${d.cuerpo}`);
    const score = bm25 * 0.45 + tri * 1.6;
    if (score > mejorScore) {
      mejorScore = score;
      mejor = d;
    }
  }

  if (!mejor || mejorScore < 0.42) return null;
  return `${mejor.titulo}: ${mejor.cuerpo}`;
}

function construirRespuestaPregunta({ texto, norm, productos, config, contextoPagina, estudioActivo, knowledgeDocs, lexicon }) {
  const prodMatch = buscarProductoPorTexto(texto, productos, lexicon);
  const materiales = extraerMaterialesDisponibles(config, contextoPagina, prodMatch);

  if (/(material|materiales|grabado|sublimacion|laser|acero|ceramica|madera|acrilico|vidrio)/.test(norm)) {
    const lista = materiales.length
      ? materiales.map(m => `• ${m}`).join('\n')
      : '• Consulta la sección "Materiales y Precisión" en la tienda.';
    return prodMatch
      ? `Para ${prodMatch.nombre} (categoría: ${prodMatch.categoria || 'general'}), los materiales disponibles son:\n${lista}`
      : `Materiales disponibles según la tienda:\n${lista}`;
  }

  if (prodMatch && /(stock|disponible|hay|precio|cuesta|cuanto|rangos|mayoreo|maneja|tienen)/.test(norm)) {
    const rangosTxt = (prodMatch.rangos || [])
      .map(r => `${r.min}${r.max >= 9999 ? '+' : `-${r.max}`} pzas: ${typeof r.precio === 'number' ? `$${r.precio}` : r.precio}`)
      .join(' · ');
    return `${prodMatch.nombre} (${prodMatch.stock ?? 0} disp.) — ${rangosTxt || 'consulta precios en catálogo'}.`;
  }

  const respuestaEstudio = responderDesdeEstudioPagina({
    texto,
    norm,
    estudio: estudioActivo,
    productos,
    lexicon
  });
  if (respuestaEstudio) return respuestaEstudio;

  const tokens = tokenizar(texto, lexicon?.aliases || {});
  const avgLen = (knowledgeDocs || []).reduce((s, d) => s + (d.tokens?.length || 4), 0) / Math.max((knowledgeDocs || []).length, 1);
  let mejorFaq = null;
  let mejorScore = 0;
  for (const doc of (knowledgeDocs || [])) {
    const s = scoreBM25(tokens, doc.tokens || tokenizar(doc.pregunta || ''), avgLen);
    const tri = similitudTrigramas(norm, doc.pregunta || '');
    const score = Math.max(s * 0.25, tri);
    if (s > 1.0 && score > mejorScore) {
      mejorScore = score;
      mejorFaq = doc;
    }
  }
  if (mejorFaq?.respuesta) return mejorFaq.respuesta;

  const nombresCatalogo = (productos || []).slice(0, 6).map(p => p.nombre).join(', ');
  const partes = [];
  if (nombresCatalogo) partes.push(`Catálogo activo: ${nombresCatalogo}.`);
  if (config?.tiempoElaboracion) partes.push(`Elaboración: ${config.tiempoElaboracion}.`);
  if (config?.horarios) partes.push(`Horarios: ${config.horarios}.`);
  if (config?.banco) partes.push(`Pagos: ${config.banco} y Efectivo / Al Recoger.`);

  return partes.length
    ? `${partes.join(' ')}\nSi buscas algo puntual (stock, envío, material o diseño), dime cuál y te lo detallo.`
    : 'Puedo ayudarte con cotizaciones, stock, materiales, horarios, pagos o seguimiento de folio. ¿Qué duda tienes?';
}

function evaluarViabilidadDiseno(draft, productos, textoNorm) {
  const motivos = [];
  if (/(urgente|hoy mismo|para manana|express)/.test(textoNorm)) motivos.push('urgencia');
  for (const item of draft.items || []) {
    if (item.textoGrabado && item.textoGrabado !== 'Sin grabado' && item.textoGrabado.length > 26) {
      motivos.push('texto_largo');
    }
    const prod = productos.find(p => String(p.id) === String(item.productoId));
    if (prod && typeof prod.stock === 'number' && prod.stock > 0 && item.cantidad > prod.stock) {
      motivos.push('stock_insuficiente');
    }
  }
  return motivos;
}

function siguientePasoEstado(estado = '') {
  const e = normalizar(estado);
  if (e.includes('entreg')) return 'Pedido completado; si requieres factura o recompra, indícalo aquí.';
  if (e.includes('proceso')) return 'En taller: validación de grabado/sublimación y control de calidad.';
  return 'Pendiente: confirma comprobante o diseño para iniciar producción.';
}

function siguienteHueco(draft) {
  if (!draft.items.length) {
    return '¿Qué productos de Kromantra te gustaría cotizar o personalizar y cuántas piezas necesitas?';
  }
  const ultimoId = draft.contexto?.ultimoProductoId;
  const ultimoItem = draft.items.find(i => String(i.productoId) === String(ultimoId));

  const sinGrabado = (ultimoItem && !ultimoItem.textoGrabado)
    ? ultimoItem
    : draft.items.find(i => !i.textoGrabado);
  if (sinGrabado) {
    return `¿Qué texto quieres grabar en ${sinGrabado.nombre}? (máx. 30 caracteres, o escribe "sin grabado").`;
  }

  const sinFuente = (ultimoItem && !ultimoItem.tipografia)
    ? ultimoItem
    : draft.items.find(i => !i.tipografia);
  if (sinFuente) {
    return `¿Qué tipografía prefieres para ${sinFuente.nombre}: ${FUENTES_VALIDAS.join(', ')}?`;
  }

  if (!draft.cliente.nombre || !draft.cliente.telefono) {
    return '¿A qué nombre y teléfono (10 dígitos) registramos el folio?';
  }
  if (!draft.metodoPago) {
    return '¿Prefieres pagar en Efectivo / Al Recoger o por Tarjeta / Transferencia?';
  }
  return 'LISTO';
}

function resolverUI({ intencion, draft, escalado, productos, promoActiva, hueco }) {
  const items = draft?.items || [];
  const totalPiezas = items.reduce((s, i) => s + Number(i.cantidad || 0), 0);
  const ultimoId = draft?.contexto?.ultimoProductoId;
  const prodActivo = productos.find(p => String(p.id) === String(ultimoId)) || null;
  const catNorm = normalizar(prodActivo?.categoria || '');

  let tema = 'default';
  if (escalado || intencion === 'rastreo') tema = 'contraste';
  else if (promoActiva) tema = 'temporada';
  else if (totalPiezas >= 50 || intencion === 'cotizar' || intencion === 'combo') tema = 'mayoreo';
  else if (catNorm.includes('laser') || catNorm.includes('grabado')) tema = 'laser';
  else if (catNorm.includes('sublim')) tema = 'sublimado';

  if (!TEMAS_PERMITIDOS.has(tema)) tema = 'default';
  const densidadRaw = escalado || intencion === 'rastreo' ? 'enfoque' : 'normal';
  const densidad = DENSIDADES_PERMITIDAS.has(densidadRaw) ? densidadRaw : 'normal';
  const resaltarMayoreo = totalPiezas >= 25 || tema === 'mayoreo';

  let chips;
  if (intencion === 'rastreo') {
    chips = ['Consultar otro folio', 'Hablar con soporte'];
  } else if (hueco === 'LISTO') {
    chips = ['Confirmar pedido', 'Limpiar borrador'];
  } else if (items.some(i => !i.textoGrabado)) {
    chips = ['Sin grabado', 'Ver precios mayoreo', 'Tiempos de entrega', 'Limpiar borrador'];
  } else if (intencion === 'cotizar' || intencion === 'combo') {
    chips = ['Cotizar 50 pzas', 'Cotizar 100 pzas', 'Tiempos de entrega'];
  } else {
    chips = ['Ver precios mayoreo', 'Tiempos de entrega', 'Métodos de pago'];
  }

  return { tema, densidad, resaltarMayoreo, chips };
}

function crearControladoresMongoose({ mongoose, Pedido, Producto, Config, Resena }) {
  const db = () => mongoose.connection.db;
  const sessions = () => db().collection('agent_sessions');
  const knowledgeCol = () => db().collection('agent_knowledge');
  const feedbackCol = () => db().collection('agent_feedback');
  const eventsCol = () => db().collection('agent_events');
  const promosCol = () => db().collection('agent_promos');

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

  async function cargarConfigActiva() {
    try {
      if (Config && typeof Config.findOne === 'function') return await Config.findOne({}).lean();
      return await db().collection('configs').findOne({});
    } catch (_) {
      return null;
    }
  }

  async function cargarPromoVigente() {
    try {
      const ahora = new Date();
      return await promosCol().findOne({
        activa: true,
        $and: [
          { $or: [{ inicio: { $exists: false } }, { inicio: { $lte: ahora } }] },
          { $or: [{ fin: { $exists: false } }, { fin: { $gte: ahora } }] }
        ]
      });
    } catch (_) {
      return null;
    }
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

  async function persistirTurno({ sessionId, session, intencion, confianza, escalado, norm }) {
    session.updatedAt = new Date();
    await Promise.all([
      sessions().updateOne({ sessionId }, { $set: session }, { upsert: true }),
      eventsCol().insertOne({
        sessionId,
        intencion,
        confianza,
        escalado: Boolean(escalado),
        motivo: session.motivoEscalamiento || null,
        textoCorto: norm.slice(0, 80),
        at: new Date()
      })
    ]);
  }

  async function chatAvanzado(req, res) {
    const body = req.body || {};
    const confirmar = Boolean(body.confirmar);
    const contextoPagina = body.contextoPagina && typeof body.contextoPagina === 'object' ? body.contextoPagina : null;
    const rawMensaje = typeof body.mensaje === 'string' ? body.mensaje : '';

    if (rawMensaje.length > MAX_MENSAJE_CHARS) {
      return res.status(400).json({ error: `El mensaje excede ${MAX_MENSAJE_CHARS} caracteres.` });
    }

    const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim()
      ? body.sessionId.trim().slice(0, 80)
      : crypto.randomUUID();
    const texto = rawMensaje.trim();
    const norm = normalizar(texto);

    let session = (await sessions().findOne({ sessionId })) || {
      sessionId,
      estado: 'abierta',
      escalado: false,
      motivoEscalamiento: null,
      cambios: 0,
      draft: {
        items: [],
        cliente: { nombre: null, telefono: null, direccion: 'Asistente IA / Recoger' },
        metodoPago: null,
        preferencias: { fuente: null, entrega: null },
        contexto: { ultimoProductoId: null, ultimaCantidad: null, estudioPagina: null }
      },
      historial: []
    };
    session.draft.contexto = session.draft.contexto || { ultimoProductoId: null, ultimaCantidad: null, estudioPagina: null };
    session.draft.preferencias = session.draft.preferencias || { fuente: null, entrega: null };

    const estudioEntrante = contextoPagina?.estudio;
    if (estudioEntrante && Array.isArray(estudioEntrante.secciones)) {
      session.draft.contexto.estudioPagina = estudioEntrante;
    }
    const estudioActivo = session.draft.contexto.estudioPagina || contextoPagina?.estudio || null;

    const [productos, knowledgeDocs, lexicon, config, promoActiva] = await Promise.all([
      Producto.find().lean(),
      knowledgeCol().find({ tipo: 'faq_aprobada', activo: true }).toArray(),
      cargarLexicoActivo(),
      cargarConfigActiva(),
      cargarPromoVigente()
    ]);

    fusionarItemsSinResiduos(session.draft, productos);

    const { intencion, confianza, faq } = evaluarIntencion(texto, knowledgeDocs, lexicon);

    const responderRapido = async (respuesta, confianzaOverride = confianza, extra = {}) => {
      fusionarItemsSinResiduos(session.draft, productos);
      const huecoActual = siguienteHueco(session.draft);
      session.historial = [
        ...session.historial,
        ...(texto ? [{ role: 'user', text: texto }] : []),
        { role: 'assistant', text: respuesta }
      ].slice(-24);
      const ui = resolverUI({
        intencion,
        draft: session.draft,
        escalado: session.escalado,
        productos,
        promoActiva,
        hueco: huecoActual
      });
      await persistirTurno({
        sessionId,
        session,
        intencion,
        confianza: confianzaOverride,
        escalado: session.escalado,
        norm
      });
      return res.json({ sessionId, intencion, confianza: confianzaOverride, draft: session.draft, respuesta, ui, ...extra });
    };

    if (/(limpiar borrador|reiniciar pedido|nuevo pedido)/.test(norm)) {
      session.draft.items = [];
      session.draft.contexto = { ultimoProductoId: null, ultimaCantidad: null, estudioPagina: estudioActivo };
      session.estado = 'abierta';
      session.escalado = false;
      session.motivoEscalamiento = null;
      return responderRapido('Borrador limpio. ¿Qué producto y cuántas piezas quieres cotizar hoy?');
    }

    const esConsultaComboBorrador =
      /(cuanto cuesta|cuanto es|cuanto sale|total|ese combo|el combo|desglose|resumen)/i.test(norm) &&
      session.draft.items.length > 0 &&
      !confirmar;

    if (esConsultaComboBorrador) {
      const desglose = construirDesgloseInteligente(session.draft, productos);
      const huecoPendiente = siguienteHueco(session.draft);
      const cola = huecoPendiente !== 'LISTO' ? `\n\n${huecoPendiente}` : '\n\nYa puedes confirmar tu pedido.';
      return responderRapido(`${desglose}${cola}`, 0.94);
    }

    if (intencion === 'rastreo' && !confirmar) {
      const folio = extraerFolioNumerico(texto);
      const tel = extraerTelefono(texto);
      let respuesta = 'Comparte tu folio numérico (ej. 1001) o teléfono para consultar tu pedido.';
      if (folio || tel) {
        const filtro = folio ? { folio } : { 'cliente.telefono': new RegExp(tel, 'i') };
        const pedidos = await Pedido.find(filtro).limit(3).lean();
        respuesta = pedidos.length
          ? pedidos.map(p => {
              const t = String(p.cliente?.telefono || '');
              const mask = t.length >= 4 ? `••••${t.slice(-4)}` : 's/n';
              return `Folio #${p.folio} (${mask}): "${p.estado}" · $${Number(p.total || 0).toFixed(2)}. ${siguientePasoEstado(p.estado)}`;
            }).join(' ')
          : 'No encontré pedidos con ese folio o teléfono.';
      }
      return responderRapido(respuesta);
    }

    if (intencion === 'recompra') {
      const folio = extraerFolioNumerico(texto);
      const tel = extraerTelefono(texto) || session.draft.cliente.telefono;
      const filtro = folio ? { folio } : tel ? { 'cliente.telefono': new RegExp(tel, 'i') } : null;
      const previo = filtro ? await Pedido.findOne(filtro).sort({ _id: -1 }).lean() : null;
      if (previo && Array.isArray(previo.productos) && previo.productos.length) {
        session.draft.items = previo.productos.map(p => ({
          productoId: p.id,
          nombre: p.nombre,
          cantidad: Number(p.cantidad || 1),
          precioUnitario: Number(p.precioUnitario || p.precio || 0),
          total: Number(p.total || 0),
          esTextoPrecio: Boolean(p.esTextoPrecio),
          textoPrecio: p.textoPrecio || '',
          material: p.material || p.categoria || null,
          textoGrabado: null,
          tipografia: session.draft.preferencias.fuente || 'Moderna'
        }));
        fusionarItemsSinResiduos(session.draft, productos);
        session.draft.contexto.ultimoProductoId = session.draft.items[0]?.productoId || null;
        return responderRapido(
          `Recuperé el folio #${previo.folio} (${session.draft.items.map(i => `${i.cantidad}x ${i.nombre}`).join(', ')}). Confirma el texto de grabado para generar tu nueva orden.`
        );
      }
    }

    if (intencion === 'comparar' && productos.length >= 2) {
      const top = productos.slice(0, 3).map(p => {
        const r1 = calcularRangoProducto(p, 1);
        const r50 = calcularRangoProducto(p, 50);
        return `${p.nombre} (stock ${p.stock ?? 0}): 1 pza ${r1.esTexto ? r1.textoPrecio : `$${r1.precioUnitario}`} · 50 pzas ${r50.esTexto ? r50.textoPrecio : `$${r50.precioUnitario}`}`;
      });
      return responderRapido(`Comparativa: ${top.join(' | ')}.`);
    }

    const presupuesto = extraerPresupuesto(norm);
    if (intencion === 'combo' && presupuesto && productos.length) {
      const conStock = productos.filter(p => Number(p.stock ?? 0) > 0);
      const base = conStock[0] || productos[0];
      const rango = calcularRangoProducto(base, 1);
      const unit = rango.precioUnitario || 1;
      const cantSugerida = Math.max(1, Math.min(Number(base.stock || 50), Math.floor(presupuesto / unit)));
      const complemento = conStock.find(p => p.id !== base.id);
      const extraTxt = complemento ? ` También puedes combinar con ${complemento.nombre}.` : '';
      return responderRapido(
        `Con $${presupuesto} puedes armar ~${cantSugerida}x ${base.nombre} (${rango.esTexto ? rango.textoPrecio : `$${unit}`} c/u).${extraTxt}`
      );
    }

    if (intencion === 'resenas' && Resena) {
      const docs = await Resena.find({}).sort({ _id: -1 }).limit(10).lean().catch(() => []);
      const prom = docs.length
        ? (docs.reduce((s, d) => s + Number(d.estrellas || 5), 0) / docs.length).toFixed(1)
        : '5.0';
      return responderRapido(`Promedio de ${docs.length} reseñas recientes: ${prom}/5 ⭐.`);
    }

    if (/(quita|elimina|borra|cancela)/.test(norm)) {
      const antes = session.draft.items.length;
      session.draft.items = session.draft.items.filter(i => !norm.includes(normalizar(i.nombre)));
      if (session.draft.items.length !== antes) session.cambios += 1;
    }

    const lineas = extraerLineasMultiItem(texto, productos, lexicon);
    const avisos = [];
    let huboCambioProducto = false;

    for (const { producto, cantidad } of lineas) {
      const stockDisp = Number(producto.stock ?? 0);
      if (stockDisp > 0 && cantidad > stockDisp) {
        avisos.push(`Solo hay ${stockDisp} piezas disponibles de ${producto.nombre}; ajusta la cantidad.`);
        continue;
      }
      const calc = calcularRangoProducto(producto, cantidad);
      const idx = session.draft.items.findIndex(i => String(i.productoId) === String(producto.id));
      const opcionesMat = extraerMaterialesDisponibles(config, contextoPagina, producto);
      const matPrevio = idx >= 0 ? session.draft.items[idx].material : null;
      const matDetectado = detectarMaterialDesdePagina(norm, opcionesMat, producto) || matPrevio || null;

      const item = {
        productoId: producto.id,
        nombre: producto.nombre,
        cantidad,
        precioUnitario: calc.precioUnitario,
        total: calc.total,
        esTextoPrecio: calc.esTexto,
        textoPrecio: calc.textoPrecio,
        material: matDetectado,
        textoGrabado: idx >= 0 ? session.draft.items[idx].textoGrabado : null,
        tipografia: idx >= 0 ? session.draft.items[idx].tipografia : session.draft.preferencias.fuente || null
      };
      if (idx >= 0) {
        session.draft.items[idx] = item;
        session.cambios += 1;
      } else {
        session.draft.items.push(item);
      }
      huboCambioProducto = true;
      if (calc.ahorroUnitario > 0) avisos.push(`Ahorro de $${calc.ahorroUnitario}/u en ${producto.nombre}.`);
      if (calc.siguienteTramo) {
        const precioTramo = typeof calc.siguienteTramo.precio === 'number'
          ? `$${calc.siguienteTramo.precio}`
          : calc.siguienteTramo.precio;
        avisos.push(`Siguiente tramo en ${producto.nombre}: ${calc.siguienteTramo.min}+ pzas (${precioTramo}).`);
      }
      session.draft.contexto.ultimoProductoId = producto.id;
      session.draft.contexto.ultimaCantidad = cantidad;
    }

    if (!lineas.length && intencion !== 'tiempos' && intencion !== 'horarios' && intencion !== 'pago') {
      const prodMatch = buscarProductoPorTexto(texto, productos, lexicon);
      const cantSuelta = extraerCantidadSuelta(norm);
      if (prodMatch) {
        const cant = cantSuelta || session.draft.contexto.ultimaCantidad || 1;
        const stockDisp = Number(prodMatch.stock ?? 0);
        if (stockDisp > 0 && cant > stockDisp) {
          avisos.push(`Solo hay ${stockDisp} piezas disponibles de ${prodMatch.nombre}; ajusta la cantidad.`);
        } else {
          const calc = calcularRangoProducto(prodMatch, cant);
          const idx = session.draft.items.findIndex(i => String(i.productoId) === String(prodMatch.id));
          const opcionesMat = extraerMaterialesDisponibles(config, contextoPagina, prodMatch);
          const matPrevio = idx >= 0 ? session.draft.items[idx].material : null;
          const matDetectado = detectarMaterialDesdePagina(norm, opcionesMat, prodMatch) || matPrevio || null;

          const item = {
            productoId: prodMatch.id,
            nombre: prodMatch.nombre,
            cantidad: cant,
            precioUnitario: calc.precioUnitario,
            total: calc.total,
            esTextoPrecio: calc.esTexto,
            textoPrecio: calc.textoPrecio,
            material: matDetectado,
            textoGrabado: idx >= 0 ? session.draft.items[idx].textoGrabado : null,
            tipografia: idx >= 0 ? session.draft.items[idx].tipografia : session.draft.preferencias.fuente || null
          };
          if (idx >= 0) session.draft.items[idx] = item;
          else session.draft.items.push(item);
          huboCambioProducto = true;
          if (calc.siguienteTramo) {
            const precioTramo = typeof calc.siguienteTramo.precio === 'number'
              ? `$${calc.siguienteTramo.precio}`
              : calc.siguienteTramo.precio;
            avisos.push(`Siguiente tramo en ${prodMatch.nombre}: ${calc.siguienteTramo.min}+ pzas (${precioTramo}).`);
          }
          session.draft.contexto.ultimoProductoId = prodMatch.id;
          session.draft.contexto.ultimaCantidad = cant;
        }
      } else if (cantSuelta && session.draft.contexto.ultimoProductoId) {
        const prod = productos.find(p => String(p.id) === String(session.draft.contexto.ultimoProductoId));
        if (prod) {
          const calc = calcularRangoProducto(prod, cantSuelta);
          const idx = session.draft.items.findIndex(i => String(i.productoId) === String(prod.id));
          const item = {
            productoId: prod.id,
            nombre: prod.nombre,
            cantidad: cantSuelta,
            precioUnitario: calc.precioUnitario,
            total: calc.total,
            esTextoPrecio: calc.esTexto,
            textoPrecio: calc.textoPrecio,
            material: idx >= 0 ? session.draft.items[idx].material : (prod.material || prod.categoria || null),
            textoGrabado: idx >= 0 ? session.draft.items[idx].textoGrabado : null,
            tipografia: idx >= 0 ? session.draft.items[idx].tipografia : session.draft.preferencias.fuente || null
          };
          if (idx >= 0) session.draft.items[idx] = item;
          else session.draft.items.push(item);
          huboCambioProducto = true;
          session.draft.contexto.ultimaCantidad = cantSuelta;
        }
      }
    }

    const fuente = FUENTES_VALIDAS.find(f => norm.includes(normalizar(f)));
    if (fuente) {
      session.draft.preferencias.fuente = fuente;
      session.draft.items.forEach(i => {
        if (!i.tipografia || /cambia|mejor|fuente/.test(norm)) i.tipografia = fuente;
      });
    }

    const ultimoAsistente = [...session.historial].reverse().find(m => m.role === 'assistant')?.text || '';
    const esperabaGrabado = /texto quieres grabar|nombre quieres grabar/i.test(ultimoAsistente);
    const grabExplicito = texto.match(/(?:grabar|texto|dice|nombre)\s*[:\-]?\s*["']?([^"'\n]{1,60})["']?/i);
    const esSinGrabado = /\b(sin grabado|liso|sin texto|omitir|nada)\b/i.test(norm);

    const nombreExtraido = extraerNombre(texto);
    if (nombreExtraido) session.draft.cliente.nombre = nombreExtraido;
    const tel = extraerTelefono(texto);
    if (tel) session.draft.cliente.telefono = tel;

    if (/transferencia|spei|clabe|deposito|tarjeta/.test(norm)) session.draft.metodoPago = 'Tarjeta / Transferencia';
    if (/efectivo|recoger/.test(norm)) session.draft.metodoPago = 'Efectivo / Al Recoger';

    if (!huboCambioProducto && session.draft.items.length) {
      const ultimoId = session.draft.contexto?.ultimoProductoId;
      const ultimoItem = session.draft.items.find(i => String(i.productoId) === String(ultimoId));
      const prodRef = productos.find(p => String(p.id) === String(ultimoItem?.productoId)) || null;
      const opcionesMat = extraerMaterialesDisponibles(config, contextoPagina, prodRef);
      const matMatch = detectarMaterialDesdePagina(norm, opcionesMat, null);
      if (matMatch && ultimoItem && !esperabaGrabado) ultimoItem.material = matMatch;
    }

    const esPregunta = esPreguntaLibre(texto, norm);
    const esComandoFlujo =
      confirmar ||
      Boolean(fuente) ||
      Boolean(grabExplicito) ||
      esSinGrabado ||
      Boolean(nombreExtraido) ||
      Boolean(tel) ||
      /(transferencia|spei|clabe|deposito|tarjeta|efectivo|recoger|confirmar|limpiar borrador)/.test(norm);

    if (
      esPregunta &&
      !esComandoFlujo &&
      !['rastreo', 'horarios', 'tiempos', 'pago', 'cotizar', 'comparar', 'combo', 'resenas', 'escalar'].includes(intencion)
    ) {
      const respuestaPregunta = construirRespuestaPregunta({
        texto,
        norm,
        productos,
        config,
        contextoPagina,
        estudioActivo,
        knowledgeDocs,
        lexicon
      });
      const huecoActual = siguienteHueco(session.draft);
      const cola = (session.draft.items.length && huecoActual !== 'LISTO')
        ? `\n\nCuando quieras seguimos con tu pedido: ${huecoActual}`
        : '';
      return responderRapido(`${respuestaPregunta}${cola}`, Math.max(confianza, 0.82));
    }

    if (intencion === 'cotizar' && !confirmar) {
      const prodRef =
        buscarProductoPorTexto(texto, productos, lexicon) ||
        productos.find(p => String(p.id) === String(session.draft.contexto.ultimoProductoId)) ||
        productos[0];
      if (prodRef) {
        const cantCot = extraerCantidadSuelta(norm) || session.draft.contexto.ultimaCantidad || 50;
        const calc = calcularRangoProducto(prodRef, cantCot);
        const tramosTxt = calc.rangosOrdenados
          .map(r => `${r.min}${r.max >= 9999 ? '+' : `-${r.max}`} pzas: ${typeof r.precio === 'number' ? `$${r.precio}` : r.precio}`)
          .join(' · ');
        const huecoPendiente = siguienteHueco(session.draft);
        const siguienteTxt = huecoPendiente !== 'LISTO' ? `\n\n${huecoPendiente}` : '\n\nYa puedes confirmar tu pedido.';
        return responderRapido(
          `Mayoreo ${prodRef.nombre} (${cantCot} pzas → ${calc.esTexto ? calc.textoPrecio : `$${calc.total.toFixed(2)}`}):\n${tramosTxt}.${siguienteTxt}`
        );
      }
    }

    if (
      !huboCambioProducto &&
      intencion !== 'tiempos' &&
      intencion !== 'horarios' &&
      intencion !== 'pago' &&
      (grabExplicito || esSinGrabado || (esperabaGrabado && texto && !tel && !nombreExtraido))
    ) {
      if (normalizarAlcanceGrabado(norm) && session.draft.items.length) {
        const referencia =
          session.draft.items.find(i => i.textoGrabado && i.textoGrabado !== 'Sin grabado')?.textoGrabado ||
          'Mismo diseño';
        for (const it of session.draft.items) {
          if (!it.textoGrabado) it.textoGrabado = referencia;
          if (!it.tipografia) it.tipografia = session.draft.preferencias.fuente || 'Moderna';
        }
      } else {
        const ultimoId = session.draft.contexto?.ultimoProductoId;
        const ultimoItem = session.draft.items.find(i => String(i.productoId) === String(ultimoId));
        const target =
          (ultimoItem && !ultimoItem.textoGrabado)
            ? ultimoItem
            : (session.draft.items.find(i => !i.textoGrabado) || session.draft.items[0]);
        if (target) {
          target.textoGrabado = esSinGrabado
            ? 'Sin grabado'
            : (grabExplicito ? grabExplicito[1] : texto).trim().slice(0, 30);
          if (!target.tipografia) target.tipografia = session.draft.preferencias.fuente || 'Moderna';
        }
      }
    }

    fusionarItemsSinResiduos(session.draft, productos);

    const motivosViabilidad = evaluarViabilidadDiseno(session.draft, productos, norm);
    if (intencion === 'escalar' || motivosViabilidad.includes('urgencia')) {
      session.escalado = true;
      session.estado = 'requiere_atencion';
      session.motivoEscalamiento = motivosViabilidad[0] || 'reclamo_o_humano';
    }

    const hueco = siguienteHueco(session.draft);
    let respuesta = '';
    let folioCreado = null;
    let ticketWhatsApp = null;
    let confianzaFinal = confianza;

    if (confirmar && hueco === 'LISTO') {
      const ultimoPedido = await Pedido.findOne().sort({ folio: -1 }).lean();
      folioCreado = ultimoPedido && ultimoPedido.folio ? Number(ultimoPedido.folio) + 1 : 1001;

      const productosPedido = [];
      let totalGeneral = 0;

      for (const item of session.draft.items) {
        const prodFresca = await Producto.findOne({ id: item.productoId }).lean();
        const calc = prodFresca ? calcularRangoProducto(prodFresca, item.cantidad) : item;
        totalGeneral += Number(calc.total || 0);
        const materialFinal = item.material || prodFresca?.material || prodFresca?.categoria || 'Estándar';
        productosPedido.push({
          id: item.productoId,
          nombre: item.nombre,
          cantidad: item.cantidad,
          precioUnitario: calc.precioUnitario,
          total: calc.total,
          esTextoPrecio: calc.esTexto,
          textoPrecio: calc.textoPrecio,
          material: materialFinal,
          personalizacion: `Material: ${materialFinal} · Texto: "${item.textoGrabado}" (${item.tipografia}). [Motor IA Kromantra]`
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
      confianzaFinal = 0.98;
      ticketWhatsApp = `Kromantra Folio #${folioCreado} | Total $${totalGeneral.toFixed(2)} | Pago: ${session.draft.metodoPago}${config?.banco ? ` (${config.banco})` : ''}`;
      respuesta = `Listo, registré tu pedido con folio #${folioCreado} por $${totalGeneral.toFixed(2)}.`;
    } else if (intencion === 'escalar') {
      respuesta = `Pasé tu caso a "Requiere atención" en el panel de administración con el borrador guardado${config?.whatsapp ? ` (WhatsApp: ${config.whatsapp})` : ''}.`;
    } else if (intencion === 'horarios') {
      respuesta = config?.horarios
        ? `Nuestros horarios de atención son: ${config.horarios}.`
        : 'Consulta horarios vigentes en el encabezado de la tienda o por WhatsApp.';
      confianzaFinal = 0.92;
    } else if (intencion === 'tiempos') {
      respuesta = config?.tiempoElaboracion
        ? `Tiempo de elaboración estimado: ${config.tiempoElaboracion}.`
        : 'El tiempo de elaboración depende del volumen y del tipo de grabado/sublimación; te confirmamos la fecha exacta al registrar tu folio.';
      confianzaFinal = 0.92;
    } else if (intencion === 'pago') {
      respuesta = config?.banco
        ? `Aceptamos ${config.banco}${config.titular ? ` (${config.titular})` : ''} y Efectivo / Al Recoger.`
        : 'Aceptamos Efectivo / Al Recoger y Tarjeta / Transferencia.';
      confianzaFinal = 0.92;
    } else if (faq && !session.draft.items.length) {
      respuesta = `${faq.respuesta}\n\nSi quieres armar tu orden, dime qué producto y cuántas piezas buscas.`;
      confianzaFinal = Math.max(confianza, 0.85);
    } else if (hueco === 'LISTO') {
      const total = session.draft.items.reduce((s, i) => s + Number(i.total || 0), 0);
      const resumen = session.draft.items
        .map(i => `${i.cantidad}x ${i.nombre}${i.material ? ` [${i.material}]` : ''} ("${i.textoGrabado}", ${i.tipografia})`)
        .join(' + ');
      const promoTxt = promoActiva?.mensaje ? `\n\nPromo: ${promoActiva.mensaje}` : '';
      const encabezado = avisos.length ? `${avisos.join(' ')}\n\n` : '';
      respuesta = `${encabezado}Resumen: ${resumen}.\nTotal: $${total.toFixed(2)} (${session.draft.metodoPago}).${promoTxt}\n\nConfirma para generar tu folio.`.trim();
      confianzaFinal = 0.94;
    } else {
      const encabezado = avisos.length ? `${avisos.join(' ')}\n\n` : '';
      respuesta = `${encabezado}${hueco}`.trim();
      if (session.draft.items.length) confianzaFinal = Math.max(confianza, 0.8);
    }

    return responderRapido(respuesta, confianzaFinal, { folio: folioCreado, ticketWhatsApp });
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
        aliases[key] = limpiarAliasProducto([
          ...(aliases[key] || []),
          ...(fb.tokens || [])
        ]);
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
    const sinMatchCount = eventos.filter(e => (e.confianza || 0) < 0.7).length;

    const conteoFallos = new Map();
    for (const ev of eventos) {
      if ((ev.confianza || 0) < 0.7 && ev.textoCorto) {
        conteoFallos.set(ev.textoCorto, (conteoFallos.get(ev.textoCorto) || 0) + 1);
      }
    }
    const topFallos = [...conteoFallos.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([consulta, veces]) => ({ consulta, veces }));

    return res.json({
      versionLexico: lexicon ? lexicon.version : 0,
      metricas: {
        totalEventos,
        tasaEscalamiento: totalEventos ? Number(((escaladosCount / totalEventos) * 100).toFixed(1)) : 0,
        tasaBajaConfianza: totalEventos ? Number(((sinMatchCount / totalEventos) * 100).toFixed(1)) : 0
      },
      topFallos,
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
