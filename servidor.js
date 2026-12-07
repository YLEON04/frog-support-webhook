require('dotenv').config();
const express = require('express');
const path = require('path');
const { Pool } = require('pg');
const cors = require('cors');

const app = express();

// Compresión gzip de las respuestas: reduce 70-80% el ancho de banda de salida (Render cobra arriba de 5 GB/mes).
// Si la librería no está instalada, el servidor sigue funcionando sin comprimir.
try {
  app.use(require('compression')());
} catch (e) {
  console.warn('⚠️ compression no está instalada: las respuestas se envían sin comprimir');
}

app.use(express.json());
app.use(cors());
app.use(express.static(__dirname));

// ===== CACHÉ DE CONSULTAS =====
// Las respuestas GET de /api/* se reutilizan 2 minutos: si varias personas tienen el tablero abierto,
// Supabase responde una sola vez en lugar de una por persona (ahorra transferencia y registros).
// Cualquier escritura (webhook, corrección, instancias) vacía la caché para que los datos se vean al momento.
const CACHE_TTL_MS = 2 * 60 * 1000;
const apiCache = new Map();
const limpiarCache = () => apiCache.clear();

app.use((req, res, next) => {
  if (req.method !== 'GET' || !req.path.startsWith('/api/')) return next();
  const key = req.originalUrl;
  const hit = apiCache.get(key);
  if (hit && Date.now() - hit.t < CACHE_TTL_MS) {
    res.set('X-Cache', 'HIT');
    return res.status(200).type('application/json').send(hit.body);
  }
  const jsonOriginal = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode === 200) {
      if (apiCache.size > 300) apiCache.clear(); // evitar que crezca sin límite
      apiCache.set(key, { t: Date.now(), body: JSON.stringify(body) });
    }
    return jsonOriginal(body);
  };
  next();
});

app.use((req, res, next) => {
  if (req.method !== 'GET') {
    res.on('finish', () => { if (res.statusCode < 400) limpiarCache(); });
  }
  next();
});

// El botón "Actualizar" del tablero llama aquí para ver al momento cambios hechos directo en Supabase
app.post('/api/cache/limpiar', (req, res) => {
  limpiarCache();
  res.json({ ok: true });
});

// Configuración PostgreSQL
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 5,                          // conexiones simultáneas (suficiente para el plan gratis)
  connectionTimeoutMillis: 10000,  // si Supabase no responde en 10 s, se considera error
  idleTimeoutMillis: 30000,        // cerrar conexiones ociosas antes de que la red las corte
  keepAlive: true
});

// Si una conexión ociosa se cae (corte de red), registrarlo en lugar de tumbar el servidor
pool.on('error', (err) => {
  console.error('⚠️ Conexión a Supabase interrumpida:', err.code || err.message);
});

// Reintentos ante fallas momentáneas de red (ETIMEDOUT, ECONNRESET...).
// Hasta 3 intentos, esperando 1 s y 2 s entre ellos. Errores de SQL no se reintentan.
const ERRORES_TRANSITORIOS = ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', '57P01', '08006', '08001'];
const esTransitorio = (err) =>
  ERRORES_TRANSITORIOS.includes(err.code) ||
  /timeout|terminated unexpectedly|Connection terminated/i.test(err.message || '');
const queryOriginal = pool.query.bind(pool);
pool.query = async (...args) => {
  for (let intento = 1; ; intento++) {
    try {
      return await queryOriginal(...args);
    } catch (err) {
      if (intento >= 3 || !esTransitorio(err)) throw err;
      console.warn(`🔁 Supabase no respondió (${err.code || err.message}), reintento ${intento + 1} de 3…`);
      await new Promise(r => setTimeout(r, intento * 1000));
    }
  }
};

// ===== Estados especiales por NOMBRE (no por ID fijo) =====
// Los IDs de estatus dependen de cada instalación de Support Candy; aquí se buscan por nombre en sc_statuses
const SQL_CERRADO_IDS = `(SELECT status_id FROM sc_statuses WHERE lower(trim(status_name_es)) = 'cerrado')`;
const SQL_SPAM_IDS = `(SELECT status_id FROM sc_statuses WHERE lower(trim(status_name_es)) = 'spam')`;
// Otras áreas: todo lo que no es Sin asignar, Con cliente, CAU, Cerrado ni Spam
// (En validación, En programación, En consultoría, En ventas o negociación)
const SQL_OTRAS_AREAS_IDS = `(SELECT status_id FROM sc_statuses
  WHERE lower(trim(status_name_es)) NOT IN ('sin asignar', 'con cliente', 'cau', 'cerrado', 'spam'))`;

let estadosCache = null;
let estadosCacheAt = 0;
const getEstadosEspeciales = async () => {
  if (estadosCache && Date.now() - estadosCacheAt < 5 * 60 * 1000) return estadosCache;
  const r = await pool.query('SELECT status_id, status_name_es FROM sc_statuses');
  const cerrado = new Set();
  const spam = new Set();
  r.rows.forEach(row => {
    const n = (row.status_name_es || '').toLowerCase().trim();
    if (n === 'cerrado') cerrado.add(String(row.status_id));
    if (n === 'spam') spam.add(String(row.status_id));
  });
  estadosCache = { cerrado, spam };
  estadosCacheAt = Date.now();
  return estadosCache;
};

// Helper para convertir fechas inválidas a null
const fixDate = (dateStr) => {
  if (!dateStr || dateStr.includes('0000-00-00')) {
    return null;
  }
  return dateStr;
};

// Helper para campos multi-select (ej. cust_41 Impacto): guarda siempre como "6|7"
const normalizeMulti = (value) => {
  if (value === undefined || value === null || value === '') return null;
  const ids = Array.isArray(value)
    ? value
    : value.toString().split(/[^0-9]+/);
  const clean = ids.map(v => v.toString().trim()).filter(v => v !== '');
  return clean.length ? clean.join('|') : null;
};

// WEBHOOK: Recibir datos de Support Candy
app.post('/webhook/support-candy', async (req, res) => {
  try {
    const data = req.body;
    console.log('✅ Webhook recibido');
    
    const ticket = data.ticket || (data.payload && data.payload.ticket);
    const rawChange = data.data || (data.payload && data.payload.data) || {};

    // Tipo de evento según la URL del webhook (?evento=...).
    // Sin parámetro se asume cambio de estado (compatibilidad con el webhook actual).
    // Solo los cambios de estado alimentan previous/new status y el histórico.
    const evento = (req.query.evento || 'estado').toString().toLowerCase();
    const esCambioEstado = evento === 'estado';
    const changeData = esCambioEstado ? rawChange : {};
    {
      const tk = data.ticket || (data.payload && data.payload.ticket) || {};
      console.log(`📌 Evento: ${evento} · ticket #${tk.id || '?'} · status ${tk.status || '-'} · agente ${tk.assigned_agent || '-'}`);
    }

    // Diagnóstico de webhooks de campos: qué llega realmente
    if (evento !== 'estado') {
      const t = data.ticket || (data.payload && data.payload.ticket) || {};
      console.log(`🔎 [${evento}] ticket #${t.id} · cust_44 en payload: ${JSON.stringify(t.cust_44)} · data: ${JSON.stringify(rawChange).slice(0, 500)}`);
    }

    if (!ticket) {
      console.log('⚠️ Estructura inválida - no hay ticket');
      return res.json({ success: false, message: 'Estructura inválida' });
    }

    const query = `
      INSERT INTO support_candy_tickets 
      (ticket_id, is_active, customer, subject, status, priority, category, assigned_agent, 
       date_created, date_updated, agent_created, ip_address, source, browser, os, prev_assignee, 
       date_closed, user_type, last_reply_on, last_reply_by, last_reply_source, auth_code, tags, 
       live_agents, misc, frd, ard, cd, cg, cust_26, cust_28, cust_29, cust_30, cust_31, cust_32, 
       cust_33, cust_34, pin, rating, sf_feedback, sf_date, sla, od_count, od_email, sla_policy, 
       time_spent, cust_40, cust_41, cust_42, previous_status, new_status, data_json, cust_44)
      VALUES 
      ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, 
       $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36,
       $37, $38, $39, $40, $41, $42, $43, $44, $45, $46, $47, $48, $49, $50, $51, $52, $53)
     ON CONFLICT (ticket_id) DO UPDATE SET
        status = $5,
        priority = $6,
        subject = $4,
        assigned_agent = $8,
        category = $7,
        cust_41 = $48,
        cust_26 = $30,
        cust_44 = $53,
        date_updated = $10,
        last_reply_on = $19,
        last_reply_by = $20,
        previous_status = COALESCE($50, support_candy_tickets.previous_status),
        new_status = COALESCE($51, support_candy_tickets.new_status),
        data_json = $52;
    `;

    const values = [
      ticket.id, ticket.is_active || 0, ticket.customer || null, ticket.subject || '',
      ticket.status || null, ticket.priority || null, ticket.category || null, ticket.assigned_agent || null,
      fixDate(ticket.date_created), fixDate(ticket.date_updated), ticket.agent_created || null,
      ticket.ip_address || '', ticket.source || '', ticket.browser || '', ticket.os || '',
      ticket.prev_assignee || '', fixDate(ticket.date_closed), ticket.user_type || '',
      fixDate(ticket.last_reply_on), ticket.last_reply_by || null, ticket.last_reply_source || '',
      ticket.auth_code || '', ticket.tags || '', ticket.live_agents || '', ticket.misc || '',
      ticket.frd || null, ticket.ard || null, ticket.cd || null, ticket.cg || null,
      ticket.cust_26 || '', ticket.cust_28 || '', ticket.cust_29 || '', ticket.cust_30 || '',
      ticket.cust_31 || '', ticket.cust_32 || '', ticket.cust_33 || '', fixDate(ticket.cust_34),
      ticket.pin || 0, ticket.rating || 0, ticket.sf_feedback || '', fixDate(ticket.sf_date),
      fixDate(ticket.sla), ticket.od_count || 0, ticket.od_email || 0, ticket.sla_policy || 0,
      ticket.time_spent || '', ticket.cust_40 || null, normalizeMulti(ticket.cust_41), ticket.cust_42 || '',
      changeData.previous || null, changeData.new || null, JSON.stringify(data),
      normalizeMulti(ticket.cust_44)
    ];

    // Etapa de actualización (cust_44) antes de guardar, para detectar si cambió
    const prevEtapaResult = await pool.query(
      'SELECT cust_44 FROM support_candy_tickets WHERE ticket_id = $1', [ticket.id]
    );
    const etapaAnterior = prevEtapaResult.rows.length ? (prevEtapaResult.rows[0].cust_44 || null) : null;
    const etapaNueva = normalizeMulti(ticket.cust_44);

    try {
      await pool.query(query, values);
    } catch (err) {
      // Un campo de fecha llegó a una columna que en la base es numérica (pasa con sla, sf_date o cust_34).
      // Se reintenta sin esos campos para no perder el resto del ticket (estado, agente, impacto...).
      if (['22P02', '22007', '22008'].includes(err.code)) {
        console.warn(`⚠️ Ticket #${ticket.id}: un campo de fecha no coincide con su columna (${err.message}). Se guarda sin cust_34, sf_date ni sla.`);
        const sinFechasOpcionales = [...values];
        [36, 40, 41].forEach(i => { sinFechasOpcionales[i] = null; }); // cust_34, sf_date, sla
        await pool.query(query, sinFechasOpcionales);
      } else {
        throw err;
      }
    }

    // GUARDAR EN BITÁCORA DE ETAPAS (solo si la etapa cambió)
    if (etapaNueva && etapaNueva !== etapaAnterior) {
      const agentIdEtapa = ticket.assigned_agent ? ticket.assigned_agent.toString().split('|')[0] : null;
      await pool.query(
        `INSERT INTO ticket_stage_history (ticket_id, previous_stage, new_stage, agent_id)
         VALUES ($1, $2, $3, $4)`,
        [ticket.id, etapaAnterior, etapaNueva, agentIdEtapa]
      );
      console.log(`🔄 Etapa de actualización: ${etapaAnterior || '-'} → ${etapaNueva}`);
    }
    
    // GUARDAR EN HISTÓRICO
    if (changeData.previous && changeData.new) {
      const agentId = ticket.assigned_agent ? ticket.assigned_agent.toString().split('|')[0] : null;

      // Hora del cambio: se usa date_updated de Support Candy si es reciente (máx. 10 min atrás).
      // Así el retraso del webhook (Render dormido) no altera los tiempos.
      // Si no es confiable, se usa la hora de llegada del webhook (NOW()).
      let eventTime = null;
      const updated = fixDate(ticket.date_updated);
      if (updated) {
        const diffMs = Date.now() - new Date(updated.toString().replace(' ', 'T') + 'Z').getTime();
        if (!isNaN(diffMs) && diffMs >= -2 * 60 * 1000 && diffMs <= 10 * 60 * 1000) {
          eventTime = updated;
        }
      }

      await pool.query(
        `INSERT INTO ticket_state_history (ticket_id, previous_status, new_status, agent_id, changed_at) 
         VALUES ($1, $2, $3, $4, COALESCE($5, NOW()))`,
        [ticket.id, changeData.previous, changeData.new, agentId, eventTime]
      );
    }

    console.log('✅ Datos guardados en PostgreSQL');
    res.json({ success: true, message: 'Datos guardados correctamente' });

  } catch (error) {
    console.error('❌ Error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// Función helper para construir WHERE con filtro de fechas
// Cuenta los tickets cuya fecha de modificación (en hora de México) esté entre las fechas elegidas.
// date_updated se guarda en UTC: sin convertirla, un ticket modificado el viernes a las 7 PM
// quedaba en "sábado" y uno del domingo a las 8 PM entraba como "lunes".
const getDateFilter = (startDate, endDate) => {
  const fechaOk = (f) => /^\d{4}-\d{2}-\d{2}$/.test(f || '');
  if (!fechaOk(startDate) || !fechaOk(endDate)) return '';
  return ` AND (t.date_updated AT TIME ZONE 'UTC' AT TIME ZONE 'America/Mexico_City')::date BETWEEN '${startDate}' AND '${endDate}'`;
};

// API: Obtener KPIs principales
app.get('/api/kpis', async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    const dateFilter = getDateFilter(startDate, endDate);

    const result = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE status NOT IN ${SQL_CERRADO_IDS} AND status NOT IN ${SQL_SPAM_IDS}) as tickets_abiertos,
        COUNT(*) FILTER (WHERE status IN ${SQL_CERRADO_IDS}) as tickets_cerrados,
        COUNT(*) FILTER (WHERE status IN ${SQL_OTRAS_AREAS_IDS}) as tickets_otras_areas,
        COUNT(*) as total_tickets,
        ROUND(AVG(EXTRACT(EPOCH FROM (COALESCE(date_closed, date_updated) - date_created)) / 3600)::numeric, 1) as tiempo_promedio_horas
      FROM support_candy_tickets t
      WHERE ${CAU_AGENT_FILTER} ${dateFilter}
    `);

    // Nuevos: tickets CREADOS en el periodo (fecha de creación en hora de México),
    // aunque después se hayan modificado fuera del rango
    const fechaOk = (f) => /^\d{4}-\d{2}-\d{2}$/.test(f || '');
    const filtroCreacion = fechaOk(startDate) && fechaOk(endDate)
      ? ` AND (t.date_created AT TIME ZONE 'UTC' AT TIME ZONE 'America/Mexico_City')::date BETWEEN '${startDate}' AND '${endDate}'`
      : '';
    const nuevos = await pool.query(`
      SELECT COUNT(*) AS tickets_nuevos
      FROM support_candy_tickets t
      WHERE t.date_created IS NOT NULL
        AND (t.status IS NULL OR t.status NOT IN ${SQL_SPAM_IDS})
        AND ${CAU_AGENT_FILTER} ${filtroCreacion}
    `);

    const row = result.rows[0];
    res.json({
      tickets_nuevos: parseInt(nuevos.rows[0].tickets_nuevos || 0),
      tickets_abiertos: parseInt(row.tickets_abiertos || 0),
      tickets_cerrados: parseInt(row.tickets_cerrados || 0),
      tickets_otras_areas: parseInt(row.tickets_otras_areas || 0),
      total_tickets: parseInt(row.total_tickets || 0),
      tiempo_promedio_horas: parseFloat(row.tiempo_promedio_horas || 0)
    });

  } catch (error) {
    console.error('❌ Error en KPIs:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// API: Obtener tickets por estado
app.get('/api/tickets-por-estado', async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    const dateFilter = getDateFilter(startDate, endDate);

    const result = await pool.query(`
      SELECT s.status_id, s.status_name_es, COUNT(DISTINCT t.ticket_id) as cantidad
      FROM sc_statuses s
      LEFT JOIN (
        SELECT t.ticket_id, t.status FROM support_candy_tickets t
        WHERE ${CAU_AGENT_FILTER} ${dateFilter}
      ) t ON t.status = s.status_id
      GROUP BY s.status_id, s.status_name_es
      ORDER BY s.status_id ASC
    `);

    res.json({
      labels: result.rows.map(r => r.status_name_es),
      data: result.rows.map(r => parseInt(r.cantidad || 0))
    });

  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// API: Obtener tickets por agente
app.get('/api/tickets-por-agente', async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    const dateFilter = getDateFilter(startDate, endDate);

    const result = await pool.query(`
      SELECT a.agent_id, a.agent_name, COUNT(DISTINCT t.ticket_id) as cantidad
      FROM sc_agents a
      LEFT JOIN (
        SELECT t.ticket_id, TRIM(ag.id) AS agent_id
        FROM support_candy_tickets t
        CROSS JOIN LATERAL unnest(string_to_array(t.assigned_agent::text, '|')) AS ag(id)
        WHERE 1 = 1 ${dateFilter}
      ) t ON t.agent_id = a.agent_id::text
      WHERE a.agent_id IN (22, 23, 17, 5, 3)
      GROUP BY a.agent_id, a.agent_name
      ORDER BY cantidad DESC
    `);

    res.json({
      labels: result.rows.map(r => r.agent_name),
      data: result.rows.map(r => parseInt(r.cantidad || 0))
    });

  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// API: Obtener tickets por categoría
app.get('/api/tickets-por-categoria', async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    const dateFilter = getDateFilter(startDate, endDate);

    const result = await pool.query(`
      SELECT c.category_id, c.category_name, COUNT(DISTINCT t.ticket_id) as cantidad
      FROM sc_categories c
      JOIN (
        SELECT t.ticket_id, t.category FROM support_candy_tickets t
        WHERE ${CAU_AGENT_FILTER} ${dateFilter}
      ) t ON t.category = c.category_id
      GROUP BY c.category_id, c.category_name
      ORDER BY cantidad DESC
    `);

    res.json({
      labels: result.rows.map(r => r.category_name),
      data: result.rows.map(r => parseInt(r.cantidad || 0))
    });

  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// API: Obtener tickets por instancia
app.get('/api/tickets-por-instancia', async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    const dateFilter = getDateFilter(startDate, endDate);

    const result = await pool.query(`
      SELECT t.cust_26, COUNT(DISTINCT t.ticket_id) as cantidad
      FROM support_candy_tickets t
      WHERE ${CAU_AGENT_FILTER} AND t.cust_26 IS NOT NULL AND t.cust_26 != '' ${dateFilter}
      GROUP BY t.cust_26
      ORDER BY cantidad DESC
      LIMIT 20
    `);

    res.json({
      labels: result.rows.map(r => r.cust_26),
      data: result.rows.map(r => parseInt(r.cantidad || 0))
    });

  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// API: Obtener tickets por impacto (cust_41, multi-select)
app.get('/api/tickets-por-impacto', async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    const dateFilter = getDateFilter(startDate, endDate);

    const result = await pool.query(`
      SELECT i.id, i.name, i.sort_order, COUNT(DISTINCT t.ticket_id) as cantidad
      FROM sc_impacts i
      LEFT JOIN (
        SELECT t.ticket_id, imp.val
        FROM support_candy_tickets t
        CROSS JOIN LATERAL regexp_split_to_table(t.cust_41::text, '[^0-9]+') AS imp(val)
        WHERE imp.val <> ''
          AND EXISTS (
            SELECT 1 FROM unnest(string_to_array(t.assigned_agent::text, '|')) AS ag(id)
            WHERE TRIM(ag.id) IN ('22', '23', '17', '5', '3')
          )
          ${dateFilter}
      ) t ON t.val::integer = i.id
      GROUP BY i.id, i.name, i.sort_order
      ORDER BY i.sort_order ASC
    `);

    res.json({
      labels: result.rows.map(r => r.name),
      data: result.rows.map(r => parseInt(r.cantidad || 0))
    });

  } catch (error) {
    console.error('Error en /api/tickets-por-impacto:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// Ticket de actualización de instancia: categoría "Actualización" o con Etapa de actualización (cust_44)
const ES_ACTUALIZACION = `(
  (t.cust_44 IS NOT NULL AND t.cust_44 <> '')
  OR EXISTS (
    SELECT 1 FROM sc_categories c_act
    WHERE c_act.category_id = t.category AND lower(c_act.category_name) LIKE 'actualizaci%'
  )
)`;

// API: Tickets abiertos con rezago (más de 3 días SIN contar el tiempo "Con cliente")
// No usa el filtro de fechas: siempre muestra lo que sigue abierto hoy
async function calcularRezagados() {
    // 1. Tickets abiertos del CAU con más de 3 días de antigüedad total
    //    (si el total no llega a 3 días, descontando al cliente tampoco llegará)
    const result = await pool.query(`
      SELECT DISTINCT ON (t.ticket_id)
        t.ticket_id, t.subject, t.cust_26, t.assigned_agent, t.date_created,
        s.status_name_es,
        ${ES_ACTUALIZACION} AS es_actualizacion
      FROM support_candy_tickets t
      LEFT JOIN sc_statuses s ON t.status = s.status_id
      WHERE t.status IS NOT NULL
        AND t.status NOT IN ${SQL_CERRADO_IDS}
        AND t.status NOT IN ${SQL_SPAM_IDS}
        AND t.date_created IS NOT NULL
        AND t.date_created <= NOW() - INTERVAL '3 days'
        AND EXISTS (
          SELECT 1 FROM unnest(string_to_array(t.assigned_agent::text, '|')) AS ag(id)
          WHERE TRIM(ag.id) IN ('22', '23', '17', '5', '3')
        )
      ORDER BY t.ticket_id, t.date_updated DESC
    `);

    const agentsResult = await pool.query('SELECT agent_id, agent_name FROM sc_agents');
    const agentMap = {};
    agentsResult.rows.forEach(a => { agentMap[a.agent_id.toString()] = a.agent_name; });

    // 2. Histórico de estados de esos tickets (una sola consulta)
    const ids = result.rows.map(r => r.ticket_id);
    const historyByTicket = {};
    if (ids.length > 0) {
      const hist = await pool.query(`
        SELECT tsh.ticket_id, tsh.changed_at,
               s_prev.status_name_es AS prev_name,
               s_new.status_name_es AS new_name
        FROM ticket_state_history tsh
        LEFT JOIN sc_statuses s_prev ON tsh.previous_status = s_prev.status_id
        LEFT JOIN sc_statuses s_new ON tsh.new_status = s_new.status_id
        WHERE tsh.ticket_id = ANY($1)
        ORDER BY tsh.ticket_id, tsh.changed_at ASC
      `, [ids]);
      hist.rows.forEach(h => {
        if (!historyByTicket[h.ticket_id]) historyByTicket[h.ticket_id] = [];
        historyByTicket[h.ticket_id].push(h);
      });
    }

    const normalize = (txt) => (txt || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
    const isCliente = (name) => normalize(name) === 'con cliente';
    const now = new Date();
    const DAY = 86400;

    // 3. Calcular tiempo total, tiempo con cliente y tiempo real de atención
    const tickets = result.rows.map(t => {
      const created = new Date(t.date_created);
      const totalSeconds = Math.max(0, (now - created) / 1000);
      const history = historyByTicket[t.ticket_id] || [];
      let clienteSeconds = 0;

      if (history.length > 0) {
        // Tramo inicial: desde la creación hasta el primer cambio
        if (isCliente(history[0].prev_name)) {
          clienteSeconds += Math.max(0, (new Date(history[0].changed_at) - created) / 1000);
        }
        // Cada estado dura hasta el siguiente cambio (o hasta hoy si es el actual)
        history.forEach((h, i) => {
          if (isCliente(h.new_name)) {
            const start = new Date(h.changed_at);
            const endT = history[i + 1] ? new Date(history[i + 1].changed_at) : now;
            clienteSeconds += Math.max(0, (endT - start) / 1000);
          }
        });
      }

      const atencionSeconds = Math.max(0, totalSeconds - clienteSeconds);
      const agentIds = t.assigned_agent
        ? t.assigned_agent.toString().split('|').map(v => v.trim()).filter(v => v !== '')
        : [];
      const agentNombres = agentIds.map(id => agentMap[id]).filter(Boolean);
      const dias = Math.round((atencionSeconds / DAY) * 10) / 10;

      return {
        id: t.ticket_id,
        subject: t.subject || '',
        instance: t.cust_26 || '-',
        status: t.status_name_es || '-',
        agent: agentNombres.length ? agentNombres.join(', ') : 'Sin asignar',
        agentes: agentNombres,
        dias,                                                      // sin contar tiempo con cliente
        diasTotales: Math.round((totalSeconds / DAY) * 10) / 10,
        diasCliente: Math.round((clienteSeconds / DAY) * 10) / 10,
        sinHistorico: history.length === 0,
        esActualizacion: !!t.es_actualizacion,
        // Actualizaciones: su ciclo normal es ~1 semana → alerta a los 7 días, crítico a los 14
        nivel: t.es_actualizacion ? (dias > 14 ? 'critico' : 'alerta') : (dias > 7 ? 'critico' : 'alerta')
      };
    })
    .filter(t => t.dias > (t.esActualizacion ? 7 : 3))
    .sort((a, b) => b.dias - a.dias);

    return tickets;
}

app.get('/api/tickets-rezagados', async (req, res) => {
  try {
    const tickets = await calcularRezagados();

    res.json({
      total: tickets.length,
      alerta: tickets.filter(t => t.nivel === 'alerta').length,   // 3 a 7 días
      critico: tickets.filter(t => t.nivel === 'critico').length, // más de 7 días
      tickets
    });

  } catch (error) {
    console.error('Error en /api/tickets-rezagados:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// API: Rendimiento por agente (usa el filtro de fechas)
app.get('/api/rendimiento-agentes', async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    const dateFilter = getDateFilter(startDate, endDate);
    const CAU_AGENTS = ['22', '23', '17', '5', '3'];

    const agentsResult = await pool.query(
      'SELECT agent_id, agent_name FROM sc_agents WHERE agent_id IN (22, 23, 17, 5, 3)'
    );

    // Base por agente
    const stats = {};
    agentsResult.rows.forEach(a => {
      stats[a.agent_id.toString()] = {
        agentId: a.agent_id,
        agent: a.agent_name,
        asignados: 0,
        cerrados: 0,
        abiertos: 0,
        reaccionSegundos: [],
        rezagados: 0
      };
    });

    // 1. Tickets del periodo (asignados, cerrados, abiertos)
    const ticketsResult = await pool.query(`
      SELECT DISTINCT ON (t.ticket_id) t.ticket_id, t.status, t.assigned_agent,
        ${ES_ACTUALIZACION} AS es_actualizacion
      FROM support_candy_tickets t
      WHERE t.assigned_agent IS NOT NULL ${dateFilter}
      ORDER BY t.ticket_id, t.date_updated DESC
    `);

    const estadosEsp = await getEstadosEspeciales();
    const currentAgentByTicket = {};
    const actualizacionIds = new Set();
    ticketsResult.rows.forEach(t => {
      if (t.es_actualizacion) actualizacionIds.add(t.ticket_id.toString());
      const ids = t.assigned_agent.toString().split('|').map(v => v.trim());
      currentAgentByTicket[t.ticket_id] = ids[0];
      ids.filter(id => CAU_AGENTS.includes(id) && stats[id]).forEach(id => {
        const st = String(t.status);
        if (estadosEsp.spam.has(st)) return; // spam no cuenta
        stats[id].asignados++;
        if (estadosEsp.cerrado.has(st)) stats[id].cerrados++;
        else stats[id].abiertos++;
      });
    });

    // 2. Tiempo de reacción: cuánto dura cada tramo en CAU antes de que el agente lo mueva
    const ticketIds = ticketsResult.rows.map(t => t.ticket_id);
    if (ticketIds.length > 0) {
      const hist = await pool.query(`
        SELECT tsh.ticket_id, tsh.agent_id, tsh.changed_at, s_new.status_name_es AS new_name
        FROM ticket_state_history tsh
        LEFT JOIN sc_statuses s_new ON tsh.new_status = s_new.status_id
        WHERE tsh.ticket_id = ANY($1)
        ORDER BY tsh.ticket_id, tsh.changed_at ASC
      `, [ticketIds]);

      const byTicket = {};
      hist.rows.forEach(h => {
        if (!byTicket[h.ticket_id]) byTicket[h.ticket_id] = [];
        byTicket[h.ticket_id].push(h);
      });

      const normalize = (txt) => (txt || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();

      Object.keys(byTicket).forEach(ticketId => {
        // Las actualizaciones tienen su propio ciclo: no cuentan en la reacción
        if (actualizacionIds.has(ticketId.toString())) return;
        const rows = byTicket[ticketId];
        rows.forEach((row, i) => {
          const next = rows[i + 1];
          // Solo tramos en CAU ya terminados (el agente ya lo movió)
          if (normalize(row.new_name) !== 'cau' || !next) return;
          const agentId = (next.agent_id || currentAgentByTicket[ticketId] || '').toString().trim();
          if (!stats[agentId]) return;
          const seconds = (new Date(next.changed_at) - new Date(row.changed_at)) / 1000;
          if (seconds >= 0) stats[agentId].reaccionSegundos.push(seconds);
        });
      });
    }

    // 3. Rezagados actuales (misma lógica que la gráfica de rezago)
    const rezagados = await calcularRezagados();
    const nameToId = {};
    Object.values(stats).forEach(s => { nameToId[s.agent] = s.agentId.toString(); });
    rezagados.forEach(t => {
      (t.agentes || [t.agent]).forEach(nombre => {
        const id = nameToId[nombre];
        if (id && stats[id]) stats[id].rezagados++;
      });
    });

    // 4. Resultado
    const agentes = Object.values(stats).map(s => {
      const n = s.reaccionSegundos.length;
      const promedio = n ? s.reaccionSegundos.reduce((a, b) => a + b, 0) / n : null;
      return {
        agent: s.agent,
        asignados: s.asignados,
        cerrados: s.cerrados,
        abiertos: s.abiertos,
        tasaCierre: s.asignados ? Math.round((s.cerrados / s.asignados) * 100) : 0,
        reaccionHoras: promedio !== null ? Math.round((promedio / 3600) * 10) / 10 : null,
        tramosMedidos: n,
        rezagados: s.rezagados
      };
    }).sort((a, b) => b.cerrados - a.cerrados);

    res.json({ agentes });

  } catch (error) {
    console.error('Error en /api/rendimiento-agentes:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// ===== Helpers compartidos para análisis =====
const CAU_AGENT_IDS = ['22', '23', '17', '5', '3'];
const normalizeTxt = (txt) => (txt || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
const grupoEstado = (statusName) => {
  const n = normalizeTxt(statusName);
  if (n === 'sin asignar') return 'espera';
  if (n === 'cau') return 'cau';
  if (n === 'con cliente') return 'cliente';
  if (n === 'cerrado') return 'cerrado';
  return 'otras';
};
// Filtro exacto de agentes del CAU (evita que 5 coincida con 25)
// Tickets del CAU: asignados a alguien del equipo, o todavía sin agente (recién creados, "Sin asignar")
const CAU_AGENT_FILTER = `(
  COALESCE(TRIM(t.assigned_agent::text), '') IN ('', '0')
  OR EXISTS (
    SELECT 1 FROM unnest(string_to_array(t.assigned_agent::text, '|')) AS ag(id)
    WHERE TRIM(ag.id) IN ('22', '23', '17', '5', '3')
  )
)`;
// Fecha local de México (las fechas se guardan en UTC)
const fechaMX = (col) => `to_char((${col} AT TIME ZONE 'UTC' AT TIME ZONE 'America/Mexico_City')::date, 'YYYY-MM-DD')`;

// API 1: Tendencia de tickets creados vs cerrados
// Por día si el rango es de hasta 45 días; por semana si es mayor
app.get('/api/tendencia-tickets', async (req, res) => {
  try {
    const { startDate, endDate } = req.query;

    const result = await pool.query(`
      SELECT DISTINCT ON (t.ticket_id)
        t.ticket_id,
        ${fechaMX('t.date_created')} AS creado,
        CASE WHEN t.status IN ${SQL_CERRADO_IDS} THEN ${fechaMX('COALESCE(t.date_closed, t.date_updated)')} END AS cerrado
      FROM support_candy_tickets t
      WHERE t.date_created IS NOT NULL
        AND (t.status IS NULL OR t.status NOT IN ${SQL_SPAM_IDS})
        AND ${CAU_AGENT_FILTER}
      ORDER BY t.ticket_id, t.date_updated DESC
    `);

    const rows = result.rows;
    const hoyMX = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' });

    // Rango: el del filtro, o desde el primer ticket hasta hoy
    let desde = startDate;
    let hasta = endDate || hoyMX;
    if (!desde) {
      desde = rows.reduce((min, r) => (r.creado < min ? r.creado : min), hoyMX);
    }

    const toDate = (str) => new Date(str + 'T00:00:00Z');
    const toStr = (d) => d.toISOString().slice(0, 10);
    const spanDias = Math.round((toDate(hasta) - toDate(desde)) / 86400000) + 1;
    const porSemana = spanDias > 45;

    // Clave del bucket: el día, o el lunes de esa semana
    const bucketDe = (str) => {
      if (!porSemana) return str;
      const d = toDate(str);
      const dow = (d.getUTCDay() + 6) % 7; // lunes = 0
      d.setUTCDate(d.getUTCDate() - dow);
      return toStr(d);
    };

    // Crear todos los buckets del rango (incluye los que tienen 0)
    const buckets = {};
    const cursor = toDate(bucketDe(desde));
    const fin = toDate(hasta);
    while (cursor <= fin) {
      buckets[toStr(cursor)] = { creados: 0, cerrados: 0 };
      cursor.setUTCDate(cursor.getUTCDate() + (porSemana ? 7 : 1));
    }

    rows.forEach(r => {
      if (r.creado >= desde && r.creado <= hasta) {
        const b = bucketDe(r.creado);
        if (buckets[b]) buckets[b].creados++;
      }
      if (r.cerrado && r.cerrado >= desde && r.cerrado <= hasta) {
        const b = bucketDe(r.cerrado);
        if (buckets[b]) buckets[b].cerrados++;
      }
    });

    const keys = Object.keys(buckets).sort();
    const etiqueta = (k) => {
      const [y, m, d] = k.split('-');
      return porSemana ? `Sem. ${d}/${m}` : `${d}/${m}`;
    };

    const creados = keys.map(k => buckets[k].creados);
    const cerrados = keys.map(k => buckets[k].cerrados);

    res.json({
      granularidad: porSemana ? 'semana' : 'dia',
      labels: keys.map(etiqueta),
      creados,
      cerrados,
      totalCreados: creados.reduce((a, b) => a + b, 0),
      totalCerrados: cerrados.reduce((a, b) => a + b, 0)
    });

  } catch (error) {
    console.error('Error en /api/tendencia-tickets:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// API 2: ¿Dónde se van las horas? Tiempo promedio por estado (por ticket)
app.get('/api/tiempo-por-estado', async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    const dateFilter = getDateFilter(startDate, endDate);

    const hist = await pool.query(`
      SELECT tsh.ticket_id, tsh.changed_at, t.date_created,
             COALESCE(s_prev.status_name_es, 'Estado ' || tsh.previous_status) AS prev_name,
             COALESCE(s_new.status_name_es, 'Estado ' || tsh.new_status) AS new_name
      FROM ticket_state_history tsh
      JOIN (
        SELECT DISTINCT ON (t.ticket_id) t.ticket_id, t.date_created
        FROM support_candy_tickets t
        WHERE (t.status IS NULL OR t.status NOT IN ${SQL_SPAM_IDS})
          AND ${CAU_AGENT_FILTER}
          AND NOT ${ES_ACTUALIZACION}
          ${dateFilter}
        ORDER BY t.ticket_id, t.date_updated DESC
      ) t ON t.ticket_id = tsh.ticket_id
      LEFT JOIN sc_statuses s_prev ON tsh.previous_status = s_prev.status_id
      LEFT JOIN sc_statuses s_new ON tsh.new_status = s_new.status_id
      ORDER BY tsh.ticket_id, tsh.changed_at ASC
    `);

    const byTicket = {};
    hist.rows.forEach(h => {
      if (!byTicket[h.ticket_id]) byTicket[h.ticket_id] = [];
      byTicket[h.ticket_id].push(h);
    });

    const now = new Date();
    // estado -> { segundos por ticket }
    const porEstado = {};
    const sumar = (estado, ticketId, seconds) => {
      if (!estado || grupoEstado(estado) === 'cerrado' || seconds < 0) return;
      if (!porEstado[estado]) porEstado[estado] = {};
      porEstado[estado][ticketId] = (porEstado[estado][ticketId] || 0) + seconds;
    };

    Object.keys(byTicket).forEach(ticketId => {
      const rows = byTicket[ticketId];
      const created = new Date(rows[0].date_created);
      // Tramo inicial
      sumar(rows[0].prev_name || 'Sin asignar', ticketId, (new Date(rows[0].changed_at) - created) / 1000);
      // Tramos por cambio (el actual cuenta hasta hoy)
      rows.forEach((row, i) => {
        const next = rows[i + 1];
        const endT = next ? new Date(next.changed_at) : now;
        sumar(row.new_name, ticketId, (endT - new Date(row.changed_at)) / 1000);
      });
    });

    // Incluir todos los estados del catálogo (menos Cerrado y Spam), aunque tengan 0
    const catalogo = await pool.query('SELECT status_id, status_name_es FROM sc_statuses ORDER BY status_id');
    catalogo.rows.forEach(r => {
      const nombre = r.status_name_es;
      const g = grupoEstado(nombre);
      if (g === 'cerrado' || normalizeTxt(nombre) === 'spam') return;
      if (!porEstado[nombre]) porEstado[nombre] = {};
    });

    const estados = Object.keys(porEstado).map(estado => {
      const valores = Object.values(porEstado[estado]);
      const promedio = valores.length ? valores.reduce((a, b) => a + b, 0) / valores.length : 0;
      return {
        estado,
        grupo: grupoEstado(estado),
        promedioHoras: Math.round((promedio / 3600) * 10) / 10,
        tickets: valores.length
      };
    }).sort((a, b) => b.promedioHoras - a.promedioHoras);

    res.json({
      ticketsConHistorico: Object.keys(byTicket).length,
      estados
    });

  } catch (error) {
    console.error('Error en /api/tiempo-por-estado:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// API 3: Impacto por instancia (Stoppers primero)
app.get('/api/impacto-por-instancia', async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    const dateFilter = getDateFilter(startDate, endDate);

    const result = await pool.query(`
      SELECT t.cust_26 AS instancia, i.name AS impacto, i.sort_order,
             COUNT(DISTINCT t.ticket_id) AS cantidad
      FROM (
        SELECT DISTINCT ON (t.ticket_id) t.*
        FROM support_candy_tickets t
        WHERE (t.status IS NULL OR t.status NOT IN ${SQL_SPAM_IDS})
          AND t.cust_26 IS NOT NULL AND t.cust_26 <> ''
          AND ${CAU_AGENT_FILTER}
          ${dateFilter}
        ORDER BY t.ticket_id, t.date_updated DESC
      ) t
      CROSS JOIN LATERAL regexp_split_to_table(t.cust_41::text, '[^0-9]+') AS imp(val)
      JOIN sc_impacts i ON imp.val <> '' AND i.id = imp.val::integer
      GROUP BY t.cust_26, i.name, i.sort_order
    `);

    const impactosResult = await pool.query('SELECT name FROM sc_impacts ORDER BY sort_order');
    const impactos = impactosResult.rows.map(r => r.name);

    // instancia -> { impacto: cantidad }
    const mapa = {};
    result.rows.forEach(r => {
      if (!mapa[r.instancia]) mapa[r.instancia] = {};
      mapa[r.instancia][r.impacto] = parseInt(r.cantidad);
    });

    const stopperName = impactos.find(n => normalizeTxt(n) === 'stopper') || 'Stopper';

    // Ordenar: más Stoppers primero, luego más tickets en total
    const instancias = Object.keys(mapa).sort((a, b) => {
      const sa = mapa[a][stopperName] || 0;
      const sb = mapa[b][stopperName] || 0;
      if (sb !== sa) return sb - sa;
      const ta = Object.values(mapa[a]).reduce((x, y) => x + y, 0);
      const tb = Object.values(mapa[b]).reduce((x, y) => x + y, 0);
      return tb - ta;
    }).slice(0, 15);

    res.json({
      labels: instancias,
      datasets: impactos.map(nombre => ({
        impacto: nombre,
        data: instancias.map(inst => mapa[inst][nombre] || 0)
      }))
    });

  } catch (error) {
    console.error('Error en /api/impacto-por-instancia:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// API: Carga de trabajo actual por agente (para decidir a quién asignar)
// No usa el filtro de fechas: es la foto de hoy
// Peso de cada ticket abierto:
//   En CAU / Sin asignar → 1.0 (el agente tiene que actuar)
//   Otras áreas (validación, programación, etc.) → 0.5 (seguimiento)
//   Con cliente → 0.25 (esperando respuesta)
//   Extra: +1.0 si es Stopper, +0.5 si tiene rezago
// Carga de trabajo: solo pesa lo que el CAU está trabajando.
//   En CAU / Sin asignar → 1
//   En programación → 0 mientras desarrollo lo trabaja; 1 cuando lleva más de UMBRAL_PROGRAMACION_HORAS
//     (desarrollo entrega sin cambiar el estado, así que se toma como "probablemente entregado":
//      el CAU tiene que validar la corrección)
//   En validación, En ventas o negociación, En consultoría, Con cliente → 0 (no los trabaja el CAU)
//   Extra: +1 si es Stopper, +0.5 si tiene rezago (solo en tickets que sí suman carga)
const PESOS_CARGA = {
  cau: 1, espera: 1, programacionEntregada: 1,
  programacion: 0, validacion: 0, ventas: 0, consultoria: 0, cliente: 0, otras: 0,
  stopper: 1, rezago: 0.5
};
const UMBRAL_PROGRAMACION_HORAS = 30; // 3 días hábiles (L-V 9:00 a 19:00)

// Tipo de carga según el estado (por nombre)
const tipoCarga = (statusName) => {
  const n = normalizeTxt(statusName);
  const g = grupoEstado(statusName);
  if (g === 'espera' || g === 'cau') return 'cau';
  if (g === 'cliente') return 'cliente';
  if (n === 'en programacion') return 'programacion';
  if (n === 'en validacion') return 'validacion';
  if (n.startsWith('en ventas')) return 'ventas';
  if (n === 'en consultoria') return 'consultoria';
  return 'otras';
};
// Agentes que se muestran pero no se sugieren para asignar (la líder que asigna)
const NO_SUGERIR = ['3']; // Yazmin León
// Un ticket está "estancado en CAU" si lleva en CAU (horas hábiles, desde que entró por última vez)
// más que su meta de resolución del contrato: Stopper 4 h · Issue 24 h · Nice To Have 72 h.
// Nueva funcionalidad (sin SLA) se marca a partir de 72 h hábiles.
const ESTANCADO_SIN_SLA_HORAS = 72;
// Equidad: además de la carga actual, se toma en cuenta cuánto ha trabajado cada agente en el periodo.
// Puntaje de asignación = carga actual + PESO_PRODUCCION × tickets con movimiento en el periodo.
// Ejemplo: Jorge 1 pt + 5 tickets → 3.5 · Itzel 2 pts + 2 tickets → 3.0 → se sugiere Itzel.
const PESO_PRODUCCION = 0.5;

app.get('/api/carga-agentes', async (req, res) => {
  try {
    // Periodo para medir la producción: el del filtro; si es "Todo", los últimos 7 días
    const fechaOk = (f) => /^\d{4}-\d{2}-\d{2}$/.test(f || '');
    let { startDate, endDate } = req.query;
    if (!fechaOk(startDate) || !fechaOk(endDate)) {
      const hoyMX = new Date(Date.now() - 6 * 3600000);
      endDate = hoyMX.toISOString().slice(0, 10);
      startDate = new Date(hoyMX.getTime() - 6 * 86400000).toISOString().slice(0, 10);
    }
    const agentsResult = await pool.query(
      'SELECT agent_id, agent_name FROM sc_agents WHERE agent_id IN (22, 23, 17, 5, 3)'
    );

    const carga = {};
    agentsResult.rows.forEach(a => {
      carga[a.agent_id.toString()] = {
        agent: a.agent_name,
        asignable: !NO_SUGERIR.includes(a.agent_id.toString()),
        cau: 0, programacion: 0, programacionEntregada: 0, validacion: 0, ventas: 0,
        consultoria: 0, cliente: 0, otras: 0,
        stoppers: 0, rezagados: 0,
        abiertos: 0, puntos: 0,
        estancados: 0, horasCAUtotal: 0, horasCAUmax: 0,
        produccion: 0, cerradosPeriodo: 0
      };
    });

    const impactosResult = await pool.query('SELECT id, name, sort_order FROM sc_impacts');
    const impactoPorId = {};
    impactosResult.rows.forEach(r => { impactoPorId[r.id.toString()] = r; });

    const result = await pool.query(`
      SELECT DISTINCT ON (t.ticket_id)
        t.ticket_id, t.subject, t.cust_26, t.assigned_agent, t.cust_41, t.date_created, t.date_updated,
        s.status_name_es
      FROM support_candy_tickets t
      LEFT JOIN sc_statuses s ON t.status = s.status_id
      WHERE t.status IS NOT NULL
        AND t.status NOT IN ${SQL_CERRADO_IDS}
        AND t.status NOT IN ${SQL_SPAM_IDS}
        AND ${CAU_AGENT_FILTER}
      ORDER BY t.ticket_id, t.date_updated DESC
    `);

    // Desde cuándo está cada ticket en su estado actual (último cambio de estado registrado)
    const ids = result.rows.map(r => r.ticket_id);
    const ultimoCambio = {};
    if (ids.length) {
      const hist = await pool.query(`
        SELECT DISTINCT ON (ticket_id) ticket_id, changed_at
        FROM ticket_state_history
        WHERE ticket_id = ANY($1)
        ORDER BY ticket_id, changed_at DESC
      `, [ids]);
      hist.rows.forEach(h => { ultimoCambio[h.ticket_id] = h.changed_at; });
    }

    const rezagados = await calcularRezagados();
    const rezagoIds = new Set(rezagados.map(t => t.id.toString()));
    const now = new Date();
    const ticketsEnCAU = [];
    const ticketsProgramacion = [];

    result.rows.forEach(t => {
      const grupo = grupoEstado(t.status_name_es);
      if (grupo === 'cerrado') return;
      let tipo = tipoCarga(t.status_name_es);
      // En programación: ¿desarrollo ya lo entregó? (más tiempo que el umbral desde que entró)
      let horasEnProgramacion = null;
      if (tipo === 'programacion') {
        const desdeProg = ultimoCambio[t.ticket_id] || t.date_created;
        horasEnProgramacion = Math.round(horasHabiles(new Date(desdeProg), now) * 10) / 10;
      }
      const posibleEntrega = tipo === 'programacion' && horasEnProgramacion >= UMBRAL_PROGRAMACION_HORAS;
      const tipoPeso = posibleEntrega ? 'programacionEntregada' : tipo;

      const imps = (t.cust_41 || '').toString().split(/[^0-9]+/).filter(Boolean)
        .map(id => impactoPorId[id]).filter(Boolean).sort((a, b) => a.sort_order - b.sort_order);
      const impacto = imps[0] ? imps[0].name : 'Issue';
      const esStopper = normalizeTxt(impacto) === 'stopper';
      const conRezago = rezagoIds.has(t.ticket_id.toString());
      const sumaCarga = PESOS_CARGA[tipoPeso] > 0;

      // Tiempo en CAU (solo tickets en CAU): horas hábiles desde que entró al estado actual
      let horasEnCAU = null, meta = null, estancado = false;
      if (grupo === 'cau') {
        const desde = ultimoCambio[t.ticket_id] || t.date_created;
        horasEnCAU = Math.round(horasHabiles(new Date(desde), now) * 10) / 10;
        const clave = normalizeTxt(impacto);
        meta = Object.prototype.hasOwnProperty.call(SLA_RESOLUCION_HORAS, clave) ? SLA_RESOLUCION_HORAS[clave] : 24;
        if (meta === null) meta = ESTANCADO_SIN_SLA_HORAS;
        estancado = horasEnCAU > meta;
      }

      const agIds = (t.assigned_agent || '').toString().split('|').map(v => v.trim()).filter(id => carga[id]);
      agIds.forEach(id => {
        const c = carga[id];
        c[tipo]++;
        if (posibleEntrega) c.programacionEntregada++;
        c.abiertos++;
        c.puntos += PESOS_CARGA[tipoPeso];
        if (sumaCarga && esStopper) { c.stoppers++; c.puntos += PESOS_CARGA.stopper; }
        if (sumaCarga && conRezago) { c.rezagados++; c.puntos += PESOS_CARGA.rezago; }
        if (horasEnCAU !== null) {
          c.horasCAUtotal += horasEnCAU;
          c.horasCAUmax = Math.max(c.horasCAUmax, horasEnCAU);
          if (estancado) c.estancados++;
        }
      });

      if (tipo === 'programacion' && agIds.length) {
        ticketsProgramacion.push({
          id: t.ticket_id, subject: t.subject || '', instance: t.cust_26 || '-', impacto,
          horas: horasEnProgramacion, posibleEntrega, sinHistorico: !ultimoCambio[t.ticket_id],
          agentes: agIds.map(id => carga[id].agent)
        });
      }

      if (grupo === 'cau' && agIds.length) {
        ticketsEnCAU.push({
          id: t.ticket_id, subject: t.subject || '', instance: t.cust_26 || '-',
          impacto, horasEnCAU, meta, estancado, sinHistorico: !ultimoCambio[t.ticket_id],
          agentes: agIds.map(id => carga[id].agent)
        });
      }
    });

    // Producción: tickets con movimiento en el periodo (fecha de modificación en hora de México)
    const estadosEsp = await getEstadosEspeciales();
    const prod = await pool.query(`
      SELECT DISTINCT ON (t.ticket_id) t.ticket_id, t.assigned_agent, t.status
      FROM support_candy_tickets t
      WHERE (t.status IS NULL OR t.status NOT IN ${SQL_SPAM_IDS})
        AND ${CAU_AGENT_FILTER}
        ${getDateFilter(startDate, endDate)}
      ORDER BY t.ticket_id, t.date_updated DESC
    `);
    prod.rows.forEach(t => {
      (t.assigned_agent || '').toString().split('|').map(v => v.trim()).filter(id => carga[id]).forEach(id => {
        carga[id].produccion++;
        if (estadosEsp.cerrado.has(String(t.status))) carga[id].cerradosPeriodo++;
      });
    });

    const agentes = Object.values(carga)
      .map(c => ({
        ...c,
        puntajeAsignacion: Math.round((c.puntos + PESO_PRODUCCION * c.produccion) * 100) / 100,
        puntos: Math.round(c.puntos * 100) / 100,
        promedioHorasCAU: c.cau ? Math.round((c.horasCAUtotal / c.cau) * 10) / 10 : null,
        horasCAUmax: Math.round(c.horasCAUmax * 10) / 10,
        // % de sus tickets en CAU que ya pasaron su meta
        pctEstancados: c.cau ? Math.round((c.estancados / c.cau) * 100) : 0
      }))
      .sort((a, b) => (b.asignable - a.asignable) || (a.puntajeAsignacion - b.puntajeAsignacion) || (a.puntos - b.puntos));

    const primero = agentes.find(a => a.asignable);
    res.json({
      sugerido: primero ? primero.agent : null,
      pesos: PESOS_CARGA,
      pesoProduccion: PESO_PRODUCCION,
      umbralProgramacionHoras: UMBRAL_PROGRAMACION_HORAS,
      ticketsProgramacion: ticketsProgramacion.sort((a, b) => b.horas - a.horas),
      periodo: { startDate, endDate },
      agentes,
      ticketsEnCAU: ticketsEnCAU.sort((a, b) => (b.estancado - a.estancado) || (b.horasEnCAU / b.meta - a.horasEnCAU / a.meta))
    });

  } catch (error) {
    console.error('Error en /api/carga-agentes:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// API: Seguimiento de actualizaciones de instancia por etapa (cust_44)
// Muestra las abiertas y las cerradas en los últimos 14 días
app.get('/api/actualizaciones', async (req, res) => {
  try {
    const etapasResult = await pool.query('SELECT id, name, sort_order FROM sc_update_stages ORDER BY sort_order');
    const etapas = etapasResult.rows.map(e => ({ id: e.id.toString(), name: e.name, orden: e.sort_order }));
    const etapaMap = {};
    etapas.forEach(e => { etapaMap[e.id] = e; });

    // Etapa actual: si hay varias (multi-select), la más avanzada
    const etapaActualDe = (raw) => {
      if (!raw) return null;
      const ids = raw.toString().split(/[^0-9]+/).filter(v => v !== '');
      const conocidas = ids.map(id => etapaMap[id] || { id, name: `Etapa ${id}`, orden: 999 });
      return conocidas.sort((a, b) => b.orden - a.orden)[0] || null;
    };

    const result = await pool.query(`
      SELECT DISTINCT ON (t.ticket_id)
        t.ticket_id, t.subject, t.cust_26, t.cust_44, t.assigned_agent, t.status,
        t.date_created, t.date_closed, t.date_updated, s.status_name_es
      FROM support_candy_tickets t
      LEFT JOIN sc_statuses s ON t.status = s.status_id
      WHERE (t.status IS NULL OR t.status NOT IN ${SQL_SPAM_IDS})
        AND ${ES_ACTUALIZACION}
        AND (
          t.status IS NULL OR t.status NOT IN ${SQL_CERRADO_IDS}
          OR COALESCE(t.date_closed, t.date_updated) >= NOW() - INTERVAL '14 days'
        )
      ORDER BY t.ticket_id, t.date_updated DESC
    `);

    const agentsResult = await pool.query('SELECT agent_id, agent_name FROM sc_agents');
    const agentMap = {};
    agentsResult.rows.forEach(a => { agentMap[a.agent_id.toString()] = a.agent_name; });

    const ids = result.rows.map(r => r.ticket_id);
    const histByTicket = {};
    if (ids.length) {
      const hist = await pool.query(`
        SELECT ticket_id, new_stage, changed_at
        FROM ticket_stage_history
        WHERE ticket_id = ANY($1)
        ORDER BY ticket_id, changed_at ASC
      `, [ids]);
      hist.rows.forEach(h => {
        if (!histByTicket[h.ticket_id]) histByTicket[h.ticket_id] = [];
        histByTicket[h.ticket_id].push(h);
      });
    }

    const now = new Date();
    const DAY = 86400000;
    const redondear = (ms) => Math.round((ms / DAY) * 10) / 10;
    const estadosEsp = await getEstadosEspeciales();

    const tickets = result.rows.map(t => {
      const cerrado = estadosEsp.cerrado.has(String(t.status));
      const fin = cerrado ? new Date(t.date_closed || t.date_updated) : now;
      const created = new Date(t.date_created);
      const history = histByTicket[t.ticket_id] || [];
      const actual = etapaActualDe(t.cust_44);

      // Días por etapa según la bitácora
      const diasPorEtapa = {};
      history.forEach((h, i) => {
        const etapa = etapaActualDe(h.new_stage);
        if (!etapa) return;
        const inicio = new Date(h.changed_at);
        const hasta = history[i + 1] ? new Date(history[i + 1].changed_at) : fin;
        diasPorEtapa[etapa.id] = (diasPorEtapa[etapa.id] || 0) + Math.max(0, hasta - inicio);
      });
      Object.keys(diasPorEtapa).forEach(k => { diasPorEtapa[k] = redondear(diasPorEtapa[k]); });

      const ultimoCambio = history.length ? new Date(history[history.length - 1].changed_at) : null;
      const agentNombres = (t.assigned_agent ? t.assigned_agent.toString().split('|') : [])
        .map(v => agentMap[v.trim()]).filter(Boolean);

      return {
        id: t.ticket_id,
        subject: t.subject || '',
        instance: t.cust_26 || '-',
        status: t.status_name_es || '-',
        agent: agentNombres.length ? agentNombres.join(', ') : 'Sin asignar',
        cerrado,
        etapaActual: actual,
        diasEtapaActual: ultimoCambio ? redondear(Math.max(0, fin - ultimoCambio)) : null,
        diasTotales: redondear(Math.max(0, fin - created)),
        diasPorEtapa,
        sinHistorico: history.length === 0
      };
    })
    // Abiertas primero; dentro de cada grupo, las que llevan más tiempo
    .sort((a, b) => (a.cerrado - b.cerrado) || (b.diasTotales - a.diasTotales));

    res.json({ etapas, tickets });

  } catch (error) {
    console.error('Error en /api/actualizaciones:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// ===== SLA DE RESPUESTA Y DE RESOLUCIÓN =====
// Política de Frog ADN (respuesta): Stopper 4 h · Issue 24 h · Nice To Have 72 h · Nueva funcionalidad sin SLA
//   "Respuesta" = el ticket sale de "Sin asignar" (alguien lo toma).
// Resolución (contrato con el cliente): Stopper 4 h · Issue 24 h · Nice To Have 72 h · Nueva funcionalidad sin SLA
//   SLA cliente = desde la creación hasta Cerrado, con el reloj en pausa mientras el ticket está "Con cliente".
//   OLA CAU     = lo mismo, pero también en pausa mientras está en otras áreas (programación, validación...).
//                 Mide solo el tiempo que depende del CAU.
// Horas naturales. El filtro de fechas aplica sobre la fecha de CREACIÓN del ticket.
// ===== HORARIO DE SERVICIO (ITIL "service hours") =====
// El reloj del SLA solo corre de lunes a viernes de 9:00 a 19:00 (hora de México), sin días festivos.
// México (CDMX) está en UTC-6 todo el año desde 2022 (sin horario de verano).
const HORARIO_SERVICIO = { inicio: 9, fin: 19, dias: [1, 2, 3, 4, 5], offsetUTC: -6 };
// Si algún día los Stoppers se atienden con guardia 24/7 por ticket, cambiar a true
const STOPPER_24_7 = false;
// Festivos adicionales de la empresa (formato 'YYYY-MM-DD'), además de los oficiales
const FESTIVOS_EMPRESA = [];

const festivosCache = {};
const festivosOficiales = (anio) => {
  if (festivosCache[anio]) return festivosCache[anio];
  const iso = (m, d) => `${anio}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  // n-ésimo lunes del mes (n = 1, 2, 3...)
  const nLunes = (mes, n) => {
    const primero = new Date(Date.UTC(anio, mes - 1, 1)).getUTCDay();
    const dia = 1 + ((8 - primero) % 7) + (n - 1) * 7;
    return iso(mes, dia);
  };
  const lista = new Set([
    iso(1, 1),        // Año Nuevo
    nLunes(2, 1),     // Constitución (primer lunes de febrero)
    nLunes(3, 3),     // Natalicio de Benito Juárez (tercer lunes de marzo)
    iso(5, 1),        // Día del Trabajo
    iso(9, 16),       // Independencia
    nLunes(11, 3),    // Revolución (tercer lunes de noviembre)
    iso(12, 25),      // Navidad
    ...FESTIVOS_EMPRESA
  ]);
  if ((anio - 2024) % 6 === 0) lista.add(iso(10, 1)); // Transmisión del Poder Ejecutivo
  festivosCache[anio] = lista;
  return lista;
};

// Horas hábiles entre dos instantes (Date), según el horario de servicio
const horasHabiles = (inicio, fin) => {
  if (!(inicio instanceof Date)) inicio = new Date(inicio);
  if (!(fin instanceof Date)) fin = new Date(fin);
  if (!(fin > inicio)) return 0;
  const off = HORARIO_SERVICIO.offsetUTC * 3600000;
  // Trabajamos en "hora local" desplazando a UTC para usar getUTC*
  const ini = new Date(inicio.getTime() + off);
  const end = new Date(fin.getTime() + off);
  let total = 0;
  const dia = new Date(Date.UTC(ini.getUTCFullYear(), ini.getUTCMonth(), ini.getUTCDate()));
  while (dia <= end) {
    const iso = dia.toISOString().slice(0, 10);
    if (HORARIO_SERVICIO.dias.includes(dia.getUTCDay()) && !festivosOficiales(dia.getUTCFullYear()).has(iso)) {
      const abre = new Date(dia.getTime() + HORARIO_SERVICIO.inicio * 3600000);
      const cierra = new Date(dia.getTime() + HORARIO_SERVICIO.fin * 3600000);
      const desde = ini > abre ? ini : abre;
      const hasta = end < cierra ? end : cierra;
      if (hasta > desde) total += (hasta - desde) / 3600000;
    }
    dia.setUTCDate(dia.getUTCDate() + 1);
  }
  return total;
};

// Duración que cuenta para el SLA según el impacto
const horasSLA = (inicio, fin, claveImpacto) =>
  (STOPPER_24_7 && claveImpacto === 'stopper')
    ? Math.max(0, (new Date(fin) - new Date(inicio)) / 3600000)
    : horasHabiles(inicio, fin);

const SLA_HORAS = { 'stopper': 4, 'issue': 24, 'nice to have': 72, 'nueva funcionalidad': null };
const SLA_RESOLUCION_HORAS = { 'stopper': 4, 'issue': 24, 'nice to have': 72, 'nueva funcionalidad': null };
const SLA_EN_RIESGO = 0.75; // un ticket abierto está "en riesgo" al consumir el 75% de su meta

app.get('/api/sla', async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    const fechaValida = (f) => /^\d{4}-\d{2}-\d{2}$/.test(f || '');
    // Fecha de creación en hora de México (se guarda en UTC)
    const filtroCreacion = fechaValida(startDate) && fechaValida(endDate)
      ? ` AND (t.date_created AT TIME ZONE 'UTC' AT TIME ZONE 'America/Mexico_City')::date BETWEEN '${startDate}' AND '${endDate}'`
      : '';
    const estadosEsp = await getEstadosEspeciales();

    const impactos = await pool.query('SELECT id, name, sort_order FROM sc_impacts ORDER BY sort_order');
    const impactoPorId = {};
    impactos.rows.forEach(r => { impactoPorId[r.id.toString()] = r; });
    const issue = impactos.rows.find(r => normalizeTxt(r.name) === 'issue');

    const result = await pool.query(`
      SELECT DISTINCT ON (t.ticket_id)
        t.ticket_id, t.subject, t.cust_26, t.cust_41, t.assigned_agent, t.status, t.date_created,
        s.status_name_es
      FROM support_candy_tickets t
      LEFT JOIN sc_statuses s ON s.status_id = t.status
      WHERE t.date_created IS NOT NULL
        AND (t.status IS NULL OR t.status NOT IN ${SQL_SPAM_IDS})
        AND ${CAU_AGENT_FILTER}
        ${filtroCreacion}
      ORDER BY t.ticket_id, t.date_updated DESC
    `);

    // Histórico completo de estados de esos tickets
    const ids = result.rows.map(r => r.ticket_id);
    const historial = {};
    if (ids.length) {
      const hist = await pool.query(`
        SELECT tsh.ticket_id, tsh.changed_at,
               s_prev.status_name_es AS prev_name, s_new.status_name_es AS new_name
        FROM ticket_state_history tsh
        LEFT JOIN sc_statuses s_prev ON s_prev.status_id = tsh.previous_status
        LEFT JOIN sc_statuses s_new ON s_new.status_id = tsh.new_status
        WHERE tsh.ticket_id = ANY($1)
        ORDER BY tsh.ticket_id, tsh.changed_at ASC
      `, [ids]);
      hist.rows.forEach(h => { (historial[h.ticket_id] = historial[h.ticket_id] || []).push(h); });
    }

    const agentsResult = await pool.query('SELECT agent_id, agent_name FROM sc_agents');
    const agentMap = {};
    agentsResult.rows.forEach(a => { agentMap[a.agent_id.toString()] = a.agent_name; });

    const now = new Date();
    const HORA = 3600000;
    const redondear = (h) => Math.round(h * 10) / 10;
    const clasificarAbierto = (horas, meta) => horas > meta ? 'incumplido'
      : (horas >= meta * SLA_EN_RIESGO ? 'en_riesgo' : 'en_tiempo');

    const tickets = result.rows.map(t => {
      // Impacto más severo del ticket (el campo es multi-select); sin impacto → Issue (default de Support Candy)
      const ids41 = (t.cust_41 || '').toString().split(/[^0-9]+/).filter(Boolean);
      const imps = ids41.map(id => impactoPorId[id]).filter(Boolean).sort((a, b) => a.sort_order - b.sort_order);
      const impacto = imps[0] || issue || { name: 'Issue' };
      const clave = normalizeTxt(impacto.name);
      const metaHoras = Object.prototype.hasOwnProperty.call(SLA_HORAS, clave) ? SLA_HORAS[clave] : 24;
      const metaResolucion = Object.prototype.hasOwnProperty.call(SLA_RESOLUCION_HORAS, clave) ? SLA_RESOLUCION_HORAS[clave] : 24;

      const creado = new Date(t.date_created);
      const h = historial[t.ticket_id] || [];
      const cerrado = estadosEsp.cerrado.has(String(t.status));
      const sigueSinAsignar = grupoEstado(t.status_name_es) === 'espera';

      // --- Respuesta ---
      let respuestaHoras = null;
      let resultado;
      if (metaHoras === null) {
        resultado = 'sin_sla';
      } else if (h.length) {
        // Si nació en otro estado (lo creó un agente ya tomado), la respuesta es inmediata
        respuestaHoras = grupoEstado(h[0].prev_name || 'Sin asignar') === 'espera'
          ? horasSLA(creado, new Date(h[0].changed_at), clave) : 0;
        resultado = respuestaHoras <= metaHoras ? 'cumplido' : 'incumplido';
      } else if (sigueSinAsignar && !cerrado) {
        respuestaHoras = horasSLA(creado, now, clave);
        resultado = clasificarAbierto(respuestaHoras, metaHoras);
      } else {
        resultado = 'sin_datos'; // ticket anterior al histórico
      }

      // --- Resolución (pausa mientras está "Con cliente") ---
      let resolucionHoras = null;
      let horasCAU = null;
      let horasOtras = null;
      let horasCliente = null;
      let resultadoRes;
      let resultadoOla;
      if (metaResolucion === null) {
        resultadoRes = 'sin_sla';
        resultadoOla = 'sin_sla';
      } else if (!h.length && sigueSinAsignar && !cerrado) {
        // Nunca se ha tomado: todo el tiempo desde la creación cuenta como espera del CAU
        const horas = horasSLA(creado, now, clave);
        horasCAU = redondear(horas); horasOtras = 0; horasCliente = 0;
        resolucionHoras = redondear(horas);
        resultadoRes = clasificarAbierto(horas, metaResolucion);
        resultadoOla = resultadoRes;
      } else if (!h.length) {
        resultadoRes = 'sin_datos';
        resultadoOla = 'sin_datos';
      } else {
        // Tramos: [creación → primer cambio] con el estado inicial, y luego uno por cada cambio
        const tramos = [{ estado: h[0].prev_name || 'Sin asignar', inicio: creado, fin: new Date(h[0].changed_at) }];
        h.forEach((row, k) => {
          tramos.push({
            estado: row.new_name,
            inicio: new Date(row.changed_at),
            fin: h[k + 1] ? new Date(h[k + 1].changed_at) : now
          });
        });
        const acumulado = { cau: 0, otras: 0, cliente: 0 };
        tramos.forEach(tr => {
          const grupo = grupoEstado(tr.estado);
          const horas = horasSLA(tr.inicio, tr.fin, clave);
          if (grupo === 'cerrado') return;
          if (grupo === 'cliente') acumulado.cliente += horas;
          else if (grupo === 'otras') acumulado.otras += horas;
          else acumulado.cau += horas; // Sin asignar y CAU
        });
        horasCAU = redondear(acumulado.cau);
        horasOtras = redondear(acumulado.otras);
        horasCliente = redondear(acumulado.cliente);
        const efectivas = acumulado.cau + acumulado.otras;
        resolucionHoras = redondear(efectivas);
        resultadoRes = cerrado
          ? (efectivas <= metaResolucion ? 'cumplido' : 'incumplido')
          : clasificarAbierto(efectivas, metaResolucion);
        // OLA del CAU: solo el tiempo en Sin asignar y CAU
        resultadoOla = cerrado
          ? (acumulado.cau <= metaResolucion ? 'cumplido' : 'incumplido')
          : clasificarAbierto(acumulado.cau, metaResolucion);
      }

      const idsAsignados = (t.assigned_agent ? t.assigned_agent.toString().split('|') : []).map(v => v.trim());
      const agentes = idsAsignados.map(id => agentMap[id]).filter(Boolean);
      // Para la gráfica por agente: solo el equipo del CAU (sin la líder, igual que en Carga de trabajo)
      const agentesEquipo = idsAsignados
        .filter(id => CAU_AGENT_IDS.includes(id) && !NO_SUGERIR.includes(id))
        .map(id => agentMap[id]).filter(Boolean);

      return {
        id: t.ticket_id,
        subject: t.subject || '',
        instance: t.cust_26 || '-',
        status: t.status_name_es || '-',
        agentes,
        agentesEquipo,
        impacto: impacto.name,
        cerrado,
        // respuesta
        metaHoras,
        respuestaHoras: respuestaHoras === null ? null : redondear(respuestaHoras),
        pendiente: !h.length && resultado !== 'sin_datos' && resultado !== 'sin_sla',
        resultado,
        // resolución
        metaResolucion,
        resolucionHoras,
        horasCAU,
        horasOtras,
        horasCliente,
        resultadoRes,
        resultadoOla
      };
    });

    const resumir = (lista, campoResultado, campoHoras, soloTerminados) => {
      const c = { cumplido: 0, incumplido: 0, en_tiempo: 0, en_riesgo: 0, sin_datos: 0, sin_sla: 0 };
      lista.forEach(t => { c[t[campoResultado]]++; });
      const medidos = c.cumplido + c.incumplido;
      const terminados = lista.filter(soloTerminados).filter(t => t[campoHoras] !== null);
      return {
        ...c,
        medidos,
        porcentaje: medidos ? Math.round((c.cumplido / medidos) * 1000) / 10 : null,
        promedioHoras: terminados.length
          ? redondear(terminados.reduce((a, t) => a + t[campoHoras], 0) / terminados.length)
          : null
      };
    };

    const ordenImpacto = impactos.rows.map(r => r.name);
    const construir = (campoResultado, campoHoras, soloTerminados) => {
      const agrupar = (claveDe) => {
        const grupos = {};
        tickets.forEach(t => { claveDe(t).forEach(k => { (grupos[k] = grupos[k] || []).push(t); }); });
        return Object.entries(grupos).map(([nombre, lista]) => ({ nombre, ...resumir(lista, campoResultado, campoHoras, soloTerminados) }));
      };
      return {
        general: resumir(tickets, campoResultado, campoHoras, soloTerminados),
        porImpacto: agrupar(t => [t.impacto]).sort((a, b) => ordenImpacto.indexOf(a.nombre) - ordenImpacto.indexOf(b.nombre)),
        porAgente: agrupar(t => t.agentesEquipo).sort((a, b) => (b.porcentaje ?? -1) - (a.porcentaje ?? -1)),
        porInstancia: agrupar(t => [t.instance]).filter(g => g.medidos > 0)
          .sort((a, b) => (b.incumplido - a.incumplido) || (a.porcentaje ?? 101) - (b.porcentaje ?? 101)).slice(0, 10)
      };
    };

    const respuesta = construir('resultado', 'respuestaHoras', t => !t.pendiente);
    const resolucion = construir('resultadoRes', 'resolucionHoras', t => t.cerrado);
    const ola = construir('resultadoOla', 'horasCAU', t => t.cerrado);

    res.json({
      metas: SLA_HORAS,
      metasResolucion: SLA_RESOLUCION_HORAS,
      horario: { ...HORARIO_SERVICIO, stopper24x7: STOPPER_24_7 },
      // Respuesta (se mantiene el formato anterior)
      ...respuesta,
      pendientes: tickets.filter(t => t.pendiente)
        .sort((a, b) => (b.respuestaHoras / b.metaHoras) - (a.respuestaHoras / a.metaHoras)),
      incumplidos: tickets.filter(t => t.resultado === 'incumplido' && !t.pendiente)
        .sort((a, b) => b.id - a.id).slice(0, 30),
      // Resolución
      resolucion: {
        ...resolucion,
        abiertos: tickets.filter(t => !t.cerrado && ['en_tiempo', 'en_riesgo', 'incumplido'].includes(t.resultadoRes))
          .sort((a, b) => (b.resolucionHoras / b.metaResolucion) - (a.resolucionHoras / a.metaResolucion)),
        incumplidos: tickets.filter(t => t.cerrado && t.resultadoRes === 'incumplido')
          .sort((a, b) => b.id - a.id).slice(0, 30)
      },
      // OLA del CAU (resolución sin contar cliente ni otras áreas)
      ola: {
        ...ola,
        abiertos: tickets.filter(t => !t.cerrado && ['en_tiempo', 'en_riesgo', 'incumplido'].includes(t.resultadoOla))
          .sort((a, b) => (b.horasCAU / b.metaResolucion) - (a.horasCAU / a.metaResolucion)),
        incumplidos: tickets.filter(t => t.cerrado && t.resultadoOla === 'incumplido')
          .sort((a, b) => b.id - a.id).slice(0, 30)
      }
    });

  } catch (error) {
    console.error('Error en /api/sla:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// API: Obtener todos los tickets con detalles (SIN DUPLICADOS)
app.get('/api/tickets', async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    const dateFilter = getDateFilter(startDate, endDate);

    const result = await pool.query(`
      SELECT DISTINCT ON (t.ticket_id)
        t.ticket_id, t.subject, t.status, t.priority, t.assigned_agent, t.category, t.customer,
        t.date_created, t.date_updated, t.date_closed, t.cust_26, t.cust_41, t.last_reply_by,
        s.status_name_es,
        c.category_name
      FROM support_candy_tickets t
      LEFT JOIN sc_statuses s ON t.status = s.status_id
      LEFT JOIN sc_categories c ON t.category = c.category_id
      WHERE t.ticket_id IS NOT NULL ${dateFilter}
      ORDER BY t.ticket_id DESC, t.date_updated DESC
      LIMIT 200
    `);

    const priorityMap = {
      '1': 'Low', '2': 'Medium', '3': 'High', '4': 'Urgent'
    };

    // Catálogo de impactos (una sola consulta)
    const impactResult = await pool.query('SELECT id, name FROM sc_impacts ORDER BY sort_order');
    const impactMap = {};
    impactResult.rows.forEach(r => { impactMap[r.id.toString()] = r.name; });

    const getImpactNames = (raw) => {
      if (!raw) return '-';
      const names = raw.toString().split(/[^0-9]+/)
        .filter(v => v !== '')
        .map(id => impactMap[id] || `Impacto ${id}`);
      return names.length ? names.join(', ') : '-';
    };

    // Catálogo de agentes (una sola consulta) para mostrar TODOS los asignados
    const agentsCatalog = await pool.query('SELECT agent_id, agent_name FROM sc_agents');
    const agentNames = {};
    agentsCatalog.rows.forEach(a => { agentNames[a.agent_id.toString()] = a.agent_name; });

    const ticketsWithAgents = result.rows.map((t) => {
      // Solo assigned_agent: last_reply_by es un ID de CLIENTE en Support Candy,
      // no de agente, y cruzarlo con sc_agents mostraba a la persona equivocada
      const ids = t.assigned_agent
        ? t.assigned_agent.toString().split('|').map(v => v.trim()).filter(v => v !== '')
        : [];
      const nombres = ids.map(id => agentNames[id] || `Agente ${id}`);
      const agentName = nombres.length ? nombres.join(', ') : 'Sin asignar';

      return {
        id: t.ticket_id,
        subject: t.subject,
        status: t.status_name_es || `Status ${t.status}`,
        priority: ({ '1': 'Baja', '2': 'Media', '3': 'Alta', '4': 'Urgente' })[t.priority] || (t.priority ? `Prioridad ${t.priority}` : '-'),
        priorityKey: ({ '1': 'baja', '2': 'media', '3': 'alta', '4': 'urgente' })[t.priority] || 'otra',
        agent: agentName,
        // Si la categoría no está en sc_categories se muestra su número, para detectar que falta en el catálogo
        category: t.category_name || (t.category ? `Categoría ${t.category}` : '-'),
        customer: t.customer || '-',
        cust_26: t.cust_26 || '-',
        impact: getImpactNames(t.cust_41),
        created: t.date_created ? new Date(t.date_created).toLocaleDateString('es-MX', { timeZone: 'America/Mexico_City' }) : '-',
        updated: t.date_updated ? new Date(t.date_updated).toLocaleDateString('es-MX', { timeZone: 'America/Mexico_City' }) : '-'
      };
    });

    res.json(ticketsWithAgents);

  } catch (error) {
    console.error('Error en /api/tickets:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// API: Obtener histórico de un ticket
app.get('/api/ticket-timeline/:ticketId', async (req, res) => {
  try {
    const { ticketId } = req.params;

    const result = await pool.query(`
      SELECT 
        tsh.id,
        tsh.ticket_id,
        tsh.previous_status,
        tsh.new_status,
        tsh.agent_id,
        tsh.changed_at,
        s_prev.status_name_es as prev_status_name,
        s_new.status_name_es as new_status_name,
        a.agent_name,
        t.date_created,
        t.cust_26,
        t.subject,
        t.assigned_agent
      FROM ticket_state_history tsh
      LEFT JOIN sc_statuses s_prev ON tsh.previous_status = s_prev.status_id
      LEFT JOIN sc_statuses s_new ON tsh.new_status = s_new.status_id
      LEFT JOIN sc_agents a ON tsh.agent_id = a.agent_id
      LEFT JOIN support_candy_tickets t ON tsh.ticket_id = t.ticket_id
      WHERE tsh.ticket_id = $1
      ORDER BY tsh.changed_at ASC
    `, [ticketId]);

    if (result.rows.length === 0) {
      return res.json({ 
        ticketId, 
        timeline: [],
        message: 'No hay histórico de cambios' 
      });
    }

    const rows = result.rows;
    const firstRow = rows[0];

    // Catálogo de agentes para resolver nombres
    const agentsResult = await pool.query('SELECT agent_id, agent_name FROM sc_agents');
    const agentMap = {};
    agentsResult.rows.forEach(a => { agentMap[a.agent_id.toString()] = a.agent_name; });
    const agentName = (id) => (id && agentMap[id.toString().trim()]) || null;

    // Agente asignado actualmente al ticket
    const currentAgentId = firstRow.assigned_agent
      ? firstRow.assigned_agent.toString().split('|')[0]
      : null;

    // Helper para convertir segundos a formato legible
    // Formato: "3d 4h 12m" si hay días (sin segundos), "4h 12m 5s" si no
    const formatDuration = (seconds) => {
      seconds = Math.floor(seconds);
      const days = Math.floor(seconds / 86400);
      const hours = Math.floor((seconds % 86400) / 3600);
      const minutes = Math.floor((seconds % 3600) / 60);
      const secs = seconds % 60;

      let result = '';
      if (days > 0) result += `${days}d `;
      if (hours > 0) result += `${hours}h `;
      if (minutes > 0) result += `${minutes}m `;
      if (days === 0 && (secs > 0 || result === '')) result += `${secs}s`;

      return result.trim() || '0s';
    };

    // Clasificar cada estado en un grupo
    const normalize = (txt) => (txt || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
    const getGroup = (statusName) => {
      const n = normalize(statusName);
      if (n === 'sin asignar') return 'espera';
      if (n === 'cau') return 'cau';
      if (n === 'con cliente') return 'cliente';
      if (n === 'cerrado') return 'cerrado';
      return 'otras'; // En validación, En programación, En consultoría, En ventas o negociación
    };

    const timeline = [];
    const createdTime = new Date(firstRow.date_created);
    const now = new Date();

    // Tramo inicial: desde la creación hasta el primer cambio de estado
    const initialStatus = firstRow.prev_status_name || 'Sin asignar';
    const initialGroup = getGroup(initialStatus);
    const firstChangeTime = new Date(firstRow.changed_at);
    const initialSeconds = Math.max(0, Math.floor((firstChangeTime - createdTime) / 1000));

    timeline.push({
      status: initialGroup === 'espera' ? 'En espera (sin asignar)' : initialStatus,
      group: initialGroup,
      startTime: createdTime,
      endTime: firstChangeTime,
      agent: initialGroup === 'espera' ? 'Sin asignar' : (agentName(firstRow.agent_id) || 'Sin asignar'),
      inProgress: false,
      durationSeconds: initialSeconds,
      durationFormatted: formatDuration(initialSeconds)
    });

    // Tramos por cada cambio de estado
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const nextRow = rows[i + 1];
      const statusName = row.new_status_name || `Estado ${row.new_status}`;
      const group = getGroup(statusName);
      const isLast = !nextRow;
      const startTime = new Date(row.changed_at);

      // Cerrado es el final: no acumula tiempo
      const endTime = nextRow ? new Date(nextRow.changed_at) : (group === 'cerrado' ? startTime : now);
      const durationSeconds = Math.max(0, Math.floor((endTime - startTime) / 1000));

      // Agente del tramo: el que quedó asignado durante ese estado
      // (se registra en el siguiente cambio; si es el estado actual, el asignado hoy)
      let agent;
      if (group === 'espera') {
        agent = 'Sin asignar';
      } else {
        const agentId = nextRow ? nextRow.agent_id : (currentAgentId || row.agent_id);
        agent = agentName(agentId) || row.agent_name || 'Sin asignar';
      }

      timeline.push({
        status: group === 'espera' ? 'En espera (sin asignar)' : statusName,
        group,
        startTime,
        endTime,
        agent,
        inProgress: isLast && group !== 'cerrado',
        durationSeconds,
        durationFormatted: group === 'cerrado' ? '-' : formatDuration(durationSeconds)
      });
    }

    // Resumen por grupo
    const summarySeconds = { espera: 0, cau: 0, otras: 0, cliente: 0 };
    timeline.forEach(item => {
      if (summarySeconds[item.group] !== undefined) {
        summarySeconds[item.group] += item.durationSeconds;
      }
    });

    const summary = {};
    Object.keys(summarySeconds).forEach(k => {
      summary[k] = {
        seconds: summarySeconds[k],
        formatted: formatDuration(summarySeconds[k])
      };
    });

    const lastItem = timeline[timeline.length - 1];
    const totalDurationSeconds = Math.max(0, Math.floor((lastItem.endTime - createdTime) / 1000));

    res.json({
      ticketId,
      subject: firstRow.subject,
      instance: firstRow.cust_26,
      isOpen: lastItem.group !== 'cerrado',
      totalDurationSeconds: totalDurationSeconds,
      totalDurationFormatted: formatDuration(totalDurationSeconds),
      summary,
      timeline
    });

  } catch (error) {
    console.error('Error en /api/ticket-timeline:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// ===== PLANEACIÓN DE ACTUALIZACIÓN DE INSTANCIAS =====
// Tabla editable desde el dashboard. Para editar se pide la clave EDIT_TOKEN (variable de entorno en Render).
// FIX_OBJETIVO (opcional, por defecto 1093): fix al que se quiere llevar todas las instancias.
const FIX_OBJETIVO = parseInt(process.env.FIX_OBJETIVO || '1093');
const ESTADOS_INSTANCIA = ['Pendiente', 'Programada', 'En proceso', 'Actualizada'];

const requireEditToken = (req, res, next) => {
  if (!process.env.EDIT_TOKEN) {
    return res.status(403).json({ error: 'La edición no está habilitada: falta EDIT_TOKEN en las variables de Render' });
  }
  if (req.get('x-edit-token') !== process.env.EDIT_TOKEN) {
    return res.status(401).json({ error: 'Clave de edición incorrecta' });
  }
  next();
};

const instanciaDesdeBody = (b) => {
  const texto = (v, max) => (v === undefined || v === null) ? null : v.toString().trim().slice(0, max) || null;
  const puerto = b.puerto === '' || b.puerto === null || b.puerto === undefined ? null : parseInt(b.puerto);
  const fecha = texto(b.fecha_planeada, 10);
  return {
    puerto: Number.isNaN(puerto) ? null : puerto,
    instancia: texto(b.instancia, 100),
    version: texto(b.version, 30),
    ensamblados: texto(b.ensamblados, 300),
    fix: texto(b.fix, 20),
    servidor: texto(b.servidor, 20),
    fecha_planeada: fecha && /^\d{4}-\d{2}-\d{2}$/.test(fecha) ? fecha : null,
    estado: ESTADOS_INSTANCIA.includes(b.estado) ? b.estado : 'Pendiente',
    notas: texto(b.notas, 500)
  };
};

const SELECT_INSTANCIAS = `
  SELECT id, puerto, instancia, version, ensamblados, fix, servidor,
         to_char(fecha_planeada, 'YYYY-MM-DD') AS fecha_planeada,
         estado, notas, updated_at
  FROM instancias_frog`;

app.get('/api/instancias', async (req, res) => {
  try {
    const result = await pool.query(`${SELECT_INSTANCIAS} ORDER BY servidor NULLS LAST, puerto NULLS LAST, instancia`);
    res.json({
      fixObjetivo: FIX_OBJETIVO,
      estados: ESTADOS_INSTANCIA,
      edicionHabilitada: !!process.env.EDIT_TOKEN,
      instancias: result.rows
    });
  } catch (error) {
    console.error('Error en /api/instancias:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// Para que el dashboard valide la clave antes de mostrar los botones de edición
app.post('/api/instancias/verificar', requireEditToken, (req, res) => res.json({ ok: true }));

app.post('/api/instancias', requireEditToken, async (req, res) => {
  try {
    const i = instanciaDesdeBody(req.body || {});
    if (!i.instancia) return res.status(400).json({ error: 'El nombre de la instancia es obligatorio' });
    const result = await pool.query(`
      INSERT INTO instancias_frog (puerto, instancia, version, ensamblados, fix, servidor, fecha_planeada, estado, notas)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING id
    `, [i.puerto, i.instancia, i.version, i.ensamblados, i.fix, i.servidor, i.fecha_planeada, i.estado, i.notas]);
    console.log(`🗂️ Instancia agregada: ${i.instancia}`);
    res.json({ ok: true, id: result.rows[0].id });
  } catch (error) {
    const msg = error.code === '23505' ? 'Ya existe esa instancia con ese puerto' : error.message;
    res.status(error.code === '23505' ? 409 : 500).json({ error: msg });
  }
});

app.put('/api/instancias/:id', requireEditToken, async (req, res) => {
  try {
    const i = instanciaDesdeBody(req.body || {});
    if (!i.instancia) return res.status(400).json({ error: 'El nombre de la instancia es obligatorio' });
    const result = await pool.query(`
      UPDATE instancias_frog SET
        puerto = $2, instancia = $3, version = $4, ensamblados = $5, fix = $6,
        servidor = $7, fecha_planeada = $8, estado = $9, notas = $10, updated_at = NOW()
      WHERE id = $1
    `, [parseInt(req.params.id), i.puerto, i.instancia, i.version, i.ensamblados, i.fix,
        i.servidor, i.fecha_planeada, i.estado, i.notas]);
    if (result.rowCount === 0) return res.status(404).json({ error: 'No se encontró la instancia' });
    console.log(`🗂️ Instancia actualizada: ${i.instancia} (fix ${i.fix || '-'}, ${i.estado})`);
    res.json({ ok: true });
  } catch (error) {
    const msg = error.code === '23505' ? 'Ya existe esa instancia con ese puerto' : error.message;
    res.status(error.code === '23505' ? 409 : 500).json({ error: msg });
  }
});

app.delete('/api/instancias/:id', requireEditToken, async (req, res) => {
  try {
    const result = await pool.query('DELETE FROM instancias_frog WHERE id = $1 RETURNING instancia', [parseInt(req.params.id)]);
    if (result.rowCount === 0) return res.status(404).json({ error: 'No se encontró la instancia' });
    console.log(`🗂️ Instancia eliminada: ${result.rows[0].instancia}`);
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ===== SALUD DE DATOS =====
// Detecta tickets que probablemente quedaron desfasados porque un webhook no llegó.
// Umbrales de "sin movimiento" (días naturales desde la última modificación) según dónde está el ticket:
const SALUD_DIAS = { espera: 3, cau: 3, cliente: 7, otras: 15 };
const SALUD_HORAS_SIN_TOMAR = 4; // horas hábiles en "Sin asignar" antes de marcarlo

app.get('/api/salud-datos', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT DISTINCT ON (t.ticket_id)
        t.ticket_id, t.subject, t.status, t.assigned_agent, t.category, t.cust_26,
        t.date_created, t.date_updated, s.status_name_es, c.category_name
      FROM support_candy_tickets t
      LEFT JOIN sc_statuses s ON s.status_id = t.status
      LEFT JOIN sc_categories c ON c.category_id = t.category
      WHERE t.status IS NOT NULL
        AND t.status NOT IN ${SQL_CERRADO_IDS}
        AND t.status NOT IN ${SQL_SPAM_IDS}
        AND ${CAU_AGENT_FILTER}
      ORDER BY t.ticket_id, t.date_updated DESC
    `);

    const agentsResult = await pool.query('SELECT agent_id, agent_name FROM sc_agents');
    const agentMap = {};
    agentsResult.rows.forEach(a => { agentMap[a.agent_id.toString()] = a.agent_name; });

    const now = new Date();
    const sinMovimiento = [];
    const sinTomar = [];
    const categoriasFaltantes = {};

    result.rows.forEach(t => {
      const grupo = grupoEstado(t.status_name_es);
      const agentes = (t.assigned_agent ? t.assigned_agent.toString().split('|') : [])
        .map(v => agentMap[v.trim()]).filter(Boolean);
      const base = {
        id: t.ticket_id,
        subject: t.subject || '',
        instance: t.cust_26 || '-',
        status: t.status_name_es || `Estado ${t.status}`,
        statusId: t.status,
        agente: agentes.join(', ') || 'Sin asignar'
      };

      const dias = Math.max(0, (now - new Date(t.date_updated || t.date_created)) / 86400000);
      const umbral = SALUD_DIAS[grupo] ?? 7;
      // Los que siguen en "Sin asignar" se reportan aparte (sinTomar), para no duplicarlos
      if (grupo !== 'espera' && dias >= umbral) {
        sinMovimiento.push({ ...base, dias: Math.floor(dias), umbral });
      }

      if (grupo === 'espera') {
        const horas = horasHabiles(new Date(t.date_created), now);
        if (horas >= SALUD_HORAS_SIN_TOMAR) sinTomar.push({ ...base, horasHabiles: Math.round(horas * 10) / 10 });
      }

      if (t.category && !t.category_name) {
        (categoriasFaltantes[t.category] = categoriasFaltantes[t.category] || []).push(t.ticket_id);
      }
    });

    res.json({
      umbrales: SALUD_DIAS,
      horasSinTomar: SALUD_HORAS_SIN_TOMAR,
      sinMovimiento: sinMovimiento.sort((a, b) => b.dias - a.dias),
      sinTomar: sinTomar.sort((a, b) => b.horasHabiles - a.horasHabiles),
      categoriasFaltantes: Object.entries(categoriasFaltantes).map(([id, tickets]) => ({ id: parseInt(id), tickets })),
      total: sinMovimiento.length + sinTomar.length + Object.keys(categoriasFaltantes).length
    });

  } catch (error) {
    console.error('Error en /api/salud-datos:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// Corrección manual de un ticket desde el tablero (requiere la clave EDIT_TOKEN)
app.post('/api/tickets/:id/correccion', requireEditToken, async (req, res) => {
  try {
    const ticketId = parseInt(req.params.id);
    const nuevoStatus = parseInt((req.body || {}).status);
    const agente = (req.body || {}).agente ? String(req.body.agente).replace(/[^0-9|]/g, '') : null;
    if (!ticketId || !nuevoStatus) return res.status(400).json({ error: 'Faltan el ticket o el estado' });

    const actual = await pool.query('SELECT status, assigned_agent FROM support_candy_tickets WHERE ticket_id = $1', [ticketId]);
    if (!actual.rows.length) return res.status(404).json({ error: 'No se encontró el ticket' });
    const anterior = actual.rows[0];

    const estadosEsp = await getEstadosEspeciales();
    const esCierre = estadosEsp.cerrado.has(String(nuevoStatus));

    await pool.query(`
      UPDATE support_candy_tickets SET
        status = $2,
        assigned_agent = COALESCE($3, assigned_agent),
        date_updated = NOW(),
        date_closed = CASE WHEN $4 THEN COALESCE(date_closed, NOW()) ELSE date_closed END
      WHERE ticket_id = $1
    `, [ticketId, nuevoStatus, agente || null, esCierre]);

    if (String(anterior.status) !== String(nuevoStatus)) {
      const agenteHist = (agente || anterior.assigned_agent || '').toString().split('|')[0] || null;
      await pool.query(
        `INSERT INTO ticket_state_history (ticket_id, previous_status, new_status, agent_id, changed_at)
         VALUES ($1, $2, $3, $4, NOW())`,
        [ticketId, anterior.status, nuevoStatus, agenteHist]
      );
    }

    console.log(`🩺 Corrección manual: ticket #${ticketId} · status ${anterior.status} → ${nuevoStatus}${agente ? ` · agente ${agente}` : ''}`);
    res.json({ ok: true });

  } catch (error) {
    console.error('Error en corrección de ticket:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// ===== GESTIÓN DE PROBLEMAS (ITIL) =====
// Detecta incidentes que se repiten para atacar la causa raíz:
//   - misma instancia + misma categoría (problema local del cliente)
//   - misma categoría en varias instancias (posible falla del producto)
// No cuenta solicitudes (categorías que no son fallas) ni nuevas funcionalidades.
const CATEGORIAS_NO_INCIDENTE = ['requerimiento', 'manuales', 'actualizacion'];

app.get('/api/problemas', async (req, res) => {
  try {
    const dias = Math.min(365, Math.max(7, parseInt(req.query.dias) || 30));
    const minimo = Math.min(20, Math.max(2, parseInt(req.query.min) || 3));

    const result = await pool.query(`
      SELECT DISTINCT ON (t.ticket_id)
        t.ticket_id, t.subject, t.cust_26, t.cust_41, t.category, t.date_created,
        s.status_name_es, c.category_name
      FROM support_candy_tickets t
      LEFT JOIN sc_statuses s ON s.status_id = t.status
      LEFT JOIN sc_categories c ON c.category_id = t.category
      WHERE t.date_created >= NOW() - ($1 || ' days')::interval
        AND (t.status IS NULL OR t.status NOT IN ${SQL_SPAM_IDS})
        AND ${CAU_AGENT_FILTER}
      ORDER BY t.ticket_id, t.date_updated DESC
    `, [String(dias)]);

    const impactos = await pool.query('SELECT id, name, sort_order FROM sc_impacts');
    const impactoPorId = {};
    impactos.rows.forEach(r => { impactoPorId[r.id.toString()] = r; });

    const tickets = result.rows.map(t => {
      const imps = (t.cust_41 || '').toString().split(/[^0-9]+/).filter(Boolean)
        .map(id => impactoPorId[id]).filter(Boolean).sort((a, b) => a.sort_order - b.sort_order);
      return {
        id: t.ticket_id,
        subject: t.subject || '',
        instancia: t.cust_26 || 'Sin instancia',
        categoria: t.category_name || (t.category ? `Categoría ${t.category}` : 'Sin categoría'),
        impacto: imps[0] ? imps[0].name : 'Issue',
        estado: t.status_name_es || '-',
        abierto: grupoEstado(t.status_name_es) !== 'cerrado',
        creado: t.date_created
      };
    }).filter(t =>
      !CATEGORIAS_NO_INCIDENTE.includes(normalizeTxt(t.categoria)) &&
      normalizeTxt(t.impacto) !== 'nueva funcionalidad'
    );

    const resumen = (lista) => {
      const ordenados = [...lista].sort((a, b) => new Date(b.creado) - new Date(a.creado));
      const stoppers = lista.filter(t => normalizeTxt(t.impacto) === 'stopper').length;
      return {
        total: lista.length,
        abiertos: lista.filter(t => t.abierto).length,
        stoppers,
        instancias: [...new Set(lista.map(t => t.instancia))].sort(),
        primero: ordenados[ordenados.length - 1].creado,
        ultimo: ordenados[0].creado,
        // Prioridad para atenderlo: repeticiones + peso extra por Stoppers y por seguir abiertos
        puntaje: lista.length + stoppers * 2 + lista.filter(t => t.abierto).length * 0.5,
        tickets: ordenados.map(t => ({ id: t.id, subject: t.subject, instancia: t.instancia, impacto: t.impacto, estado: t.estado, creado: t.creado }))
      };
    };

    // 1. Misma instancia + categoría
    const locales = {};
    tickets.forEach(t => {
      if (t.instancia === 'Sin instancia') return;
      const k = `${t.instancia}||${t.categoria}`;
      (locales[k] = locales[k] || []).push(t);
    });
    const porInstancia = Object.entries(locales)
      .filter(([, lista]) => lista.length >= minimo)
      .map(([k, lista]) => {
        const [instancia, categoria] = k.split('||');
        return { tipo: 'instancia', instancia, categoria, ...resumen(lista) };
      })
      .sort((a, b) => b.puntaje - a.puntaje);

    // 2. Misma categoría en 3 o más instancias
    const generales = {};
    tickets.forEach(t => { (generales[t.categoria] = generales[t.categoria] || []).push(t); });
    const porCategoria = Object.entries(generales)
      .map(([categoria, lista]) => ({ tipo: 'categoria', categoria, ...resumen(lista) }))
      .filter(g => g.instancias.filter(i => i !== 'Sin instancia').length >= 3 && g.total >= minimo)
      .sort((a, b) => b.puntaje - a.puntaje);

    res.json({ dias, minimo, incidentesAnalizados: tickets.length, porInstancia, porCategoria });

  } catch (error) {
    console.error('Error en /api/problemas:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// Servir dashboard
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'dashboard.html'));
});

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'OK' });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 Servidor corriendo en puerto ${PORT}`);
});