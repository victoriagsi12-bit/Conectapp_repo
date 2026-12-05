import express from 'express';
import mysql from 'mysql2/promise';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';
import path from 'node:path';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

dotenv.config();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const catalogImageCreditsPath = path.join(__dirname, 'frontend', 'uploads', 'catalog-demo-image-credits.json');
const catalogImageCredits = await readFile(catalogImageCreditsPath, 'utf8')
  .then((contents) => new Map(Object.entries(JSON.parse(contents))))
  .catch((error) => {
    if (error.code === 'ENOENT') return new Map();
    throw error;
  });
const catalogImageCredit = (type, id, image) => (
  String(image || '').startsWith('/uploads/demo-catalog/')
    ? catalogImageCredits.get(`${type}:${id}`) || null
    : null
);
const app = express();
app.use(express.json({
  limit: '8mb',
  verify: (req, _res, buffer) => {
    if (req.originalUrl.startsWith('/api/webhooks/stripe')) req.rawBody = Buffer.from(buffer);
  },
}));
app.use(express.urlencoded({ extended: true }));

const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'conectapp',
  waitForConnections: true,
  connectionLimit: 10,
  charset: 'utf8mb4'
});

const saveCatalogImage = async (dataUrl) => {
  if (typeof dataUrl !== 'string') throw Object.assign(new Error('Selecciona una fotografía para la publicación.'), { status: 400 });
  const match = dataUrl.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) throw Object.assign(new Error('La imagen debe ser JPG, PNG o WebP.'), { status: 400 });
  const [, format, encoded] = match;
  const bytes = Buffer.from(encoded, 'base64');
  if (!bytes.length || bytes.length > 5 * 1024 * 1024) {
    throw Object.assign(new Error('La imagen debe pesar como máximo 5 MB.'), { status: 400 });
  }
  const validSignature = format === 'jpeg'
    ? bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    : format === 'png'
      ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      : bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP';
  if (!validSignature) throw Object.assign(new Error('El archivo no coincide con el formato de imagen declarado.'), { status: 400 });
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
  const extension = format === 'jpeg' ? 'jpg' : format;
  const fileName = `${digest}.${extension}`;
  const directory = path.join(__dirname, 'frontend', 'uploads');
  await mkdir(directory, { recursive: true });
  try {
    await writeFile(path.join(directory, fileName), bytes, { flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') {
      throw Object.assign(new Error('Esta misma imagen ya está asignada a otra publicación. Usa una fotografía propia diferente.'), { status: 409 });
    }
    throw error;
  }
  return { url: `/uploads/${fileName}`, filePath: path.join(directory, fileName) };
};

const removeCatalogImage = async (image) => {
  if (!image) return;
  try {
    await unlink(image.filePath);
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('No fue posible retirar la imagen sin asignar:', error);
  }
};

const tokenHash = (token) => crypto.createHash('sha256').update(token).digest('hex');
const saveSession = async (executor, idUsuario, token, req) => {
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  await executor.execute(
    'INSERT INTO sesiones (id_usuario, token_hash, ip, agente, fecha_expiracion) VALUES (?, ?, ?, ?, ?)',
    [idUsuario, tokenHash(token), req.ip || null, String(req.headers['user-agent'] || '').slice(0, 255), expiresAt]
  );
};

const auth = async (req, res, next) => {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
  if (!token) return res.status(401).json({ message: 'Inicia sesión para continuar.' });
  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET || 'cambia_esta_clave_en_env');
    const [rows] = await pool.execute(
      `SELECT s.estado, s.fecha_expiracion, u.rol, u.estado AS estado_usuario
       FROM sesiones s JOIN usuarios u ON u.id_usuario=s.id_usuario
       WHERE s.id_usuario=? AND s.token_hash=?`,
      [req.user.id, tokenHash(token)]
    );
    if (!rows[0] || rows[0].estado !== 'activa' || rows[0].estado_usuario !== 'activo' || new Date(rows[0].fecha_expiracion) <= new Date()) {
      return res.status(401).json({ message: 'Sesión cerrada o vencida. Inicia sesión nuevamente.' });
    }
    req.user.rol = rows[0].rol;
    next();
  } catch (error) {
    if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError') {
      return res.status(401).json({ message: 'Sesión no válida. Inicia sesión nuevamente.' });
    }
    next(error);
  }
};
const asyncRoute = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const stripeRequest = async (endpoint, { method = 'GET', body, idempotencyKey } = {}) => {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey) {
    throw Object.assign(new Error('Los pagos aún no están configurados. Agrega las credenciales de Stripe en el servidor.'), { status: 503 });
  }
  const response = await fetch(`https://api.stripe.com/v1${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${secretKey}`,
      ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    ...(body ? { body: body.toString() } : {}),
    signal: AbortSignal.timeout(15000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error('Stripe API request failed:', response.status, result.error?.type || 'unknown');
    throw Object.assign(new Error('No se pudo iniciar el checkout seguro. Inténtalo nuevamente o contacta a soporte.'), { status: 502 });
  }
  return result;
};

const verifyStripeWebhook = (rawBody, signatureHeader, webhookSecret) => {
  if (!Buffer.isBuffer(rawBody) || !signatureHeader || !webhookSecret) return false;
  const parts = signatureHeader.split(',').map((part) => part.split('=', 2));
  const timestamp = parts.find(([key]) => key === 't')?.[1];
  const signatures = parts.filter(([key]) => key === 'v1').map(([, value]) => value);
  if (!timestamp || !/^\d+$/.test(timestamp) || !signatures.length) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const expected = crypto.createHmac('sha256', webhookSecret)
    .update(`${timestamp}.`)
    .update(rawBody)
    .digest();
  return signatures.some((signature) => {
    if (!/^[a-f0-9]{64}$/i.test(signature)) return false;
    return crypto.timingSafeEqual(expected, Buffer.from(signature, 'hex'));
  });
};

const plans = {
  Emprende: { amountCents: 1200, amount: 12 },
  'En grande': { amountCents: 2800, amount: 28 },
};
const isStripeUrl = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && (url.hostname === 'stripe.com' || url.hostname.endsWith('.stripe.com'));
  } catch {
    return false;
  }
};

const stripeStatus = new Set([
  'active', 'trialing', 'past_due', 'canceled', 'unpaid', 'incomplete',
  'incomplete_expired', 'paused',
]);

app.post('/api/webhooks/stripe', asyncRoute(async (req, res) => {
  if (!process.env.STRIPE_WEBHOOK_SECRET) {
    return res.status(503).json({ message: 'El webhook de pagos no está configurado.' });
  }
  if (!verifyStripeWebhook(req.rawBody, req.get('stripe-signature'), process.env.STRIPE_WEBHOOK_SECRET)) {
    return res.status(400).json({ message: 'Firma de webhook no válida.' });
  }

  const event = req.body;
  if (!event?.id || !event.type || !event.data?.object) {
    return res.status(400).json({ message: 'Evento de pago incompleto.' });
  }
  const eventObject = event.data.object;
  const subscription = event.type.startsWith('customer.subscription.')
    ? await stripeRequest(`/subscriptions/${encodeURIComponent(eventObject.id)}`)
    : null;
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const subscriptionUserId = Number(subscription?.metadata?.user_id);
    if (Number.isInteger(subscriptionUserId) && subscriptionUserId > 0) {
      await connection.execute('SELECT id_usuario FROM usuarios WHERE id_usuario=? FOR UPDATE', [subscriptionUserId]);
    }
    const [inserted] = await connection.execute(
      'INSERT IGNORE INTO eventos_stripe (id_evento, tipo) VALUES (?, ?)',
      [event.id, event.type]
    );
    if (!inserted.affectedRows) {
      await connection.commit();
      return res.json({ received: true, duplicate: true });
    }

    const object = eventObject;
    if (event.type === 'checkout.session.completed' && object.mode === 'subscription' && object.subscription) {
      await connection.execute(
        `UPDATE suscripciones_planes
         SET stripe_subscription_id=?, stripe_customer_id=?
         WHERE stripe_session_id=?`,
        [object.subscription, object.customer || null, object.id]
      );
    } else if (event.type === 'checkout.session.expired') {
      await connection.execute(
        `UPDATE suscripciones_planes SET estado='expired'
         WHERE stripe_session_id=? AND estado='checkout_pending'`,
        [object.id]
      );
    } else if (event.type.startsWith('customer.subscription.')) {
      const userId = Number(subscription.metadata?.user_id);
      const plan = subscription.metadata?.plan;
      const paymentReference = String(subscription.metadata?.payment_reference || '');
      const businessName = String(subscription.metadata?.business_name || '').trim().slice(0, 150);
      const status = stripeStatus.has(subscription.status) ? subscription.status : 'incomplete';
      const periodEnd = Number(subscription.current_period_end)
        ? new Date(Number(subscription.current_period_end) * 1000)
        : null;
      const [existing] = await connection.execute(
        'SELECT id_suscripcion, id_usuario FROM suscripciones_planes WHERE stripe_subscription_id=? FOR UPDATE',
        [subscription.id]
      );
      if (existing[0]) {
        await connection.execute(
          `UPDATE suscripciones_planes
           SET estado=?, stripe_customer_id=?, fecha_periodo_fin=?, cancelar_al_final=?
           WHERE id_suscripcion=?`,
          [status, subscription.customer || null, periodEnd, Boolean(subscription.cancel_at_period_end), existing[0].id_suscripcion]
        );
      } else if (Number.isInteger(userId) && userId > 0 && Object.hasOwn(plans, plan) && paymentReference) {
        const [pending] = await connection.execute(
          'SELECT id_suscripcion FROM suscripciones_planes WHERE referencia_externa=? FOR UPDATE',
          [paymentReference]
        );
        if (pending[0]) {
          await connection.execute(
            `UPDATE suscripciones_planes
             SET stripe_subscription_id=?, stripe_customer_id=?, estado=?, fecha_periodo_fin=?, cancelar_al_final=?
             WHERE id_suscripcion=?`,
            [subscription.id, subscription.customer || null, status, periodEnd, Boolean(subscription.cancel_at_period_end), pending[0].id_suscripcion]
          );
        } else {
          await connection.execute(
            `INSERT INTO suscripciones_planes
             (id_usuario, plan, monto, moneda, referencia_externa, stripe_subscription_id, stripe_customer_id, estado, fecha_periodo_fin, cancelar_al_final)
             VALUES (?, ?, ?, 'USD', ?, ?, ?, ?, ?, ?)`,
            [userId, plan, plans[plan].amount, paymentReference, subscription.id, subscription.customer || null, status, periodEnd, Boolean(subscription.cancel_at_period_end)]
          );
        }
      }

      let referenceRow = [];
      if (paymentReference && !existing[0]) {
        [referenceRow] = await connection.execute(
          'SELECT id_usuario FROM suscripciones_planes WHERE referencia_externa=?',
          [paymentReference]
        );
      }
      const ownerId = existing[0]?.id_usuario || referenceRow[0]?.id_usuario
        || (Number.isInteger(userId) && userId > 0 ? userId : null);
      if (ownerId && ['active', 'trialing'].includes(status) && businessName) {
        const [shops] = await connection.execute(
          'SELECT id_emprendedor FROM emprendedores WHERE id_usuario=? FOR UPDATE',
          [ownerId]
        );
        if (!shops[0]) {
          await connection.execute(
            'INSERT INTO emprendedores (id_usuario, nombre_negocio) VALUES (?, ?)',
            [ownerId, businessName]
          );
          await connection.execute(
            `UPDATE usuarios SET rol=IF(rol='cliente', 'ambos', rol) WHERE id_usuario=?`,
            [ownerId]
          );
        }
      }
    }

    await connection.commit();
    res.json({ received: true });
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}));

app.get('/api/health', asyncRoute(async (_req, res) => {
  const [rows] = await pool.query('SELECT 1 AS database_connected');
  res.json({ app: 'Conectapp', database: rows[0].database_connected === 1 ? 'connected' : 'disconnected' });
}));

app.get('/api/categories', asyncRoute(async (req, res) => {
  const type = ['producto', 'servicio'].includes(req.query.type) ? req.query.type : null;
  const [rows] = type
    ? await pool.execute(
      'SELECT id_categoria, nombre, tipo FROM categorias WHERE estado=TRUE AND (tipo=? OR tipo=\'ambos\') ORDER BY nombre',
      [type]
    )
    : await pool.query('SELECT id_categoria, nombre, tipo FROM categorias WHERE estado=TRUE ORDER BY nombre');
  res.json(rows);
}));

app.post('/api/auth/register', asyncRoute(async (req, res) => {
  const { nombre, apellido = '', rol = 'cliente', nombre_negocio = '' } = req.body;
  const correo = String(req.body.correo || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  if (!String(nombre || '').trim() || !correo || !password) return res.status(400).json({ message: 'Nombre, correo y contraseña de Conectapp son obligatorios.' });
  if (correo.length > 150 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(correo)) return res.status(400).json({ message: 'Escribe una dirección de correo válida.' });
  if (String(nombre).trim().length > 100 || String(apellido).trim().length > 100) return res.status(400).json({ message: 'El nombre y apellido deben tener como máximo 100 caracteres.' });
  if (!['cliente', 'emprendedor'].includes(rol)) return res.status(400).json({ message: 'Tipo de cuenta no válido.' });
  if (password.length < 8) return res.status(400).json({ message: 'La contraseña debe tener al menos 8 caracteres.' });
  if (Buffer.byteLength(password, 'utf8') > 72) return res.status(400).json({ message: 'La contraseña es demasiado larga; utiliza un máximo de 72 bytes.' });
  if (req.body.acepta_terminos !== true || req.body.terminos_version !== 'borrador-2026-11') return res.status(400).json({ message: 'Lee y acepta el borrador de términos para crear tu cuenta.' });
  if (rol === 'emprendedor' && !String(nombre_negocio).trim()) return res.status(400).json({ message: 'Escribe el nombre de tu negocio.' });
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const hash = await bcrypt.hash(password, 12);
    const [result] = await conn.execute(
      'INSERT INTO usuarios (nombre, apellido, correo, password, rol, terminos_version, terminos_aceptados_en) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)',
      [String(nombre).trim(), String(apellido).trim(), correo, hash, rol, req.body.terminos_version]
    );
    if (rol === 'emprendedor') await conn.execute('INSERT INTO emprendedores (id_usuario, nombre_negocio) VALUES (?, ?)', [result.insertId, String(nombre_negocio).trim()]);
    const token = jwt.sign({ id: result.insertId, rol, jti: crypto.randomUUID() }, process.env.JWT_SECRET || 'cambia_esta_clave_en_env', { expiresIn: '7d' });
    await saveSession(conn, result.insertId, token, req);
    await conn.commit();
    res.status(201).json({
      message: 'Cuenta creada y sesión iniciada.',
      token,
      user: {
        id: result.insertId,
        nombre: String(nombre).trim(),
        apellido: String(apellido).trim(),
        correo,
        rol,
        nombre_negocio: rol === 'emprendedor' ? String(nombre_negocio).trim() : null,
      },
    });
  } catch (e) { await conn.rollback(); if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ message: 'Ese correo ya está registrado.' }); throw e; }
  finally { conn.release(); }
}));

app.post('/api/auth/login', asyncRoute(async (req, res) => {
  const correo = String(req.body.correo || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const [rows] = await pool.execute(
    `SELECT u.id_usuario, u.nombre, u.apellido, u.correo, u.password, u.rol, u.estado, e.nombre_negocio
     FROM usuarios u LEFT JOIN emprendedores e ON e.id_usuario=u.id_usuario
     WHERE u.correo=?`,
    [correo]
  );
  const user = rows[0];
  if (!user || !(await bcrypt.compare(password || '', user.password))) return res.status(401).json({ message: 'Correo o contraseña incorrectos.' });
  if (user.estado !== 'activo') return res.status(403).json({ message: 'Esta cuenta no está activa.' });
  const token = jwt.sign({ id: user.id_usuario, rol: user.rol, jti: crypto.randomUUID() }, process.env.JWT_SECRET || 'cambia_esta_clave_en_env', { expiresIn: '7d' });
  await saveSession(pool, user.id_usuario, token, req);
  res.json({
    message: 'Sesión iniciada.',
    token,
    user: {
      id: user.id_usuario,
      nombre: user.nombre,
      apellido: user.apellido,
      correo: user.correo,
      rol: user.rol,
      nombre_negocio: user.nombre_negocio,
    },
  });
}));

app.get('/api/auth/me', auth, asyncRoute(async (req, res) => {
  const [rows] = await pool.execute(
    `SELECT u.id_usuario AS id, u.nombre, u.apellido, u.correo, u.rol, e.nombre_negocio
     FROM usuarios u LEFT JOIN emprendedores e ON e.id_usuario=u.id_usuario
     WHERE u.id_usuario=? AND u.estado='activo'`,
    [req.user.id]
  );
  if (!rows[0]) return res.status(401).json({ message: 'La cuenta ya no está activa.' });
  res.json({ user: rows[0] });
}));

app.get('/api/auth/sessions', auth, asyncRoute(async (req, res) => {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
  const [rows] = await pool.execute(
    `SELECT id_sesion, ip, agente, fecha_inicio, fecha_expiracion,
      CASE WHEN fecha_expiracion <= CURRENT_TIMESTAMP AND estado='activa' THEN 'vencida' ELSE estado END AS estado,
      token_hash=? AS actual
     FROM sesiones WHERE id_usuario=? ORDER BY fecha_inicio DESC LIMIT 50`,
    [tokenHash(token), req.user.id]
  );
  res.json(rows);
}));

app.post('/api/auth/sessions/revoke-others', auth, asyncRoute(async (req, res) => {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
  const [result] = await pool.execute(
    `UPDATE sesiones SET estado='revocada'
     WHERE id_usuario=? AND estado='activa' AND token_hash<>?`,
    [req.user.id, tokenHash(token)]
  );
  res.json({ message: 'Las demás sesiones activas se cerraron.', cerradas: result.affectedRows });
}));

app.post('/api/auth/sessions/:id/revoke', auth, asyncRoute(async (req, res) => {
  const sessionId = Number(req.params.id);
  if (!Number.isSafeInteger(sessionId) || sessionId < 1) return res.status(400).json({ message: 'Sesión no válida.' });
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
  const [rows] = await pool.execute(
    'SELECT token_hash FROM sesiones WHERE id_sesion=? AND id_usuario=?',
    [sessionId, req.user.id]
  );
  if (!rows[0]) return res.status(404).json({ message: 'No se encontró esa sesión en tu cuenta.' });
  if (rows[0].token_hash === tokenHash(token)) return res.status(400).json({ message: 'No puedes revocar tu sesión actual desde esta acción. Usa Cerrar sesión.' });
  await pool.execute(
    `UPDATE sesiones SET estado='revocada' WHERE id_sesion=? AND id_usuario=? AND estado='activa'`,
    [sessionId, req.user.id]
  );
  res.json({ message: 'Sesión revocada.' });
}));

app.post('/api/auth/logout', auth, asyncRoute(async (req, res) => {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
  await pool.execute(
    'UPDATE sesiones SET estado=\'cerrada\' WHERE id_usuario=? AND token_hash=?',
    [req.user.id, tokenHash(token)]
  );
  res.json({ message: 'Sesión cerrada.' });
}));

const catalogPage = (req) => {
  const limit = Math.min(60, Math.max(1, Number.parseInt(req.query.limit, 10) || 40));
  const offset = Math.max(0, Number.parseInt(req.query.offset, 10) || 0);
  const query = String(req.query.q || '').trim().slice(0, 100);
  const category = String(req.query.category || '').trim().slice(0, 100);
  return { limit, offset, query, category };
};

const catalogDescription = (row, type) => {
  const name = String(row.nombre || (type === 'servicio' ? 'Servicio' : 'Producto'));
  const business = String(row.nombre_negocio || 'un emprendimiento independiente');
  const category = String(row.categoria || 'productos independientes');
  const savedDescription = String(row.descripcion || '').trim();
  const description = savedDescription.length >= 50
    ? savedDescription
    : type === 'servicio'
      ? `${name}, ofrecido en ${String(row.ubicacion || 'Conectapp')}. Consulta disponibilidad, duración y detalles directamente antes de solicitar el servicio.`
      : `${name}, de la categoría ${category}, disponible en Conectapp. Consulta los materiales, medidas y detalles específicos antes de realizar tu compra.`;
  const detailPrompt = type === 'servicio'
    ? `Detalles por confirmar con ${business}: objetivo y alcance del servicio, actividades incluidas, modalidad, requisitos, entregables, disponibilidad, duración y posibles costos adicionales.`
    : `Detalles por confirmar con ${business}: materiales, dimensiones, color o acabado, cuidados, variantes, disponibilidad y opciones de entrega; esta ficha no presume características que el proveedor no haya indicado.`;
  const detailedDescription = description.length < 180
    ? `${description} ${detailPrompt}`
    : description;
  const source = type === 'servicio' ? 'proveedor del servicio' : 'emprendimiento proveedor';
  return detailedDescription.toLocaleLowerCase('es').includes('fuente:')
    ? detailedDescription
    : `${detailedDescription} Fuente: ${business}, ${source}.`;
};

app.get('/api/products', asyncRoute(async (req, res) => {
  const { limit, offset, query, category } = catalogPage(req);
  const terms = ["p.estado='disponible'"];
  const values = [];
  if (query) {
    terms.push('(p.nombre LIKE ? OR p.descripcion LIKE ? OR e.nombre_negocio LIKE ?)');
    values.push(`%${query}%`, `%${query}%`, `%${query}%`);
  }
  if (category) { terms.push('c.nombre=?'); values.push(category); }
  const where = terms.join(' AND ');
  const [rows] = await pool.execute(`SELECT p.id_producto, p.nombre, p.descripcion, p.precio, p.stock, p.estado,
    e.nombre_negocio, c.nombre AS categoria,
    COALESCE(r.promedio, 0) AS calificacion_promedio, COALESCE(r.total, 0) AS total_resenas,
    (SELECT ip.url_imagen FROM imagenes_productos ip WHERE ip.id_producto=p.id_producto ORDER BY ip.es_principal DESC, ip.id_imagen LIMIT 1) AS imagen
    FROM productos p JOIN emprendedores e ON e.id_emprendedor=p.id_emprendedor
    LEFT JOIN categorias c ON c.id_categoria=p.id_categoria
    LEFT JOIN (SELECT id_producto, AVG(calificacion) AS promedio, COUNT(*) AS total FROM resenas WHERE id_producto IS NOT NULL GROUP BY id_producto) r ON r.id_producto=p.id_producto
    WHERE ${where} ORDER BY p.fecha_publicacion DESC, p.id_producto DESC LIMIT ? OFFSET ?`,
  [...values, limit, offset]);
  const [count] = await pool.execute(
    `SELECT COUNT(*) AS total FROM productos p JOIN emprendedores e ON e.id_emprendedor=p.id_emprendedor LEFT JOIN categorias c ON c.id_categoria=p.id_categoria WHERE ${where}`,
    values
  );
  res.json({
    items: rows.map((row) => ({
      ...row,
      descripcion: catalogDescription(row, 'producto'),
      imagen: row.imagen || null,
      imagen_credito: catalogImageCredit('producto', row.id_producto, row.imagen),
    })),
    total: count[0].total,
  });
}));

app.get('/api/products/:id/reviews', asyncRoute(async (req, res) => {
  const productId = Number(req.params.id);
  if (!Number.isInteger(productId) || productId < 1) return res.status(400).json({ message: 'Producto no válido.' });
  const [rows] = await pool.execute(
    `SELECT r.id_resena, r.calificacion, r.comentario, r.fecha_resena, u.nombre AS autor
     FROM resenas r JOIN usuarios u ON u.id_usuario=r.id_cliente
     WHERE r.id_producto=? ORDER BY r.fecha_resena DESC, r.id_resena DESC LIMIT 20`,
    [productId]
  );
  const [summary] = await pool.execute(
    'SELECT COALESCE(AVG(calificacion), 0) AS promedio, COUNT(*) AS total FROM resenas WHERE id_producto=?',
    [productId]
  );
  res.json({ items: rows, promedio: Number(summary[0].promedio), total: Number(summary[0].total) });
}));

app.post('/api/products', auth, asyncRoute(async (req, res) => {
  if (!['emprendedor', 'ambos', 'administrador'].includes(req.user.rol)) return res.status(403).json({ message: 'Esta cuenta no tiene permisos para publicar productos.' });
  const { nombre, descripcion = '', precio, stock = 0, id_categoria = null, imagen } = req.body || {};
  if (!nombre || !Number.isFinite(Number(precio)) || Number(precio) < 0) return res.status(400).json({ message: 'Nombre y precio válido son obligatorios.' });
  if (String(descripcion).trim().length < 50) return res.status(400).json({ message: 'La descripción debe tener al menos 50 caracteres.' });
  const [shops] = await pool.execute('SELECT id_emprendedor FROM emprendedores WHERE id_usuario=?', [req.user.id]);
  if (!shops[0]) return res.status(400).json({ message: 'Primero registra tu negocio.' });
  const savedImage = await saveCatalogImage(imagen);
  try {
    const [result] = await pool.execute('INSERT INTO productos (id_emprendedor,id_categoria,nombre,descripcion,precio,stock) VALUES (?,?,?,?,?,?)', [shops[0].id_emprendedor, id_categoria || null, nombre.trim(), descripcion, Number(precio), Math.max(0, Number(stock) || 0)]);
    await pool.execute('INSERT INTO imagenes_productos (id_producto,url_imagen,es_principal) VALUES (?,?,1)', [result.insertId, savedImage.url]);
    res.status(201).json({ message: 'Producto publicado con fotografía.', id_producto: result.insertId });
  } catch (error) {
    await removeCatalogImage(savedImage);
    throw error;
  }
}));

app.post('/api/products/:id/image', auth, asyncRoute(async (req, res) => {
  const productId = Number(req.params.id);
  if (!Number.isInteger(productId) || productId < 1) return res.status(400).json({ message: 'Producto no válido.' });
  const ownerFilter = req.user.rol === 'administrador' ? '' : 'AND e.id_usuario=?';
  const values = req.user.rol === 'administrador' ? [productId] : [productId, req.user.id];
  const [products] = await pool.execute(
    `SELECT p.id_producto FROM productos p JOIN emprendedores e ON e.id_emprendedor=p.id_emprendedor
     WHERE p.id_producto=? ${ownerFilter}`,
    values
  );
  if (!products[0]) return res.status(404).json({ message: 'No se encontró la publicación o no tienes permiso para modificarla.' });
  const savedImage = await saveCatalogImage(req.body?.imagen);
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await connection.execute('UPDATE imagenes_productos SET es_principal=0 WHERE id_producto=?', [productId]);
    await connection.execute(
      'INSERT INTO imagenes_productos (id_producto,url_imagen,es_principal) VALUES (?,?,1)',
      [productId, savedImage.url]
    );
    await connection.commit();
    res.json({ message: 'Fotografía del producto actualizada.', imagen: savedImage.url });
  } catch (error) {
    await connection.rollback();
    await removeCatalogImage(savedImage);
    throw error;
  } finally {
    connection.release();
  }
}));

app.get('/api/services', asyncRoute(async (req, res) => {
  const { limit, offset, query, category } = catalogPage(req);
  const terms = ["s.estado='disponible'"];
  const values = [];
  if (query) {
    terms.push('(s.nombre LIKE ? OR s.descripcion LIKE ? OR e.nombre_negocio LIKE ?)');
    values.push(`%${query}%`, `%${query}%`, `%${query}%`);
  }
  if (category) { terms.push('c.nombre=?'); values.push(category); }
  const where = terms.join(' AND ');
  const [rows] = await pool.execute(`SELECT s.id_servicio, s.nombre, s.descripcion, s.precio, s.duracion, s.ubicacion, e.nombre_negocio, c.nombre AS categoria,
    s.contacto_nombre, s.contacto_correo, s.contacto_telefono, s.contacto_otro,
    (u.correo='catalogo.seed@conectapp.local' AND e.nombre_negocio='Catálogo Conectapp') AS servicio_demostracion,
    COALESCE(r.promedio, 0) AS calificacion_promedio, COALESCE(r.total, 0) AS total_resenas
    ,(SELECT im.url_imagen FROM imagenes_servicios im WHERE im.id_servicio=s.id_servicio ORDER BY im.id_imagen DESC LIMIT 1) AS imagen
    FROM servicios s JOIN emprendedores e ON e.id_emprendedor=s.id_emprendedor
    JOIN usuarios u ON u.id_usuario=e.id_usuario LEFT JOIN categorias c ON c.id_categoria=s.id_categoria
    LEFT JOIN (SELECT id_servicio, AVG(calificacion) AS promedio, COUNT(*) AS total FROM resenas WHERE id_servicio IS NOT NULL GROUP BY id_servicio) r ON r.id_servicio=s.id_servicio
    WHERE ${where} ORDER BY s.fecha_publicacion DESC, s.id_servicio DESC LIMIT ? OFFSET ?`,
  [...values, limit, offset]);
  const [count] = await pool.execute(
    `SELECT COUNT(*) AS total FROM servicios s JOIN emprendedores e ON e.id_emprendedor=s.id_emprendedor LEFT JOIN categorias c ON c.id_categoria=s.id_categoria WHERE ${where}`,
    values
  );
  res.json({
    items: rows.map((row) => {
      const { servicio_demostracion, contacto_nombre, contacto_correo, contacto_telefono, contacto_otro, ...service } = row;
      const contact = contacto_nombre && contacto_correo
        ? { nombre: contacto_nombre, correo: contacto_correo, telefono: contacto_telefono, otro: contacto_otro, ejemplo: false }
        : servicio_demostracion
          ? { nombre: row.nombre_negocio, correo: 'contacto@conectapp.example', telefono: '+1 202 555 0100', otro: 'Contacto de demostración; no está operativo.', ejemplo: true }
          : null;
      return {
        ...service,
        contacto: contact,
        descripcion: catalogDescription(row, 'servicio'),
        imagen: row.imagen || null,
        imagen_credito: catalogImageCredit('servicio', row.id_servicio, row.imagen),
      };
    }),
    total: count[0].total,
  });
}));

app.get('/api/services/:id/reviews', asyncRoute(async (req, res) => {
  const serviceId = Number(req.params.id);
  if (!Number.isInteger(serviceId) || serviceId < 1) return res.status(400).json({ message: 'Servicio no válido.' });
  const [rows] = await pool.execute(
    `SELECT r.id_resena, r.calificacion, r.comentario, r.fecha_resena, u.nombre AS autor
     FROM resenas r JOIN usuarios u ON u.id_usuario=r.id_cliente
     WHERE r.id_servicio=? ORDER BY r.fecha_resena DESC, r.id_resena DESC LIMIT 20`,
    [serviceId]
  );
  const [summary] = await pool.execute(
    'SELECT COALESCE(AVG(calificacion), 0) AS promedio, COUNT(*) AS total FROM resenas WHERE id_servicio=?',
    [serviceId]
  );
  res.json({ items: rows, promedio: Number(summary[0].promedio), total: Number(summary[0].total) });
}));

const serviceContact = (body) => {
  const nombre = String(body?.contacto_nombre || '').trim();
  const correo = String(body?.contacto_correo || '').trim().toLowerCase();
  const telefono = String(body?.contacto_telefono || '').trim();
  const otro = String(body?.contacto_otro || '').trim();
  if (body?.acepta_publicacion !== true) throw Object.assign(new Error('Autoriza la publicación de los datos de contacto.'), { status: 400 });
  if (!nombre || nombre.length > 150) throw Object.assign(new Error('Escribe el nombre público del proveedor (máximo 150 caracteres).'), { status: 400 });
  if (correo.length > 150 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(correo)) throw Object.assign(new Error('Escribe un correo de contacto válido.'), { status: 400 });
  if (telefono.length > 40 || (telefono && !/^[+\d() .-]+$/.test(telefono))) throw Object.assign(new Error('Escribe un número de teléfono válido de hasta 40 caracteres.'), { status: 400 });
  if (otro.length > 500) throw Object.assign(new Error('Las otras formas de contacto deben tener como máximo 500 caracteres.'), { status: 400 });
  return [nombre, correo, telefono || null, otro || null];
};

app.post('/api/services', auth, asyncRoute(async (req, res) => {
  if (!['emprendedor', 'ambos', 'administrador'].includes(req.user.rol)) return res.status(403).json({ message: 'Esta cuenta no tiene permisos para publicar servicios.' });
  const { nombre, descripcion = '', precio, duracion = '', ubicacion = '', id_categoria = null, imagen } = req.body || {};
  if (!nombre || !Number.isFinite(Number(precio)) || Number(precio) < 0) return res.status(400).json({ message: 'Nombre y precio válido son obligatorios.' });
  if (String(descripcion).trim().length < 50) return res.status(400).json({ message: 'La descripción debe tener al menos 50 caracteres.' });
  const contact = serviceContact(req.body);
  const [shops] = await pool.execute('SELECT id_emprendedor FROM emprendedores WHERE id_usuario=?', [req.user.id]);
  if (!shops[0]) return res.status(400).json({ message: 'Primero registra tu negocio.' });
  const savedImage = await saveCatalogImage(imagen);
  try {
    const [result] = await pool.execute('INSERT INTO servicios (id_emprendedor,id_categoria,nombre,descripcion,precio,duracion,ubicacion,contacto_nombre,contacto_correo,contacto_telefono,contacto_otro) VALUES (?,?,?,?,?,?,?,?,?,?,?)', [shops[0].id_emprendedor, id_categoria || null, nombre.trim(), descripcion, Number(precio), duracion, ubicacion, ...contact]);
    await pool.execute('INSERT INTO imagenes_servicios (id_servicio,url_imagen) VALUES (?,?)', [result.insertId, savedImage.url]);
    res.status(201).json({ message: 'Servicio publicado con fotografía.', id_servicio: result.insertId });
  } catch (error) {
    await removeCatalogImage(savedImage);
    throw error;
  }
}));

app.put('/api/services/:id/contact', auth, asyncRoute(async (req, res) => {
  const serviceId = Number(req.params.id);
  if (!Number.isSafeInteger(serviceId) || serviceId < 1) return res.status(400).json({ message: 'Servicio no válido.' });
  const contact = serviceContact(req.body);
  const [result] = await pool.execute(
    `UPDATE servicios s JOIN emprendedores e ON e.id_emprendedor=s.id_emprendedor
     SET s.contacto_nombre=?, s.contacto_correo=?, s.contacto_telefono=?, s.contacto_otro=?
     WHERE s.id_servicio=? AND e.id_usuario=? AND s.estado<>'inactivo'`,
    [...contact, serviceId, req.user.id]
  );
  if (!result.affectedRows) return res.status(404).json({ message: 'No se encontró el servicio o no tienes permiso para modificarlo.' });
  res.json({ message: 'Datos de contacto actualizados.' });
}));

app.delete('/api/services/:id/contact', auth, asyncRoute(async (req, res) => {
  const serviceId = Number(req.params.id);
  if (!Number.isSafeInteger(serviceId) || serviceId < 1) return res.status(400).json({ message: 'Servicio no válido.' });
  const [result] = await pool.execute(
    `UPDATE servicios s JOIN emprendedores e ON e.id_emprendedor=s.id_emprendedor
     SET s.contacto_nombre=NULL, s.contacto_correo=NULL, s.contacto_telefono=NULL, s.contacto_otro=NULL
     WHERE s.id_servicio=? AND e.id_usuario=? AND s.estado<>'inactivo'`,
    [serviceId, req.user.id]
  );
  if (!result.affectedRows) return res.status(404).json({ message: 'No se encontró el servicio o no tienes permiso para modificarlo.' });
  res.json({ message: 'Datos de contacto retirados.' });
}));

app.post('/api/services/:id/image', auth, asyncRoute(async (req, res) => {
  const serviceId = Number(req.params.id);
  if (!Number.isInteger(serviceId) || serviceId < 1) return res.status(400).json({ message: 'Servicio no válido.' });
  const ownerFilter = req.user.rol === 'administrador' ? '' : 'AND e.id_usuario=?';
  const values = req.user.rol === 'administrador' ? [serviceId] : [serviceId, req.user.id];
  const [services] = await pool.execute(
    `SELECT s.id_servicio FROM servicios s JOIN emprendedores e ON e.id_emprendedor=s.id_emprendedor
     WHERE s.id_servicio=? ${ownerFilter}`,
    values
  );
  if (!services[0]) return res.status(404).json({ message: 'No se encontró la publicación o no tienes permiso para modificarla.' });
  const savedImage = await saveCatalogImage(req.body?.imagen);
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await connection.execute(
      'INSERT INTO imagenes_servicios (id_servicio,url_imagen) VALUES (?,?)',
      [serviceId, savedImage.url]
    );
    await connection.commit();
    res.json({ message: 'Fotografía del servicio actualizada.', imagen: savedImage.url });
  } catch (error) {
    await connection.rollback();
    await removeCatalogImage(savedImage);
    throw error;
  } finally {
    connection.release();
  }
}));

app.get('/api/orders', auth, asyncRoute(async (req, res) => {
  const [rows] = await pool.execute(
    `SELECT p.id_pedido, p.total, p.estado, p.fecha_pedido, dp.cantidad,
      COALESCE(pr.nombre, 'Producto eliminado') AS nombre_producto
     FROM pedidos p LEFT JOIN detalle_pedidos dp ON dp.id_pedido=p.id_pedido
     LEFT JOIN productos pr ON pr.id_producto=dp.id_producto
     WHERE p.id_cliente=? ORDER BY p.fecha_pedido DESC LIMIT 250`,
    [req.user.id]
  );
  const orders = new Map();
  for (const row of rows) {
    if (!orders.has(row.id_pedido)) {
      orders.set(row.id_pedido, { id_pedido: row.id_pedido, total: row.total, estado: row.estado, fecha_pedido: row.fecha_pedido, items: [] });
    }
    if (row.cantidad) orders.get(row.id_pedido).items.push({ nombre: row.nombre_producto, cantidad: row.cantidad });
  }
  res.json([...orders.values()]);
}));

app.post('/api/orders', auth, asyncRoute(async (req, res) => {
  const items = req.body.items;
  if (!Array.isArray(items) || !items.length || items.length > 50) {
    return res.status(400).json({ message: 'El pedido debe incluir entre 1 y 50 productos.' });
  }
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const validated = [];
    let total = 0;
    for (const item of items) {
      const id = Number(item.id_producto);
      const quantity = Number(item.cantidad);
      if (!Number.isInteger(id) || id < 1 || !Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
        await conn.rollback();
        return res.status(400).json({ message: 'Hay productos o cantidades no válidas en el pedido.' });
      }
      const [products] = await conn.execute(
        'SELECT id_producto, nombre, precio, stock FROM productos WHERE id_producto=? AND estado=\'disponible\' FOR UPDATE',
        [id]
      );
      if (!products[0] || products[0].stock < quantity) {
        await conn.rollback();
        return res.status(409).json({ message: `No hay stock suficiente para ${products[0]?.nombre || 'uno de los productos'}.` });
      }
      const price = Number(products[0].precio);
      total += price * quantity;
      validated.push({ product: products[0], quantity, price });
    }
    const [order] = await conn.execute('INSERT INTO pedidos (id_cliente, total) VALUES (?, ?)', [req.user.id, total]);
    for (const item of validated) {
      const subtotal = item.price * item.quantity;
      await conn.execute(
        'INSERT INTO detalle_pedidos (id_pedido, id_producto, cantidad, precio_unitario, subtotal) VALUES (?, ?, ?, ?, ?)',
        [order.insertId, item.product.id_producto, item.quantity, item.price, subtotal]
      );
      await conn.execute(
        `UPDATE productos SET estado=IF(stock=?, 'agotado', estado), stock=stock-? WHERE id_producto=?`,
        [item.quantity, item.quantity, item.product.id_producto]
      );
    }
    await conn.commit();
    res.status(201).json({ message: 'Pedido registrado. No se realizó ningún cobro.', id_pedido: order.insertId, total });
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
}));

app.get('/api/my-listings', auth, asyncRoute(async (req, res) => {
  const [products] = await pool.execute(
    `SELECT p.id_producto AS id, p.nombre, p.precio, p.estado,
      (SELECT ip.url_imagen FROM imagenes_productos ip WHERE ip.id_producto=p.id_producto ORDER BY ip.es_principal DESC, ip.id_imagen LIMIT 1) AS imagen,
      'producto' AS tipo
     FROM productos p JOIN emprendedores e ON e.id_emprendedor=p.id_emprendedor
     WHERE e.id_usuario=? AND p.estado<>'inactivo' ORDER BY p.fecha_publicacion DESC LIMIT 100`,
    [req.user.id]
  );
  const [services] = await pool.execute(
    `SELECT s.id_servicio AS id, s.nombre, s.precio, s.estado,
      s.contacto_nombre, s.contacto_correo, s.contacto_telefono, s.contacto_otro,
      (SELECT im.url_imagen FROM imagenes_servicios im WHERE im.id_servicio=s.id_servicio ORDER BY im.id_imagen DESC LIMIT 1) AS imagen,
      'servicio' AS tipo
     FROM servicios s JOIN emprendedores e ON e.id_emprendedor=s.id_emprendedor
     WHERE e.id_usuario=? AND s.estado<>'inactivo' ORDER BY s.fecha_publicacion DESC LIMIT 100`,
    [req.user.id]
  );
  res.json([...products, ...services].map((row) => ({
    ...row,
    imagen_credito: catalogImageCredit(row.tipo, row.id, row.imagen),
  })));
}));

app.delete('/api/my-listings/:type/:id', auth, asyncRoute(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1 || !['producto', 'servicio'].includes(req.params.type)) {
    return res.status(400).json({ message: 'La publicación indicada no es válida.' });
  }
  const isProduct = req.params.type === 'producto';
  const table = isProduct ? 'productos' : 'servicios';
  const idColumn = isProduct ? 'id_producto' : 'id_servicio';
  const [result] = await pool.execute(
    `UPDATE ${table} item
     JOIN emprendedores e ON e.id_emprendedor=item.id_emprendedor
     SET item.estado='inactivo'
     WHERE item.${idColumn}=? AND e.id_usuario=? AND item.estado<>'inactivo'`,
    [id, req.user.id]
  );
  if (!result.affectedRows) return res.status(404).json({ message: 'No se encontró una publicación activa de tu cuenta.' });
  res.json({ message: 'La publicación se retiró del catálogo.' });
}));

app.get('/api/favorites', auth, asyncRoute(async (req, res) => {
  const [rows] = await pool.execute(
    `SELECT f.id_favorito, f.id_producto, f.id_servicio,
      COALESCE(p.nombre, s.nombre) AS nombre, COALESCE(p.precio, s.precio) AS precio,
      COALESCE(e1.nombre_negocio, e2.nombre_negocio) AS nombre_negocio
     FROM favoritos f
     LEFT JOIN productos p ON p.id_producto=f.id_producto
     LEFT JOIN emprendedores e1 ON e1.id_emprendedor=p.id_emprendedor
     LEFT JOIN servicios s ON s.id_servicio=f.id_servicio
     LEFT JOIN emprendedores e2 ON e2.id_emprendedor=s.id_emprendedor
     WHERE f.id_usuario=? ORDER BY f.fecha_agregado DESC`,
    [req.user.id]
  );
  res.json(rows);
}));

app.delete('/api/favorites/:id', auth, asyncRoute(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'El favorito indicado no es válido.' });
  const [result] = await pool.execute(
    'DELETE FROM favoritos WHERE id_favorito=? AND id_usuario=?',
    [id, req.user.id]
  );
  if (!result.affectedRows) return res.status(404).json({ message: 'No se encontró ese favorito en tu cuenta.' });
  res.json({ message: 'Se quitó de tus favoritos.' });
}));

app.post('/api/favorites', auth, asyncRoute(async (req, res) => {
  const productId = req.body.id_producto ? Number(req.body.id_producto) : null;
  const serviceId = req.body.id_servicio ? Number(req.body.id_servicio) : null;
  if ((!productId && !serviceId) || (productId && serviceId)) {
    return res.status(400).json({ message: 'Indica un solo producto o servicio para guardar.' });
  }
  const column = productId ? 'id_producto' : 'id_servicio';
  const id = productId || serviceId;
  const [existing] = await pool.execute(
    `SELECT id_favorito FROM favoritos WHERE id_usuario=? AND ${column}=? LIMIT 1`,
    [req.user.id, id]
  );
  if (existing[0]) {
    await pool.execute('DELETE FROM favoritos WHERE id_favorito=? AND id_usuario=?', [existing[0].id_favorito, req.user.id]);
    return res.json({ favorite: false });
  }
  const [result] = await pool.execute(
    `INSERT INTO favoritos (id_usuario, ${column}) SELECT ?, ? WHERE EXISTS (SELECT 1 FROM ${productId ? 'productos' : 'servicios'} WHERE ${productId ? 'id_producto' : 'id_servicio'}=?)`,
    [req.user.id, id, id]
  );
  if (!result.affectedRows) return res.status(404).json({ message: 'El producto o servicio ya no existe.' });
  res.status(201).json({ favorite: true });
}));

app.post('/api/reviews', auth, asyncRoute(async (req, res) => {
  const productId = req.body.id_producto ? Number(req.body.id_producto) : null;
  const serviceId = req.body.id_servicio ? Number(req.body.id_servicio) : null;
  const rating = Number(req.body.calificacion);
  const comment = String(req.body.comentario || '').trim();
  if ((!productId && !serviceId) || (productId && serviceId) || !Number.isInteger(rating) || rating < 1 || rating > 5 || !comment || comment.length > 500) {
    return res.status(400).json({ message: 'Completa una calificación válida y un comentario de hasta 500 caracteres.' });
  }
  await pool.execute(
    'INSERT INTO resenas (id_cliente, id_producto, id_servicio, calificacion, comentario) VALUES (?, ?, ?, ?, ?)',
    [req.user.id, productId, serviceId, rating, comment]
  );
  res.status(201).json({ message: 'Tu opinión quedó guardada.' });
}));

app.post('/api/reservations', auth, asyncRoute(async (req, res) => {
  const serviceId = Number(req.body.id_servicio);
  const date = new Date(req.body.fecha_reserva);
  const notes = String(req.body.observaciones || '').trim();
  if (!Number.isInteger(serviceId) || serviceId < 1 || Number.isNaN(date.getTime()) || date <= new Date()) {
    return res.status(400).json({ message: 'Elige una fecha futura válida para reservar.' });
  }
  const [services] = await pool.execute(
    'SELECT id_servicio, precio FROM servicios WHERE id_servicio=? AND estado=\'disponible\'',
    [serviceId]
  );
  if (!services[0]) return res.status(404).json({ message: 'El servicio ya no está disponible.' });
  const [result] = await pool.execute(
    'INSERT INTO reservas (id_cliente, id_servicio, fecha_reserva, observaciones, precio) VALUES (?, ?, ?, ?, ?)',
    [req.user.id, serviceId, date, notes, services[0].precio]
  );
  res.status(201).json({ message: 'Reserva registrada.', id_reserva: result.insertId });
}));

app.post('/api/plans/checkout', auth, asyncRoute(async (req, res) => {
  const plan = String(req.body?.plan || '');
  if (!Object.hasOwn(plans, plan)) return res.status(400).json({ message: 'Selecciona uno de los planes pagos disponibles.' });
  if (!process.env.STRIPE_SECRET_KEY || !process.env.STRIPE_WEBHOOK_SECRET) {
    throw Object.assign(new Error('Los pagos aún no están configurados. Contacta al administrador de Conectapp.'), { status: 503 });
  }
  const appBaseUrl = String(process.env.APP_BASE_URL || '').trim();
  let baseUrl;
  try {
    baseUrl = new URL(appBaseUrl);
  } catch {
    throw Object.assign(new Error('Configura APP_BASE_URL con la dirección pública de Conectapp antes de activar pagos.'), { status: 503 });
  }
  if (!['https:', 'http:'].includes(baseUrl.protocol)
    || (baseUrl.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(baseUrl.hostname))) {
    throw Object.assign(new Error('APP_BASE_URL debe usar HTTPS para procesar pagos.'), { status: 503 });
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [users] = await connection.execute(
      `SELECT u.correo, e.nombre_negocio
       FROM usuarios u LEFT JOIN emprendedores e ON e.id_usuario=u.id_usuario
       WHERE u.id_usuario=? AND u.estado='activo' FOR UPDATE`,
      [req.user.id]
    );
    if (!users[0]) throw Object.assign(new Error('La cuenta ya no está activa.'), { status: 401 });
    const businessName = String(users[0].nombre_negocio || req.body?.nombre_negocio || '').trim().slice(0, 150);
    if (!businessName) {
      throw Object.assign(new Error('Escribe el nombre de tu tienda para continuar con la suscripción.'), { status: 400 });
    }

    const [subscriptions] = await connection.execute(
      `SELECT plan, estado, stripe_session_id FROM suscripciones_planes
       WHERE id_usuario=? AND estado IN ('checkout_pending', 'active', 'trialing', 'past_due', 'unpaid', 'incomplete', 'paused')
       ORDER BY fecha_creacion DESC, id_suscripcion DESC FOR UPDATE`,
      [req.user.id]
    );
    if (subscriptions.some((existing) => existing.estado !== 'checkout_pending' || !existing.stripe_session_id)) {
      throw Object.assign(new Error('Ya tienes una suscripción o un pago en curso. Revísalo desde Mi cuenta antes de contratar otro plan.'), { status: 409 });
    }
    let openSession = null;
    for (const existing of subscriptions) {
      const previousSession = await stripeRequest(`/checkout/sessions/${encodeURIComponent(existing.stripe_session_id)}`);
      if (previousSession.status === 'expired') {
        await connection.execute(
          "UPDATE suscripciones_planes SET estado='expired' WHERE stripe_session_id=? AND estado='checkout_pending'",
          [existing.stripe_session_id]
        );
        continue;
      }
      if (previousSession.status === 'open' && existing.plan === plan && isStripeUrl(previousSession.url) && !openSession) {
        openSession = previousSession;
        continue;
      }
      throw Object.assign(new Error('Ya tienes un pago en curso. Continúa con el plan anterior o espera su confirmación antes de elegir otro.'), { status: 409 });
    }
    if (openSession) {
      await connection.commit();
      return res.status(200).json({ url: openSession.url });
    }

    const amount = plans[plan];
    const paymentReference = crypto.randomUUID();
    const sessionParams = new URLSearchParams();
    sessionParams.set('mode', 'subscription');
    sessionParams.set('success_url', `${baseUrl.origin}/?checkout=success&session_id={CHECKOUT_SESSION_ID}#planes`);
    sessionParams.set('cancel_url', `${baseUrl.origin}/?checkout=cancel#planes`);
    sessionParams.set('payment_method_types[0]', 'card');
    sessionParams.set('client_reference_id', String(req.user.id));
    sessionParams.set('customer_email', users[0].correo);
    sessionParams.set('billing_address_collection', 'auto');
    sessionParams.set('line_items[0][price_data][currency]', 'usd');
    sessionParams.set('line_items[0][price_data][unit_amount]', String(amount.amountCents));
    sessionParams.set('line_items[0][price_data][product_data][name]', `Plan ${plan} · Conectapp`);
    sessionParams.set('line_items[0][price_data][product_data][description]', `Suscripción mensual para la tienda ${businessName}`);
    sessionParams.set('line_items[0][price_data][recurring][interval]', 'month');
    sessionParams.set('line_items[0][quantity]', '1');
    sessionParams.set('metadata[user_id]', String(req.user.id));
    sessionParams.set('metadata[plan]', plan);
    sessionParams.set('metadata[business_name]', businessName);
    sessionParams.set('metadata[payment_reference]', paymentReference);
    sessionParams.set('subscription_data[metadata][user_id]', String(req.user.id));
    sessionParams.set('subscription_data[metadata][plan]', plan);
    sessionParams.set('subscription_data[metadata][business_name]', businessName);
    sessionParams.set('subscription_data[metadata][payment_reference]', paymentReference);
    const session = await stripeRequest('/checkout/sessions', {
      method: 'POST',
      body: sessionParams,
      idempotencyKey: `plan-checkout-${paymentReference}`,
    });
    if (!session.id || !isStripeUrl(session.url)) {
      throw Object.assign(new Error('Stripe devolvió un destino de pago no confiable.'), { status: 502 });
    }
    await connection.execute(
      `INSERT INTO suscripciones_planes
       (id_usuario, plan, monto, moneda, referencia_externa, stripe_session_id, estado)
       VALUES (?, ?, ?, 'USD', ?, ?, 'checkout_pending')`,
      [req.user.id, plan, amount.amount, paymentReference, session.id]
    );
    await connection.commit();
    res.status(201).json({ url: session.url });
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}));

app.get('/api/plans/subscription', auth, asyncRoute(async (req, res) => {
  const [rows] = await pool.execute(
    `SELECT plan, monto, moneda, estado, fecha_periodo_fin, cancelar_al_final, fecha_creacion
     FROM suscripciones_planes
     WHERE id_usuario=?
     ORDER BY fecha_creacion DESC, id_suscripcion DESC
     LIMIT 1`,
    [req.user.id]
  );
  res.json({ subscription: rows[0] || null });
}));

app.post('/api/plans/portal', auth, asyncRoute(async (req, res) => {
  const appBaseUrl = String(process.env.APP_BASE_URL || '').trim();
  let returnUrl;
  try {
    const baseUrl = new URL(appBaseUrl);
    if (!['https:', 'http:'].includes(baseUrl.protocol)
      || (baseUrl.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(baseUrl.hostname))) {
      throw new Error('invalid protocol');
    }
    returnUrl = `${baseUrl.origin}/#planes`;
  } catch {
    throw Object.assign(new Error('Configura APP_BASE_URL con una dirección HTTPS pública antes de administrar pagos.'), { status: 503 });
  }
  const [rows] = await pool.execute(
    `SELECT stripe_customer_id FROM suscripciones_planes
     WHERE id_usuario=? AND stripe_customer_id IS NOT NULL
     ORDER BY fecha_creacion DESC LIMIT 1`,
    [req.user.id]
  );
  if (!rows[0]) return res.status(404).json({ message: 'No encontramos una suscripción para administrar.' });
  const portalParams = new URLSearchParams({
    customer: rows[0].stripe_customer_id,
    return_url: returnUrl,
  });
  const portal = await stripeRequest('/billing_portal/sessions', {
    method: 'POST',
    body: portalParams,
  });
  if (!isStripeUrl(portal.url)) {
    throw Object.assign(new Error('Stripe no devolvió un enlace de administración válido.'), { status: 502 });
  }
  res.json({ url: portal.url });
}));

app.post('/api/plan-inquiries', asyncRoute(async (req, res) => {
  const { nombre, correo, plan } = req.body;
  if (!String(correo || '').match(/^[^\s@]+@[^\s@]+\.[^\s@]+$/) || !['Curioso', 'Emprende', 'En grande'].includes(plan)) {
    return res.status(400).json({ message: 'Escribe un correo válido y selecciona un plan disponible.' });
  }
  await pool.execute(
    'INSERT INTO solicitudes_planes (nombre, correo, plan) VALUES (?, ?, ?)',
    [String(nombre || '').trim().slice(0, 100), String(correo).trim().toLowerCase(), plan]
  );
  res.status(201).json({ message: 'Solicitud guardada. Te contactaremos pronto.' });
}));

app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'frontend', 'entrada.html')));
app.use(express.static(path.join(__dirname, 'frontend')));
app.get('/{*splat}', (_req, res) => res.sendFile(path.join(__dirname, 'frontend', 'index.html')));
app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(err.status || 500).json({ message: err.status ? err.message : 'Error interno del servidor. Revisa la configuración y los registros.' });
});

const port = Number(process.env.PORT || 3000);
app.listen(port, () => console.log(`Conectapp disponible en http://localhost:${port}`));
