// Consolidated admin API. Hobby Vercel limita 12 funciones — antes había 6
// endpoints separados. Este handler los unifica via ?action=...
//
// GET  /api/admin?action=list-artistas&q=&disciplina=&limit=&offset=
// GET  /api/admin?action=list-proposals&status=&q=&limit=&offset=
// GET  /api/admin?action=proposal-views&id=<proposalId>   -> visitas del cliente a una propuesta
// GET  /api/admin?action=ghl-lost-proposals[&formato=sql] -> solo lectura: propuestas con la oportunidad perdida en GHL y el SQL para pasarlas a Cancelada
// POST /api/admin?action=set-proposal-outcome  body: {id, outcome: won|cancelled|null}  -> Aprobada / Cancelada (lo marca Xavi)
// GET  /api/admin?action=get-artista-detail&id=<uuid>
// POST /api/admin?action=link-show-to-artista  body: {showId, artistaId|null}  (legacy 1:1, delega en set-show-artistas)
// POST /api/admin?action=set-show-artistas     body: {showId, artistas: [{artistaId, posicion?}, ...]}  (N:M; máx 3; sincroniza a GHL)
// GET  /api/admin?action=shows-pending&status=pending_review|active|archived
// POST /api/admin?action=review-show  body: {id, action: approve|archive|to-pending|edit, patch?}
// POST /api/admin?action=edit-show  body: {id, patch: {name?, description?, ...}}
// POST /api/admin?action=add-show   body: {name, name_en?, category?, subcategory?, description?, base_price?, price_note?, video_url?, ...} -> crea show + record GHL custom_objects.shows
// POST /api/admin?action=upload-show-image  body: {id, dataUrl} -> sube a Storage + APPEND a image_urls (y sincroniza image_url = image_urls[0])
// POST /api/admin?action=set-show-images    body: {id, image_urls: string[]} -> reemplaza el array entero (reorder/delete); sincroniza image_url
// POST /api/admin?action=toggle-favorite  body: {id, is_favorite: bool}
// POST /api/admin?action=add-artista  body: {nombre, nombre_artistico?, compania?, email?, telefono?, ciudad?, tipo, disciplinas?[], bio_show?}
// POST /api/admin?action=edit-artista  body: {id, patch: {nombre?, ...}}
// --- Motor de ideas (tab Ideas) ---
// GET  /api/admin?action=list-referencias   -> fuentes del sector que mantiene Xavi
// POST /api/admin?action=save-referencia    body: {id?, nombre, url, tipo?, notas?, tags?, activa?}
// POST /api/admin?action=delete-referencia  body: {id}
// POST /api/admin?action=save-radar       body: {resultado}  -> publica informe del radar
// --- LinkedIn (tab LinkedIn) ---
// GET  /api/admin?action=linkedin-metricas  -> último envío del servidor + totales de cada día
// POST /api/admin?action=linkedin-push      auth: Bearer LINKEDIN_PUSH_TOKEN  body: panel_metricas.json del servidor Rianex
// GET  /r?n=&b=&c=&d= (rewrite -> action=clic, sin sesión)  -> apunta el clic de la newsletter y redirige
// GET  /api/admin?action=newsletter-mapa&vista=<HTML de GHL>  -> mapa de clics de una newsletter
// --- Docs (tab Docs) ---
// GET  /api/admin?action=docs-list  -> index.json del bucket privado docs-internos
// GET  /api/admin?action=doc&id=&f= (rewrite desde /docs-privados/<id>/<f>)  -> HTML del doc, o redirección firmada para el resto
// GET  /api/gpt/catalogo   (rewrite -> action=gpt-catalogo)  auth: Bearer GPT_ACTION_TOKEN
// GET  /api/gpt/show        (rewrite -> action=gpt-show)      auth: Bearer GPT_ACTION_TOKEN
// POST /api/init-opp-proposal (rewrite -> action=init-opp-proposal)  webhook GHL, customData: {opportunityId}
//
// Auth: todo pide sesión del equipo (cookie de /login o Bearer ADMIN_API_TOKEN,
// ver lib/sesion-admin.js) salvo ACCIONES_SIN_SESION. Una acción nueva queda
// protegida por defecto.

import { esEquipo, noAutorizado } from '../lib/sesion-admin.js';
import { paginaDashboard, generarDashboard } from '../lib/dashboard/handlers.js';
import { consultaGsc } from '../lib/dashboard/gsc-live.js';

// Las llaman otros sistemas, no el panel: el GPT (trae su propio token,
// gptAuthOk), el webhook de GHL, n8n y el servidor de Rianex (linkedin-push, con
// LINKEDIN_PUSH_TOKEN).
const ACCIONES_SIN_SESION = new Set(['gpt-catalogo', 'gpt-show', 'init-opp-proposal', 'ensure-proposal-for-lead', 'linkedin-push', 'clic', 'leads-cron']);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// GHL custom_objects.shows + associación show↔contact (ver
// scripts/sync-shows-and-associations-to-ghl.js).
const GHL_SHOWS_OBJECT_KEY = 'custom_objects.shows';
const GHL_SHOW_CONTACT_ASSOCIATION_ID = '6a018a66c4c95715fde952f9';
const GHL_API = 'https://services.leadconnectorhq.com';
// Custom field url_generador_propuesta en el modelo OPPORTUNITY (pipeline
// Clientes). Es el link que Xavi abre desde GHL para armar/editar la propuesta.
const OPP_URL_GENERADOR_PROPUESTA = 'LJMLhmfJN6W9xHZFXVpB';
// contact.contact_type (SINGLE_OPTIONS). Solo los clientes llevan propuesta.
const GHL_CONTACT_TYPE_FIELD = '0LBySc0XI7qKiPQVrQs9';
const NON_CLIENT_CONTACT_TYPES = new Set(['Artista', 'Proveedor', 'Freelance', 'Venue', 'Partner']);
// Custom fields de la OPPORTUNITY que usa init-opp-proposal (GHL GET devuelve
// solo {id, fieldValue}, sin key) y contact.contact_idioma.
const OPP_TIPO_EVENTO = 'kM1ru1CRbgMCq7rLbCGt';
const OPP_FECHA_EVENTO = 'vNUbgACM4fzO9te0pdyU';
const OPP_NUMERO_ASISTENTES = 'zN0Dx77QRdTYZ9MqEKQs';
const OPP_CIUDAD_EVENTO = 'kERM4ww6ih27aj4aNySH';
const CONTACT_IDIOMA = 'sz3cgYEWMZ0ysmmFxffE';
// source que ponen a la opp los flujos automáticos (lead-cliente,
// webhook-elementor, inbound-email). Esas opps ya tienen su camino de propuesta.
const AUTO_OPP_SOURCE_RE = /^(Form Cliente|Web Elementor|Inbound Email)/i;

// IDs de custom fields GHL (sync admin↔GHL en cada CRUD). Spec en memoria
// project_ghl_spec.md. Si añades un campo nuevo, actualiza también ese memo.
const GHL_CF = {
  // CONTACT
  contact_type: '0LBySc0XI7qKiPQVrQs9',         // SINGLE_OPTIONS: Cliente|Artista|Proveedor
  nombre_artista: 'v69mW7YhrDNMoAx8fw8h',       // TEXT
  categoria_artista: 'O4u824Z7LAxSwSMm0YqE',    // TEXT
  subcategoria_artista: 'A8CeeHJRdvK7YEakH6bV', // TEXT
  shows_vinculados: 'uBESZ2L5JmBqFB9UXyZA',     // LARGE_TEXT
  url_supabase: 'bd9b4HubsMstnWZMfa0G',         // TEXT (link a /admin.html?artista=<id>)
  foto_artista_url: 'jI2hf9t8GNYSOJN87Hbw',     // TEXT (URL Supabase Storage, primer elemento de fotos_urls)
  // custom_objects.shows
  url_admin_show: '2b1BxWzhWb1ucxz1eNnn',       // TEXT (link a /admin.html?show=<slug>)
  estado_show: 'soD73QnfLAvZhaqDFrNu',          // SINGLE_OPTIONS: active|pending_review|archived
  es_favorito: 'gvJdAYNsNPKetTjixmDr'           // CHECKBOX
};

// Custom fields de custom_objects.shows (por fieldKey — se envían por properties)
const GHL_SHOW_CF_KEYS = {
  foto_show_url: 'foto_show_url' // TEXT (URL Supabase Storage de la portada del show)
};

function siteUrl(env) {
  return (env.SITE_URL || process.env.SITE_URL || 'https://propuestas.eventosbarcelona.com').replace(/\/$/, '');
}
function adminUrlArtista(env, artistaId) { return `${siteUrl(env)}/admin.html?artista=${artistaId}`; }
function adminUrlShow(env, showSlug) { return `${siteUrl(env)}/admin.html?show=${showSlug}`; }
function capitalize(s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : s; }
function uniq(arr) { return [...new Set(arr.filter(Boolean))]; }
// video_url se usa como ENLACE (admin, GHL, catálogo). Una URL youtube.com/embed/ID
// abierta en su propia pestaña da "Error 153", así que se guarda como watch?v=ID.
function normalizeVideoUrl(u) {
  const s = String(u || '').trim();
  const m = /^https?:\/\/(?:www\.)?youtube(?:-nocookie)?\.com\/embed\/([A-Za-z0-9_-]{11})(?:[?#](.*))?$/.exec(s);
  if (!m) return s || null;
  const start = new URLSearchParams(m[2] || '').get('start');
  return `https://www.youtube.com/watch?v=${m[1]}${start ? `&t=${start}s` : ''}`;
}

// Busca artista existente en Supabase por cualquiera de las claves duras
// (email real no-placeholder, teléfono, ghl_contact_id). Se usa antes de
// llamar a GHL en addArtista / importArtistaFromGhl para evitar duplicados
// cuando la persona ya está en la base con distinto email o placeholder.
// Devuelve la fila más reciente o null.
async function findExistingArtista(env, { email, telefono, ghl_contact_id }) {
  const sbAuth = { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` };
  const emailClean = (email || '').trim().toLowerCase();
  const telClean = (telefono || '').replace(/[\s\-()]/g, '').trim();
  const isRealEmail = emailClean && !emailClean.includes('@placeholder.eventosbarcelona.local');
  const orParts = [];
  if (ghl_contact_id) orParts.push(`ghl_contact_id.eq.${encodeURIComponent(ghl_contact_id)}`);
  if (isRealEmail) orParts.push(`email.eq.${encodeURIComponent(emailClean)}`);
  if (telClean && telClean.length >= 8) orParts.push(`telefono.eq.${encodeURIComponent(telClean)}`);
  if (!orParts.length) return null;
  const url = `${env.SUPABASE_URL}/rest/v1/artistas`
    + `?or=(${orParts.join(',')})&select=*&order=created_at.desc&limit=1`;
  const r = await fetch(url, { headers: sbAuth });
  if (!r.ok) return null;
  const rows = await r.json();
  return rows[0] || null;
}

// Carga los shows vinculados a un artista desde Supabase (vía show_artistas)
// y devuelve {macros, subs, shows_text} listo para customFields GHL.
async function getArtistaShowsForGhl(env, artistaId) {
  const r = await fetch(
    `${env.SUPABASE_URL}/rest/v1/show_artistas?artista_id=eq.${encodeURIComponent(artistaId)}`
    + `&select=show:show_id(id,name,category,subcategory)`,
    { headers: { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` } }
  );
  if (!r.ok) return { macros: '', subs: '', shows_text: '' };
  const rows = await r.json();
  const shows = rows.map(x => x.show).filter(Boolean);
  const macros = uniq(shows.map(s => capitalize(s.category))).sort().join(', ');
  const subs = uniq(shows.map(s => s.subcategory)).sort().join(', ');
  const shows_text = shows.map(s => `[${(s.category || '').toUpperCase()}] ${s.name}`).join('\n');
  return { macros, subs, shows_text };
}

// Sincroniza un artista a GHL: pisa todos los custom fields (contact_type,
// nombre_artista, categoria, subcategoria, shows_vinculados, url_supabase) y
// añade tag artista_ok. Idempotente. Llamada en add/edit/setShowArtistas.
async function syncArtistaToGhlFull(env, artista) {
  if (!env.GHL_TOKEN || !env.GHL_LOC) return { skipped: 'missing_ghl_config' };
  if (!artista || !artista.ghl_contact_id) return { skipped: 'no_ghl_contact_id' };

  const { macros, subs, shows_text } = await getArtistaShowsForGhl(env, artista.id);
  const nombreLabel = artista.nombre || artista.nombre_artistico || artista.compania || '';
  const tipoLabel = capitalize(artista.tipo || 'artista');
  // Primera URL de fotos_urls = portada del artista (queda visible en GHL como link)
  const fotoUrl = Array.isArray(artista.fotos_urls) && artista.fotos_urls.filter(Boolean)[0] || '';
  // Xavi 2026-08-28: la columna "categoria_artista" que ve en el listado de contactos
  // GHL debe mostrar la ACTIVIDAD ESPECÍFICA del artista (subcategoría "Violinista",
  // "DJ", "Cuarteto") para que sea informativa. La macro-categoría (Música, Danza)
  // es demasiado genérica. Se swappean los valores: categoria=subs, subcategoria=macros.
  const customFields = [
    { id: GHL_CF.contact_type, key: 'contact_type', field_value: tipoLabel },
    { id: GHL_CF.nombre_artista, key: 'nombre_artista', field_value: nombreLabel },
    { id: GHL_CF.categoria_artista, key: 'categoria_artista', field_value: subs },
    { id: GHL_CF.subcategoria_artista, key: 'subcategoria_artista', field_value: macros },
    { id: GHL_CF.shows_vinculados, key: 'shows_vinculados', field_value: shows_text },
    { id: GHL_CF.url_supabase, key: 'url_supabase', field_value: adminUrlArtista(env, artista.id) },
    { id: GHL_CF.foto_artista_url, key: 'foto_artista_url', field_value: fotoUrl }
  ];
  try {
    await ghlPutContact(env, artista.ghl_contact_id, { customFields });
    if (tipoLabel === 'Artista') await ghlAddTag(env, artista.ghl_contact_id, 'artista_ok');
    else if (tipoLabel === 'Proveedor') await ghlAddTag(env, artista.ghl_contact_id, 'proveedor_ok');
    return { ok: true, shows_count: shows_text ? shows_text.split('\n').length : 0 };
  } catch (e) {
    return { error: e.message };
  }
}

// Re-sync un set de artistas (usado tras setShowArtistas: afectados = prev ∪ next).
async function syncArtistasToGhlBulk(env, artistaIds) {
  const ids = [...new Set(artistaIds)].filter(Boolean);
  if (!ids.length) return [];
  const r = await fetch(
    `${env.SUPABASE_URL}/rest/v1/artistas?id=in.(${ids.map(encodeURIComponent).join(',')})`
    + `&select=id,nombre,nombre_artistico,compania,tipo,ghl_contact_id`,
    { headers: { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` } }
  );
  if (!r.ok) return [];
  const arts = await r.json();
  const results = [];
  for (const a of arts) {
    results.push({ artista_id: a.id, nombre: a.nombre, ...(await syncArtistaToGhlFull(env, a)) });
  }
  return results;
}

// Sincroniza url_admin del record custom_objects.shows. Idempotente.
async function syncShowAdminUrl(env, show) {
  if (!env.GHL_TOKEN || !env.GHL_LOC) return { skipped: 'missing_ghl_config' };
  if (!show || !show.ghl_show_id) return { skipped: 'no_ghl_show_id' };
  const props = { url_admin: adminUrlShow(env, show.id) };
  const g = await ghlFetch('PUT', `/objects/${GHL_SHOWS_OBJECT_KEY}/records/${encodeURIComponent(show.ghl_show_id)}?locationId=${encodeURIComponent(env.GHL_LOC)}`, env, {
    properties: props
  });
  return g.ok ? { ok: true } : { error: `GHL ${g.status}: ${g.body.slice(0, 160)}` };
}

async function ghlFetch(method, path, env, body) {
  if (!env.GHL_TOKEN || !env.GHL_LOC) {
    return { ok: false, status: 0, body: '', skipped: 'missing_ghl_config' };
  }
  const r = await fetch(`${GHL_API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.GHL_TOKEN}`,
      Version: '2021-07-28',
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const txt = await r.text();
  return { ok: r.ok, status: r.status, body: txt };
}

function clampInt(raw, def, min, max) {
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, n));
}

function parseTotal(headerValue, fallback) {
  if (!headerValue) return fallback;
  const m = /\/(\d+|\*)$/.exec(headerValue);
  if (m && m[1] !== '*') return parseInt(m[1], 10);
  return fallback;
}

async function listArtistas(req, res, env) {
  const q = (req.query.q || '').trim();
  const disciplina = (req.query.disciplina || '').trim();
  const tipo = (req.query.tipo || '').trim();
  const includeArchived = String(req.query.archived || '').toLowerCase() === 'true';
  const limit = clampInt(req.query.limit, 50, 1, 200);
  const offset = clampInt(req.query.offset, 0, 0, 1e6);

  const params = ['select=*,shows(count)', 'order=created_at.desc'];
  if (!includeArchived) {
    // Hide archived rows by default (legacy performers replaced by new model 2026-05-18).
    params.push('or=(archived.is.null,archived.eq.false)');
  }

  if (q) {
    const safe = q.replace(/[(),]/g, ' ').trim();
    const enc = encodeURIComponent(`*${safe}*`);
    params.push(`or=(nombre.ilike.${enc},nombre_artistico.ilike.${enc},compania.ilike.${enc},email.ilike.${enc})`);
  }

  if (disciplina) {
    if (disciplina.toLowerCase() === 'sin disciplina' || disciplina === '__none__') {
      params.push('or=(disciplinas.is.null,disciplinas.eq.{})');
    } else {
      params.push(`disciplinas=cs.{${encodeURIComponent(disciplina)}}`);
    }
  }

  if (tipo && ['artista', 'proveedor', 'venue'].includes(tipo)) {
    params.push(`tipo=eq.${tipo}`);
  }

  const review = (req.query.review || '').trim();
  if (['pending_review', 'approved'].includes(review)) {
    params.push(`review_status=eq.${review}`);
  }

  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/artistas?${params.join('&')}`, {
    headers: {
      apikey: env.SUPABASE_KEY,
      Authorization: `Bearer ${env.SUPABASE_KEY}`,
      'Range-Unit': 'items',
      Range: `${offset}-${offset + limit - 1}`,
      Prefer: 'count=exact'
    }
  });
  if (!r.ok) return res.status(r.status).json({ error: await r.text() });

  const rows = await r.json();
  const total = parseTotal(r.headers.get('content-range'), rows.length);

  // El select=*,shows(count) cuenta solo vía FK legacy shows.artista_id (artista primario).
  // Añadimos un segundo count vía show_artistas para artistas vinculados N:M (no primarios)
  // y devolvemos el total unión sin duplicar.
  if (rows.length) {
    const ids = rows.map(a => a.id).filter(Boolean);
    if (ids.length) {
      const jr = await fetch(
        `${env.SUPABASE_URL}/rest/v1/show_artistas?artista_id=in.(${ids.map(encodeURIComponent).join(',')})&select=artista_id,show_id`,
        { headers: { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` } }
      );
      if (jr.ok) {
        const joinRows = await jr.json();
        const showsByArt = new Map(); // artista_id -> Set<show_id>
        for (const x of joinRows) {
          if (!showsByArt.has(x.artista_id)) showsByArt.set(x.artista_id, new Set());
          showsByArt.get(x.artista_id).add(x.show_id);
        }
        for (const a of rows) {
          const legacyCount = Array.isArray(a.shows) && a.shows[0] && typeof a.shows[0].count === 'number'
            ? a.shows[0].count : 0;
          const nmCount = showsByArt.has(a.id) ? showsByArt.get(a.id).size : 0;
          // Best-effort: el count "real" es la unión, y como la migración inserta en
          // show_artistas TODOS los vínculos (incl. el primario), el N:M es authoritative
          // cuando hay valor. Si N:M está vacío, caemos al legacy (compat con shows que
          // no han pasado por setShowArtistas todavía).
          a.shows = [{ count: nmCount > 0 ? nmCount : legacyCount }];
        }
      }
    }
  }

  return res.status(200).json({ success: true, count: rows.length, total, limit, offset, artistas: rows });
}

// Estados que enseña /admin: Borrador (status revision), Enviada (status approved:
// validada y enviada), Aprobada y Cancelada (outcome, lo marca Xavi). ?estado= filtra
// por ellos; ?status= sigue filtrando por la columna status (lo usa la skill eb-datos).
const PROPOSAL_ESTADOS = {
  borrador: ['status=eq.revision', 'outcome=is.null'],
  enviada: ['status=eq.approved', 'outcome=is.null'],
  aprobada: ['outcome=eq.won'],
  cancelada: ['outcome=eq.cancelled']
};
const OUTCOME_MISSING_RE = /outcome/i;

async function listProposals(req, res, env) {
  const status = (req.query.status || '').trim();
  const estado = (req.query.estado || '').trim();
  const q = (req.query.q || '').trim();
  const limit = clampInt(req.query.limit, 50, 1, 200);
  const offset = clampInt(req.query.offset, 0, 0, 1e6);

  const cols = 'id,status,client_name,client_company,client_email,client_phone,event_name,event_type,event_date,event_guests,event_location,category,concept_title,shows,global_margin,ghl_contact_id,ghl_opportunity_id,created_at,updated_at,approved_at,pdf_url,pdf_path,hero_image_url,first_opened_at,last_opened_at,open_count';
  const filters = [];
  if (status && ['revision', 'approved'].includes(status)) {
    filters.push(`status=eq.${encodeURIComponent(status)}`);
  }
  if (q) {
    const safe = q.replace(/[(),]/g, ' ').trim();
    const enc = encodeURIComponent(`*${safe}*`);
    filters.push(`or=(client_name.ilike.${enc},client_company.ilike.${enc},client_email.ilike.${enc},event_name.ilike.${enc})`);
  }
  const query = (withOutcome) => {
    const est = (PROPOSAL_ESTADOS[estado] || []).filter(f => withOutcome || !f.startsWith('outcome'));
    // Sin la columna outcome, aprobada y cancelada no pueden tener ninguna.
    if (!withOutcome && (estado === 'aprobada' || estado === 'cancelada')) est.push('id=is.null');
    return [`select=${cols}${withOutcome ? ',outcome,outcome_at' : ''}`, 'order=created_at.desc', ...filters, ...est].join('&');
  };
  const get = (withOutcome) => fetch(`${env.SUPABASE_URL}/rest/v1/proposals?${query(withOutcome)}`, {
    headers: {
      apikey: env.SUPABASE_KEY,
      Authorization: `Bearer ${env.SUPABASE_KEY}`,
      'Range-Unit': 'items',
      Range: `${offset}-${offset + limit - 1}`,
      Prefer: 'count=exact'
    }
  });

  // Si aún no se ha aplicado la migración 20261019_proposals_outcome.sql, la lista
  // sale igual, sin Aprobada ni Cancelada.
  let r = await get(true);
  if (!r.ok) {
    const text = await r.text();
    if (r.status !== 400 || !OUTCOME_MISSING_RE.test(text)) return res.status(r.status).json({ error: text });
    r = await get(false);
    if (!r.ok) return res.status(r.status).json({ error: await r.text() });
  }

  const rows = await r.json();
  const total = parseTotal(r.headers.get('content-range'), rows.length);
  await attachProposalCovers(env, rows);
  return res.status(200).json({ success: true, count: rows.length, total, limit, offset, proposals: rows });
}

// POST /api/admin?action=set-proposal-outcome  body: { id, outcome: 'won' | 'cancelled' | null }
// Xavi marca desde /admin que el cliente ha aprobado la propuesta o que se ha
// cancelado; null la devuelve a Enviada (o a Borrador si no se había enviado).
// Solo se aprueba una propuesta enviada. No toca status ni GHL.
async function setProposalOutcome(req, res, env) {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const id = String(body.id || '').trim();
  const outcome = body.outcome == null || body.outcome === '' ? null : String(body.outcome);
  if (!id) return res.status(400).json({ error: 'Missing id' });
  if (outcome !== null && !['won', 'cancelled'].includes(outcome)) return res.status(400).json({ error: 'outcome debe ser won, cancelled o null' });
  const headers = { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}`, 'Content-Type': 'application/json' };

  const g = await fetch(`${env.SUPABASE_URL}/rest/v1/proposals?id=eq.${encodeURIComponent(id)}&select=id,status`, { headers });
  if (!g.ok) return res.status(g.status).json({ error: await g.text() });
  const p = (await g.json())[0];
  if (!p) return res.status(404).json({ error: 'Propuesta no encontrada' });
  if (outcome === 'won' && p.status !== 'approved') {
    return res.status(409).json({ error: 'Solo se puede marcar como aprobada una propuesta enviada (validada).' });
  }

  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/proposals?id=eq.${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { ...headers, Prefer: 'return=representation' },
    body: JSON.stringify({ outcome, outcome_at: outcome ? new Date().toISOString() : null })
  });
  if (!r.ok) {
    const text = await r.text();
    if (OUTCOME_MISSING_RE.test(text)) {
      return res.status(409).json({ error: 'Falta aplicar en Supabase la migración supabase/migrations/20261019_proposals_outcome.sql.' });
    }
    return res.status(r.status).json({ error: text });
  }
  const row = (await r.json())[0] || null;
  return res.status(200).json({ success: true, id, outcome: row ? row.outcome : outcome });
}

// ---- Aperturas de propuestas (api/track-proposal.js → proposal_views) ----

const PROPOSAL_VIEW_COLS = 'id,proposal_id,session_id,event,detail,lang,country,city,device,is_bot,created_at';

// Eventos de varias propuestas, en tandas de 50 ids y páginas de 1000 filas
// (Supabase no devuelve más de 1000 por petición).
async function fetchProposalViewRows(env, ids, { humansOnly = true } = {}) {
  const headers = { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` };
  const chunks = [];
  for (let i = 0; i < ids.length; i += 50) chunks.push(ids.slice(i, i + 50));
  const pages = await Promise.all(chunks.map(async chunk => {
    const out = [];
    const inList = chunk.map(encodeURIComponent).join(',');
    for (let offset = 0; ; offset += 1000) {
      const r = await fetch(
        `${env.SUPABASE_URL}/rest/v1/proposal_views?proposal_id=in.(${inList})${humansOnly ? '&is_bot=is.false' : ''}` +
        `&select=${PROPOSAL_VIEW_COLS}&order=id.asc&limit=1000&offset=${offset}`,
        { headers }
      );
      if (!r.ok) throw new Error(`proposal_views ${r.status}: ${await r.text()}`);
      const rows = await r.json();
      out.push(...rows);
      if (rows.length < 1000) break;
    }
    return out;
  }));
  return pages.flat();
}

// Clics registrados antes del 19-oct-2026: el vídeo salía como "link" y las
// flechas de las fotos como "boton ›", sin decir de qué show.
function normalizeProposalClick(d) {
  const text = String(d.text || '').trim();
  let kind = d.kind || 'boton';
  if (kind === 'link' && /youtube\.com|youtu\.be|vimeo\.com/.test(String(d.href || ''))) kind = 'video';
  if (kind === 'boton' && /^[‹›]$/.test(text)) kind = 'fotos';
  return { kind, text: text || null, section: d.section || null, name: d.name || null };
}

// Agrupa los eventos de una propuesta por visita (session_id), la más reciente primero.
function groupProposalVisits(rows) {
  const sessions = {};
  [...rows].sort((a, b) => new Date(a.created_at) - new Date(b.created_at) || a.id - b.id).forEach(ev => {
    const key = ev.session_id || `ev-${ev.id}`;
    const s = sessions[key] || (sessions[key] = {
      session_id: key, started_at: ev.created_at, country: ev.country, city: ev.city,
      device: ev.device, lang: ev.lang, is_bot: !!ev.is_bot, engaged: false, seconds: 0, scroll: 0, sections: [], clicks: [], dwell: {}, photos: {}
    });
    const d = ev.detail || {};
    if (ev.event === 'engaged') s.engaged = true;
    if (ev.event === 'leave') {
      s.seconds = Math.max(s.seconds, Number(d.seconds) || 0);
      s.scroll = Math.max(s.scroll, Number(d.scroll) || 0);
      // dwell: segundos por sección desde el envío anterior (propuesta.html, desde el 16-oct-2026).
      if (d.dwell && typeof d.dwell === 'object') {
        Object.entries(d.dwell).forEach(([k, v]) => { s.dwell[k] = (s.dwell[k] || 0) + (Number(v) || 0); });
      }
      // photos: segundos en pantalla y llegadas con las flechas por foto (desde el 19-oct-2026).
      if (Array.isArray(d.photos)) {
        d.photos.forEach(ph => {
          if (!ph || !ph.u) return;
          const k = `${ph.s}\n${ph.u}`;
          const a = s.photos[k] || (s.photos[k] = { section: ph.s || null, url: String(ph.u), seconds: 0, views: 0 });
          a.seconds += Number(ph.t) || 0;
          a.views += Number(ph.n) || 0;
        });
      }
    }
    if (ev.event === 'section' && d.section && !s.sections.some(x => x.section === d.section)) {
      s.sections.push({ section: d.section, name: d.name || null });
    }
    if (ev.event === 'click') s.clicks.push(normalizeProposalClick(d));
  });
  const visits = Object.values(sessions).sort((a, b) => new Date(b.started_at) - new Date(a.started_at));
  visits.forEach(v => {
    Object.keys(v.dwell).forEach(k => {
      if (!v.sections.some(x => x.section === k)) v.sections.push({ section: k, name: null });
    });
    v.sections.forEach(x => { x.seconds = Math.round(v.dwell[x.section] || 0); });
    delete v.dwell;
    v.photos = Object.values(v.photos);
  });
  return visits;
}

// Shows de la propuesta tal como los guarda save-proposal (array o string JSON).
function proposalShowList(shows) {
  let v = shows;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { v = []; } }
  return Array.isArray(v) ? v.filter(s => s && s.id).map(s => ({ section: `show:${s.id}`, id: s.id, name: s.name || s.id })) : [];
}

// Resumen de las visitas de personas (sin escáneres ni cargas sin interacción):
// tiempo total, segundos y clics por sección, shows que no llegó a ver y la última visita.
function summarizeProposalVisits(visits, shows) {
  const human = visits.filter(v => v.engaged && !v.is_bot);
  const showList = proposalShowList(shows);
  const showName = new Map(showList.map(s => [s.section, s.name]));
  const bySection = new Map();
  human.forEach(v => v.sections.forEach(x => {
    const a = bySection.get(x.section) || { section: x.section, name: x.name || showName.get(x.section) || null, seconds: 0, visits: 0, clicks: {} };
    a.seconds += x.seconds;
    a.visits += 1;
    bySection.set(x.section, a);
  }));
  const clicks = {};
  human.forEach(v => v.clicks.forEach(c => {
    clicks[c.kind] = (clicks[c.kind] || 0) + 1;
    if (!c.section) return;
    const a = bySection.get(c.section) || { section: c.section, name: c.name || showName.get(c.section) || null, seconds: 0, visits: 0, clicks: {} };
    a.clicks[c.kind] = (a.clicks[c.kind] || 0) + 1;
    bySection.set(c.section, a);
  }));
  // Fotos que más ha mirado, sumando las visitas de personas.
  const byPhoto = new Map();
  human.forEach(v => v.photos.forEach(ph => {
    const k = `${ph.section}\n${ph.url}`;
    const a = byPhoto.get(k) || { section: ph.section, name: showName.get(ph.section) || null, url: ph.url, seconds: 0, views: 0 };
    a.seconds += ph.seconds;
    a.views += ph.views;
    byPhoto.set(k, a);
  }));
  const last = human[0] || null;
  return {
    visits: human.length,
    // Los segundos por sección empezaron el 16-oct-2026: las visitas de antes dicen qué vio, no cuánto.
    timed: human.some(v => v.sections.some(x => x.seconds > 0)),
    // Cargas sin interacción: puede ser la persona echando un vistazo o un escáner sin firma de bot.
    glimpses: visits.filter(v => !v.engaged && !v.is_bot).length,
    seconds: human.reduce((t, v) => t + v.seconds, 0),
    scroll: human.reduce((m, v) => Math.max(m, v.scroll), 0),
    first_at: human.length ? human[human.length - 1].started_at : null,
    last_at: last ? last.started_at : null,
    last_device: last ? last.device : null,
    last_place: last ? ([last.city, last.country].filter(Boolean).join(', ') || null) : null,
    sections: [...bySection.values()].sort((a, b) => b.seconds - a.seconds || b.visits - a.visits),
    photos: [...byPhoto.values()].sort((a, b) => b.seconds - a.seconds || b.views - a.views),
    // Shows que no llegaron a quedar a la vista (un clic en su vídeo o sus fotos cuenta como visto).
    unseen: human.length ? showList.filter(s => {
      const x = bySection.get(s.section);
      return !x || (!x.visits && !Object.keys(x.clicks).length);
    }).map(s => ({ section: s.section, name: s.name })) : [],
    clicks
  };
}

// GET /api/admin?action=ghl-lost-proposals[&formato=sql]
// Solo lectura. Propuestas cuya oportunidad de GHL (pipeline Clientes) está en la
// etapa Lost o con estado lost, cruzadas por la URL de propuesta validada de la
// oportunidad, para pasarlas a Cancelada (Ramiro 2026-10-20). No
// escribe nada: devuelve la lista y el SQL para lanzarlo en Supabase, con copia de
// seguridad y vuelta atrás. Con formato=sql devuelve solo el SQL, en texto.
async function fetchClientOpportunities(env) {
  const parse = (g) => { try { return JSON.parse(g.body); } catch { return {}; } };
  const stages = new Map();
  const pl = await ghlFetch('GET', `/opportunities/pipelines?locationId=${encodeURIComponent(env.GHL_LOC)}`, env);
  if (pl.skipped) throw new Error('GHL sin configurar (GHL_API_KEY / GHL_LOCATION_ID)');
  if (!pl.ok) throw new Error(`GHL pipelines ${pl.status}: ${String(pl.body).slice(0, 160)}`);
  (parse(pl).pipelines || []).forEach(p => (p.stages || []).forEach(s => stages.set(s.id, s.name)));

  // Todas las oportunidades del pipeline Clientes, de 100 en 100. GHL pagina con
  // startAfter / startAfterId (meta); si no los da, por page.
  const seen = new Set();
  const opportunities = [];
  let cursor = '', page = 1;
  for (let i = 0; i < 50; i++) {
    const q = `location_id=${encodeURIComponent(env.GHL_LOC)}` +
      (env.GHL_PIPELINE_CLIENTES ? `&pipeline_id=${encodeURIComponent(env.GHL_PIPELINE_CLIENTES)}` : '') +
      `&limit=100${cursor || `&page=${page}`}`;
    const g = await ghlFetch('GET', `/opportunities/search?${q}`, env);
    if (!g.ok) throw new Error(`GHL opportunities ${g.status}: ${String(g.body).slice(0, 160)}`);
    const d = parse(g);
    const fresh = (d.opportunities || []).filter(o => o && o.id && !seen.has(o.id));
    fresh.forEach(o => { seen.add(o.id); opportunities.push(o); });
    if ((d.opportunities || []).length < 100 || !fresh.length) break;
    const m = d.meta || {};
    cursor = m.startAfterId && m.startAfter ? `&startAfter=${encodeURIComponent(m.startAfter)}&startAfterId=${encodeURIComponent(m.startAfterId)}` : '';
    page += 1;
  }
  return { opportunities, stages };
}

// Campo url_propuesta_validada de la OPPORTUNITY (el mismo que escriben
// save-proposal y validate-proposal): lleva propuesta.html?id=<id de la propuesta>.
const OPP_URL_PROPUESTA_VALIDADA = '40FFHGx5fYeV3VOK0yC4';
const oppFieldValue = (opp, id) => {
  const f = (opp && opp.customFields || []).find(x => x.id === id);
  return String((f && (f.fieldValueString ?? f.fieldValue ?? f.field_value ?? f.value)) || '').trim();
};
const proposalIdFromUrl = (url) => {
  if (!url) return null;
  try { return new URL(url).searchParams.get('id'); } catch { const m = /[?&]id=([^&#\s]+)/.exec(url); return m ? decodeURIComponent(m[1]) : null; }
};

async function ghlLostProposals(req, res, env) {
  let ghl;
  try { ghl = await fetchClientOpportunities(env); } catch (err) { return res.status(502).json({ error: err.message }); }
  const lost = ghl.opportunities.filter(o => {
    const stage = ghl.stages.get(o.pipelineStageId) || '';
    return o.status === 'lost' || /\blost\b|perdid/i.test(stage);
  });

  // La propuesta de cada oportunidad perdida es la de su URL de propuesta validada
  // (Ramiro 2026-10-20). Si la búsqueda no trae los custom fields, se pide la
  // oportunidad entera, de 5 en 5.
  const parse = (g) => { try { return JSON.parse(g.body); } catch { return {}; } };
  const needFull = lost.filter(o => !Array.isArray(o.customFields));
  for (let i = 0; i < needFull.length; i += 5) {
    await Promise.all(needFull.slice(i, i + 5).map(async o => {
      const g = await ghlFetch('GET', `/opportunities/${encodeURIComponent(o.id)}`, env);
      if (g.ok) o.customFields = (parse(g).opportunity || {}).customFields || [];
    }));
  }

  const r = await fetch(
    `${env.SUPABASE_URL}/rest/v1/proposals?select=id,status,outcome,client_name,client_email,event_name,event_type&limit=5000`,
    { headers: { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` } }
  );
  if (!r.ok) return res.status(r.status).json({ error: await r.text() });
  const props = new Map((await r.json()).map(p => [p.id, p]));

  const estado = (p) => p.outcome === 'won' ? 'aprobada' : p.outcome === 'cancelled' ? 'cancelada' : p.status === 'approved' ? 'enviada' : 'borrador';
  const matches = [], sinUrl = [], sinPropuesta = [];
  lost.forEach(o => {
    const url = oppFieldValue(o, OPP_URL_PROPUESTA_VALIDADA);
    const pid = proposalIdFromUrl(url);
    const opp = { oportunidad: o.name || o.id, etapa_ghl: ghl.stages.get(o.pipelineStageId) || null, estado_ghl: o.status || null };
    if (!pid) { sinUrl.push(opp.oportunidad); return; }
    const p = props.get(pid);
    if (!p) { sinPropuesta.push({ ...opp, url }); return; }
    matches.push({
      id: p.id,
      cliente: (p.client_name || '').trim() || (p.client_email || '').trim() || null,
      evento: (p.event_name || '').trim() || (p.event_type || '').trim() || null,
      estado_actual: estado(p),
      ...opp
    });
  });
  const toCancel = matches.filter(m => m.estado_actual !== 'cancelada');
  const porEstado = toCancel.reduce((acc, m) => { acc[m.estado_actual] = (acc[m.estado_actual] || 0) + 1; return acc; }, {});

  const ids = toCancel.map(m => `'${String(m.id).replace(/'/g, "''")}'`).join(', ');
  const sql = toCancel.length ? [
    `-- Propuestas cuya oportunidad está perdida (Lost) en GHL → Cancelada. ${toCancel.length} propuestas.`,
    '-- Cruzadas por la URL de propuesta validada de cada oportunidad.',
    `-- Generado ${new Date().toISOString()} por /api/admin?action=ghl-lost-proposals`,
    '',
    '-- 1) Copia de seguridad',
    'CREATE TABLE IF NOT EXISTS proposals_estado_backup_ghl_lost AS',
    '  SELECT id, status, outcome, outcome_at, now() AS copiado_en FROM proposals;',
    '',
    '-- 2) Cambio',
    'BEGIN;',
    `UPDATE proposals SET outcome = 'cancelled', outcome_at = now()`,
    `WHERE id IN (${ids})`,
    `  AND outcome IS DISTINCT FROM 'cancelled';`,
    'COMMIT;',
    '',
    '-- 3) Solo para deshacer',
    '-- UPDATE proposals p SET outcome = b.outcome, outcome_at = b.outcome_at',
    '-- FROM proposals_estado_backup_ghl_lost b WHERE b.id = p.id;'
  ].join('\n') : '-- No hay propuestas que pasar a Cancelada.';

  if ((req.query.formato || '') === 'sql') {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.status(200).end(sql);
  }
  return res.status(200).json({
    success: true,
    ghl: { oportunidades: ghl.opportunities.length, perdidas: lost.length },
    a_cancelar: toCancel.length,
    ya_canceladas: matches.length - toCancel.length,
    estado_actual: porEstado,
    // Perdidas que no se tocan: sin URL validada (nunca se validó su propuesta) o con
    // una URL cuyo id no está en la tabla de propuestas.
    perdidas_sin_url_validada: sinUrl.length,
    perdidas_sin_url_validada_nombres: sinUrl.slice(0, 50),
    perdidas_con_url_sin_propuesta: sinPropuesta,
    propuestas: toCancel,
    sql
  });
}

// GET /api/admin?action=leads-evolucion
// Solo lectura. Evolución mensual de leads para la pestaña Leads del admin: cada
// oportunidad del pipeline Clientes (ventas) de GHL es un lead (alguien pidió
// presupuesto, venga de LinkedIn, de la web, de hola@ o directamente a Xavi),
// contada en el mes en que se creó (hora de Madrid). Devuelve la serie mensual
// con desglose por fuente y ganadas, y la comparativa del mes en curso con el
// mes anterior y con el mismo mes del año pasado, a mismo día del mes.
// Fuentes reales vistas el 22-dic-2026: «hola» y «EMAIL» (correo a hola@),
// «Web Elementor · <página>» y «Form Cliente» (web), «LinkedIn», y vacío o
// «Make» (creadas a mano o por automatización).
function leadFuente(source) {
  const s = String(source || '');
  if (/linkedin/i.test(s)) return 'linkedin';
  if (/hola|email|correo/i.test(s)) return 'email';
  if (/elementor|form|web|contacto/i.test(s)) return 'web';
  return 'otro';
}
async function calcularLeadsEvolucion(env) {
  const ghl = await fetchClientOpportunities(env);
  // Fecha local de Madrid (YYYY-MM-DD); en-CA da ese formato.
  const fechaMadrid = (d) => (isNaN(d) ? null : d.toLocaleDateString('en-CA', { timeZone: 'Europe/Madrid' }));
  const vacio = (mes) => ({ mes, total: 0, ganadas: 0, fuentes: { linkedin: 0, web: 0, email: 0, otro: 0 } });
  const meses = new Map(); // 'YYYY-MM' → mes ± _dias (día del mes de cada lead)
  for (const o of ghl.opportunities) {
    const f = fechaMadrid(new Date(o.createdAt));
    if (!f) continue;
    const clave = f.slice(0, 7);
    let m = meses.get(clave);
    if (!m) { m = { ...vacio(clave), _dias: [] }; meses.set(clave, m); }
    m.total += 1;
    // El pipeline no usa status=won: las ganadas están en la etapa Won.
    if (o.status === 'won' || /\bwon\b|ganad/i.test(ghl.stages.get(o.pipelineStageId) || '')) m.ganadas += 1;
    m.fuentes[leadFuente(o.source)] += 1;
    m._dias.push(Number(f.slice(8, 10)));
  }
  const hoy = fechaMadrid(new Date());
  const diaHoy = Number(hoy.slice(8, 10));
  const mesActual = hoy.slice(0, 7);
  // 'YYYY-MM' n meses antes (n negativo avanza).
  const mesAntes = (mes, n) => {
    const d = new Date(Date.UTC(Number(mes.slice(0, 4)), Number(mes.slice(5, 7)) - 1 - n, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  };
  const aMismoDia = (mes) => { const m = meses.get(mes); return m ? m._dias.filter(d => d <= diaHoy).length : 0; };
  const totalMes = (mes) => { const m = meses.get(mes); return m ? m.total : 0; };

  // Serie continua (con los meses a cero) desde el primer lead hasta hoy.
  const claves = [...meses.keys()].sort();
  const serie = [];
  for (let mes = claves[0] || mesActual; mes <= mesActual; mes = mesAntes(mes, -1)) {
    const { _dias, ...m } = meses.get(mes) || vacio(mes);
    serie.push(m);
  }
  const primerMes = claves[0] || null;
  const conDatos = (mes) => !!primerMes && mes >= primerMes;
  return {
    success: true,
    generado: new Date().toISOString(),
    oportunidades: ghl.opportunities.length,
    dia: diaHoy,
    primer_mes: primerMes,
    meses: serie,
    comparativas: {
      mes_actual: { mes: mesActual, total: totalMes(mesActual) },
      mes_anterior: { mes: mesAntes(mesActual, 1), mismo_dia: aMismoDia(mesAntes(mesActual, 1)), total: totalMes(mesAntes(mesActual, 1)), con_datos: conDatos(mesAntes(mesActual, 1)) },
      anyo_anterior: { mes: mesAntes(mesActual, 12), mismo_dia: aMismoDia(mesAntes(mesActual, 12)), total: totalMes(mesAntes(mesActual, 12)), con_datos: conDatos(mesAntes(mesActual, 12)) }
    }
  };
}

// La foto diaria se guarda en linkedin_metricas (clave → JSON), fila 'leads-evolucion',
// para no necesitar una migración nueva. linkedin-metricas solo cuenta como histórico
// las filas con fecha, así que esta no le estorba.
const LEADS_FILA = 'leads-evolucion';
async function guardarLeadsEvolucion(env, datos) {
  return fetch(`${env.SUPABASE_URL}/rest/v1/linkedin_metricas?on_conflict=id`, {
    method: 'POST',
    headers: {
      apikey: env.SUPABASE_KEY,
      Authorization: `Bearer ${env.SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal'
    },
    body: JSON.stringify([{ id: LEADS_FILA, datos, updated_at: new Date().toISOString() }])
  });
}

// GET /api/admin?action=leads-cron — cron diario de Vercel (/api/leads-cron, ver
// vercel.json): lee GHL y guarda la foto que sirve leads-evolucion. Mismo acceso que
// dashboard-cron: Bearer CRON_SECRET o sesión del equipo. Está en ACCIONES_SIN_SESION
// para que llegue hasta aquí, y por eso no devuelve datos, solo el recibo.
async function leadsCron(req, res, env) {
  const esCron = !!process.env.CRON_SECRET && String(req.headers.authorization || '') === `Bearer ${process.env.CRON_SECRET}`;
  if (!esCron && !(await esEquipo(req))) return res.status(401).json({ error: 'No autorizado' });
  let datos;
  try { datos = await calcularLeadsEvolucion(env); } catch (err) { return res.status(502).json({ error: err.message }); }
  const r = await guardarLeadsEvolucion(env, datos);
  if (!r.ok) return res.status(500).json({ error: `Supabase ${r.status}: ${(await r.text()).slice(0, 200)}` });
  return res.status(200).json({ ok: true, generado: datos.generado, oportunidades: datos.oportunidades });
}

// GET /api/admin?action=leads-evolucion — sirve la foto del cron diario; si aún no
// hay (primer uso o fila borrada), calcula de GHL en el momento y la guarda.
async function leadsEvolucion(req, res, env) {
  const r = await fetch(
    `${env.SUPABASE_URL}/rest/v1/linkedin_metricas?id=eq.${LEADS_FILA}&select=datos,updated_at`,
    { headers: { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` } }
  );
  if (r.ok) {
    const [fila] = await r.json();
    if (fila && fila.datos) return res.status(200).json(fila.datos);
  }
  let datos;
  try { datos = await calcularLeadsEvolucion(env); } catch (err) { return res.status(502).json({ error: err.message }); }
  await guardarLeadsEvolucion(env, datos).catch(() => {});
  return res.status(200).json(datos);
}

// GET /api/admin?action=proposal-views&id=<proposalId>[&limit=1000]
// Eventos que registra api/track-proposal.js en la vista cliente, agrupados por
// visita (session_id) para el diálogo "Aperturas" de /admin, más un resumen de
// las visitas de personas: tiempo total y secciones que más han mirado.
async function proposalViews(req, res, env) {
  const id = (req.query.id || '').trim();
  if (!id) return res.status(400).json({ error: 'Missing id' });
  const limit = clampInt(req.query.limit, 1000, 1, 5000);
  const headers = { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` };

  const [r, pr] = await Promise.all([
    fetch(
      `${env.SUPABASE_URL}/rest/v1/proposal_views?proposal_id=eq.${encodeURIComponent(id)}` +
      `&select=${PROPOSAL_VIEW_COLS}&order=created_at.desc&limit=${limit}`,
      { headers }
    ),
    fetch(`${env.SUPABASE_URL}/rest/v1/proposals?id=eq.${encodeURIComponent(id)}&select=shows,status,client_name,client_company,client_email,event_name,event_type,created_at,approved_at`, { headers })
  ]);
  if (!r.ok) return res.status(r.status).json({ error: await r.text() });
  const rows = await r.json();
  const proposal = pr.ok ? (await pr.json())[0] : null;

  const visits = groupProposalVisits(rows);
  const summary = summarizeProposalVisits(visits, proposal && proposal.shows);
  // Zonas en el orden de la página (portada, concepto, shows, precios, condiciones),
  // con las que no llegó a ver a 0: es lo que dibuja "Dónde se para más" en /admin.
  const bySection = new Map(summary.sections.map(x => [x.section, x]));
  const zone = (section, name) => {
    const x = bySection.get(section);
    return { section, name: name || (x && x.name) || null, seconds: x ? x.seconds : 0, visits: x ? x.visits : 0, clicks: x ? x.clicks : {} };
  };
  const layout = [zone('hero'), zone('concept')]
    .concat(proposalShowList(proposal && proposal.shows).map(s => zone(s.section, s.name)))
    .concat(bySection.has('summary') ? [zone('summary')] : [])
    .concat([zone('conditions')]);
  const meta = proposal ? {
    client: (proposal.client_name || '').trim() || (proposal.client_company || '').trim() || (proposal.client_email || '').trim() || null,
    event: (proposal.event_name || '').trim() || (proposal.event_type || '').trim() || null,
    status: proposal.status,
    sent_at: proposal.status === 'approved' ? proposal.approved_at : null,
    created_at: proposal.created_at
  } : null;
  return res.status(200).json({ success: true, count: rows.length, proposal: meta, summary, layout, visits, events: rows });
}

// Portada por defecto de cada categoría: la misma defaultImage de
// CATEGORY_CONFIG en propuesta.html, en la miniatura 150x150 que genera WordPress
// (el original de "shows" pesa 1,7 MB).
const PROPOSAL_DEFAULT_COVER = {
  danza: 'https://www.eventosbarcelona.com/wp-content/uploads/2025/06/DSC05295-150x150.jpg',
  musica: 'https://www.eventosbarcelona.com/wp-content/uploads/2024/04/GB3-150x150.jpg',
  circo: 'https://www.eventosbarcelona.com/wp-content/uploads/2024/08/MG_0093-150x150.jpg',
  wow: 'https://www.eventosbarcelona.com/wp-content/uploads/2024/03/led-dancers-eventos-barcelona-2-150x150.jpg',
  shows: 'https://www.eventosbarcelona.com/wp-content/uploads/2025/06/Captura-de-Pantalla-2025-04-06-a-las-11.40.23-150x150.png'
};

// Miniatura de cada fila en /admin → Propuestas: la misma portada que ve el
// cliente en propuesta.html (hero_image_url elegida, la primera foto del primer
// show o, sin shows, la portada por defecto de su categoría).
async function attachProposalCovers(env, rows) {
  const firstShow = (p) => {
    let shows = p.shows;
    if (typeof shows === 'string') { try { shows = JSON.parse(shows); } catch { shows = []; } }
    return Array.isArray(shows) ? shows[0] : null;
  };
  const firstShowId = (p) => {
    const first = firstShow(p);
    return first && first.id ? String(first.id) : null;
  };
  // Imagen del banco elegida para ese show solo en esta propuesta.
  const firstShowCustom = (p) => {
    const first = firstShow(p);
    return first && Array.isArray(first.customImageUrls) ? first.customImageUrls[0] || null : null;
  };
  const ids = uniq(rows.filter(p => !p.hero_image_url && !firstShowCustom(p)).map(firstShowId));
  const imageByShow = new Map();
  if (ids.length) {
    try {
      const r = await fetch(
        `${env.SUPABASE_URL}/rest/v1/shows?id=in.(${ids.map(encodeURIComponent).join(',')})&select=id,image_url,image_urls`,
        { headers: { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` } }
      );
      if (r.ok) {
        for (const s of await r.json()) {
          const primary = (Array.isArray(s.image_urls) ? s.image_urls.filter(Boolean)[0] : null) || s.image_url;
          if (primary) imageByShow.set(s.id, primary);
        }
      }
    } catch (e) { /* best-effort: sin miniatura, la fila sigue con iniciales */ }
  }
  for (const p of rows) {
    p.cover_url = p.hero_image_url || firstShowCustom(p) || imageByShow.get(firstShowId(p))
      || PROPOSAL_DEFAULT_COVER[p.category] || PROPOSAL_DEFAULT_COVER.shows;
  }
}

// Borra una propuesta de Supabase. Best-effort: borra también el PDF del
// storage si tenía uno. NO toca GHL (la opportunity/contact viven aparte y
// las propuestas se regeneran; solo se limpia el registro Supabase). El link
// url_propuesta_validada en GHL puede quedar apuntando a un id inexistente,
// pero eso es aceptable — es un registro histórico.
async function deleteProposal(req, res, env) {
  const id = (req.body && req.body.id || '').trim();
  if (!id) return res.status(400).json({ error: 'Missing id' });

  const sbHeaders = {
    apikey: env.SUPABASE_KEY,
    Authorization: `Bearer ${env.SUPABASE_KEY}`,
    'Content-Type': 'application/json'
  };

  // 1. Leer pdf_path para limpiar el storage
  let pdfPath = null;
  try {
    const r = await fetch(
      `${env.SUPABASE_URL}/rest/v1/proposals?id=eq.${encodeURIComponent(id)}&select=pdf_path`,
      { headers: sbHeaders }
    );
    if (r.ok) {
      const rows = await r.json();
      if (!rows.length) return res.status(404).json({ error: 'Propuesta no encontrada' });
      pdfPath = rows[0].pdf_path || null;
    }
  } catch (e) { /* sigue: el delete es lo crítico */ }

  // 2. Borrar el PDF del bucket (best-effort)
  if (pdfPath) {
    try {
      await fetch(`${env.SUPABASE_URL}/storage/v1/object/propuestas-pdf/${pdfPath}`, {
        method: 'DELETE', headers: { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` }
      });
    } catch (e) { /* no bloquea */ }
  }

  // 3. Borrar la fila
  const del = await fetch(`${env.SUPABASE_URL}/rest/v1/proposals?id=eq.${encodeURIComponent(id)}`, {
    method: 'DELETE', headers: sbHeaders
  });
  if (!del.ok) return res.status(del.status).json({ error: await del.text() });

  return res.status(200).json({ success: true, id, pdf_deleted: !!pdfPath });
}

// Borrado masivo desde el admin (casillas de la lista de Propuestas). Lo mismo
// que deleteProposal, pero para varias a la vez y en dos llamadas a Supabase
// en vez de tres por propuesta. Body: { ids: [id, ...] }.
const MAX_BORRADO_MASIVO = 200; // lo que carga la lista (list-proposals limit=200)
async function deleteProposals(req, res, env) {
  const raw = req.body && req.body.ids;
  if (!Array.isArray(raw) || !raw.length) return res.status(400).json({ error: 'Missing ids' });
  const ids = [...new Set(raw.map(v => String(v || '').trim()))];
  if (ids.length > MAX_BORRADO_MASIVO) {
    return res.status(400).json({ error: `Máximo ${MAX_BORRADO_MASIVO} propuestas por borrado` });
  }
  // Sin comas, comillas ni paréntesis: van dentro de id=in.(...)
  if (ids.some(id => !/^[A-Za-z0-9_-]{1,64}$/.test(id))) return res.status(400).json({ error: 'id inválido' });

  const sbHeaders = {
    apikey: env.SUPABASE_KEY,
    Authorization: `Bearer ${env.SUPABASE_KEY}`,
    'Content-Type': 'application/json'
  };

  // 1. Borrar las filas y quedarse con lo borrado (pdf_path incluido)
  const del = await fetch(
    `${env.SUPABASE_URL}/rest/v1/proposals?id=in.(${ids.join(',')})&select=id,pdf_path`,
    { method: 'DELETE', headers: { ...sbHeaders, Prefer: 'return=representation' } }
  );
  if (!del.ok) return res.status(del.status).json({ error: await del.text() });
  const borradas = await del.json();

  // 2. Borrar sus PDF del bucket en una sola llamada (best-effort)
  const pdfs = borradas.map(p => p.pdf_path).filter(Boolean);
  if (pdfs.length) {
    try {
      await fetch(`${env.SUPABASE_URL}/storage/v1/object/propuestas-pdf`, {
        method: 'DELETE', headers: sbHeaders, body: JSON.stringify({ prefixes: pdfs })
      });
    } catch (e) { /* no bloquea: las filas ya están borradas */ }
  }

  const hechas = new Set(borradas.map(p => p.id));
  return res.status(200).json({
    success: true,
    deleted: borradas.length,
    not_found: ids.filter(id => !hechas.has(id)),
    pdf_deleted: pdfs.length
  });
}

// Duplica una propuesta: crea una copia nueva (id fresco que genera Postgres)
// con todo el contenido, pero status='revision' y sin datos de aprobación/PDF.
// Mantiene client + ghl_contact_id/opportunity_id → la copia es una NUEVA
// VERSIÓN del mismo cliente (encaja con el listado agrupado por cliente).
async function duplicateProposal(req, res, env) {
  const id = (req.body && req.body.id || '').trim();
  if (!id) return res.status(400).json({ error: 'Missing id' });

  const sbHeaders = {
    apikey: env.SUPABASE_KEY,
    Authorization: `Bearer ${env.SUPABASE_KEY}`,
    'Content-Type': 'application/json'
  };

  // 1. Leer la propuesta origen completa
  const r = await fetch(
    `${env.SUPABASE_URL}/rest/v1/proposals?id=eq.${encodeURIComponent(id)}&limit=1`,
    { headers: sbHeaders }
  );
  if (!r.ok) return res.status(r.status).json({ error: await r.text() });
  const rows = await r.json();
  if (!rows.length) return res.status(404).json({ error: 'Propuesta no encontrada' });
  const src = rows[0];

  // 2. Construir la copia: quitar id/timestamps/aprobación/PDF, forzar revision.
  //    Postgres genera el id nuevo (default). created_at/updated_at por default.
  const copy = { ...src };
  delete copy.id;
  delete copy.created_at;
  delete copy.updated_at;
  delete copy.approved_at;
  delete copy.approved_by;
  delete copy.pdf_url;
  delete copy.pdf_path;
  // Ni aperturas ni Aprobada / Cancelada: la versión nueva no la ha visto nadie.
  delete copy.first_opened_at;
  delete copy.last_opened_at;
  delete copy.outcome;
  delete copy.outcome_at;
  copy.open_count = 0;
  copy.status = 'revision';

  // 3. Insertar
  const ins = await fetch(`${env.SUPABASE_URL}/rest/v1/proposals`, {
    method: 'POST',
    headers: { ...sbHeaders, Prefer: 'return=representation' },
    body: JSON.stringify(copy)
  });
  if (!ins.ok) return res.status(ins.status).json({ error: await ins.text() });
  const created = await ins.json();
  const newRow = Array.isArray(created) ? created[0] : created;

  return res.status(200).json({ success: true, id: newRow.id, sourceId: id, proposal: newRow });
}

// Asegura que un lead tenga propuesta + URL en la opportunity. Pensado para
// llamarse desde Make (u otra automatización) al crear un lead: los leads que
// entran por Make no pasan por lead-cliente, así que quedan sin propuesta y sin
// url_generador_propuesta. Idempotente:
//   - Si el lead YA tiene propuesta (por ghl_contact_id o email), la reusa.
//   - Si no, crea una propuesta shell (status=revision, sin shows) linkeada.
//   - Siempre (re)escribe la URL en la opp.
// Body flexible: { contactId?, opportunityId?, email?, name? }. Con cualquiera
// que permita resolver el contacto alcanza.
async function ensureProposalForLead(req, res, env) {
  const body = req.body || {};
  const q = req.query || {};
  // Acepta datos por body O por query string. El query string permite que un
  // Workflow de GHL llame al endpoint con ?contactId={{contact.id}} sin depender
  // del formato del payload (más robusto entre versiones de GHL / módulos de Make).
  let contactId = String(body.contactId || body.contact_id || q.contactId || q.contact_id || '').trim();
  let opportunityId = String(body.opportunityId || body.opportunity_id || q.opportunityId || q.opportunity_id || '').trim();
  const emailIn = String(body.email || q.email || '').trim().toLowerCase();
  const nameIn = String(body.name || body.nombre || q.name || q.nombre || '').trim();

  const sbHdr = {
    apikey: env.SUPABASE_KEY,
    Authorization: `Bearer ${env.SUPABASE_KEY}`,
    'Content-Type': 'application/json'
  };
  const parse = (g) => { try { return JSON.parse(g.body); } catch { return {}; } };

  // 1. Resolver contactId desde opp si hace falta
  if (opportunityId && !contactId) {
    const g = await ghlFetch('GET', `/opportunities/${encodeURIComponent(opportunityId)}`, env);
    if (g.ok) contactId = parse(g).opportunity?.contactId || contactId;
  }
  // Resolver por email si aún no hay contacto
  let contact = null;
  if (!contactId && emailIn) {
    const s = await ghlFetch('GET', `/contacts/search/duplicate?locationId=${env.GHL_LOC}&email=${encodeURIComponent(emailIn)}`, env);
    if (s.ok) { contact = parse(s).contact; contactId = contact?.id || ''; }
  }
  if (!contactId) return res.status(400).json({ error: 'No se pudo resolver el contacto. Pasá contactId, opportunityId o email.' });

  // Datos del contacto para nombre/email/empresa
  if (!contact) {
    const cr = await ghlFetch('GET', `/contacts/${encodeURIComponent(contactId)}`, env);
    if (cr.ok) contact = parse(cr).contact;
  }
  const clientName = nameIn || [contact?.firstName, contact?.lastName].filter(Boolean).join(' ').trim() || contact?.contactName || contact?.companyName || 'Cliente';
  const clientEmail = emailIn || contact?.email || '';
  const clientCompany = contact?.companyName || '';

  // 2. Resolver opp si no vino: la del contacto en el pipeline.
  //    Si Make.com llama justo tras crear el contact pero antes de crear la
  //    opp (delay habitual 1-3s), la primera búsqueda devuelve vacío. Segundo
  //    intento con 3.5s de espera cubre el 95% de casos y evita el barrido
  //    diario para escrituras urgentes.
  //    Entre varias opps se queda con la del pipeline Clientes: antes cogía la
  //    primera, y si era la de Proveedores le escribía ahí la URL.
  const CLIENTES = env.GHL_PIPELINE_CLIENTES;
  let oppPipelineId = '';
  let otherPipelineOpps = 0;
  const pickOpp = (opps) => {
    const list = Array.isArray(opps) ? opps : [];
    const mine = CLIENTES ? list.find(x => x.pipelineId === CLIENTES) : list[0];
    otherPipelineOpps = CLIENTES ? list.filter(x => x.pipelineId !== CLIENTES).length : 0;
    if (mine) { opportunityId = mine.id; oppPipelineId = mine.pipelineId || ''; }
    return list.length;
  };
  if (opportunityId) {
    const go = await ghlFetch('GET', `/opportunities/${encodeURIComponent(opportunityId)}`, env);
    if (go.ok) oppPipelineId = parse(go).opportunity?.pipelineId || '';
  } else {
    const o = await ghlFetch('GET', `/opportunities/search?location_id=${env.GHL_LOC}&contact_id=${encodeURIComponent(contactId)}`, env);
    const found = o.ok ? pickOpp(parse(o).opportunities) : 0;
    if (!found) {
      await new Promise(r => setTimeout(r, 3500));
      const o2 = await ghlFetch('GET', `/opportunities/search?location_id=${env.GHL_LOC}&contact_id=${encodeURIComponent(contactId)}`, env);
      if (o2.ok) pickOpp(parse(o2).opportunities);
    }
  }

  // 2b. Solo los clientes llevan propuesta (weekly 7-oct, Xavi: "no puede ser
  //     que me genere una propuesta de proveedores"). Entre el 14-sep y el
  //     7-oct se crearon 25 propuestas vacías para proveedores y artistas que
  //     escribían a hola@. Se corta aquí, en el servidor, para que dé igual
  //     quién llame (n8n, workflows de GHL, el barrido). Se responde 200 para
  //     que n8n no lo trate como error y reintente.
  //     Sin ninguna opp todavía se sigue creando como antes: n8n a veces llama
  //     antes de crear la opp y no queremos perder leads.
  const ctField = (contact?.customFields || []).find(f => f.id === GHL_CONTACT_TYPE_FIELD);
  const contactType = ctField ? (Array.isArray(ctField.value) ? ctField.value[0] : ctField.value) : '';
  let notClient = '';
  if (NON_CLIENT_CONTACT_TYPES.has(contactType)) notClient = `contact_type=${contactType}`;
  else if (CLIENTES && oppPipelineId && oppPipelineId !== CLIENTES) notClient = 'opportunity_not_in_clientes_pipeline';
  else if (CLIENTES && !oppPipelineId && otherPipelineOpps > 0) notClient = 'contact_only_in_other_pipelines';
  if (notClient) {
    return res.status(200).json({ success: true, skipped: 'not_a_client', reason: notClient, contactId, opportunityId: opportunityId || null });
  }

  // 3. ¿Ya existe propuesta para este lead? (por ghl_contact_id o email)
  let proposalId = null, reused = false;
  try {
    const orParts = [`ghl_contact_id.eq.${contactId}`];
    if (clientEmail) orParts.push(`client_email.eq.${clientEmail}`);
    const q = await fetch(
      `${env.SUPABASE_URL}/rest/v1/proposals?or=(${orParts.join(',')})&select=id&order=created_at.desc&limit=1`,
      { headers: sbHdr }
    );
    if (q.ok) { const rows = await q.json(); if (rows[0]?.id) { proposalId = rows[0].id; reused = true; } }
  } catch (e) { /* sigue: crea una nueva */ }

  // 4. Crear shell si no existe
  if (!proposalId) {
    const row = {
      status: 'revision',
      client_name: clientName,
      client_email: clientEmail,
      client_company: clientCompany,
      event_name: `Propuesta — ${clientName}`,
      category: 'shows',
      shows: '[]',
      ghl_contact_id: contactId,
      ghl_opportunity_id: opportunityId || null
    };
    const ins = await fetch(`${env.SUPABASE_URL}/rest/v1/proposals`, {
      method: 'POST', headers: { ...sbHdr, Prefer: 'return=representation' }, body: JSON.stringify(row)
    });
    if (!ins.ok) return res.status(ins.status).json({ error: await ins.text() });
    proposalId = (await ins.json())[0]?.id;
  }

  const url = `${siteUrl(env)}/propuesta.html?id=${encodeURIComponent(proposalId)}&admin=1`;

  // 5. Escribir url_generador_propuesta en la opp (si hay opp)
  let oppSync = { skipped: 'no_opp', retryLater: true };
  if (opportunityId) {
    const g = await ghlFetch('PUT', `/opportunities/${encodeURIComponent(opportunityId)}`, env, {
      customFields: [{ id: OPP_URL_GENERADOR_PROPUESTA, field_value: url }]
    });
    oppSync = { ok: g.ok, status: g.status };
    if (!g.ok) oppSync.error = g.body.slice(0, 160);
    // Backfill: si la proposal se guardó con ghl_opportunity_id=null (creada
    // antes de que la opp existiera), completar ahora que la tenemos.
    if (g.ok && proposalId) {
      try {
        await fetch(`${env.SUPABASE_URL}/rest/v1/proposals?id=eq.${encodeURIComponent(proposalId)}&ghl_opportunity_id=is.null`, {
          method: 'PATCH', headers: sbHdr, body: JSON.stringify({ ghl_opportunity_id: opportunityId })
        });
      } catch (e) { /* best-effort */ }
    }
  }

  return res.status(200).json({ success: true, proposalId, url, reused, contactId, opportunityId: opportunityId || null, oppSync });
}

// Propuesta para las opps que Xavi crea a mano en GHL. Las llama el workflow
// GHL "Opportunity Created (Pipeline Clientes)" con un Webhook POST a
// /api/init-opp-proposal (rewrite a esta acción) y custom data
// { opportunityId: {{opportunity.id}} }.
// Era api/init-opp-proposal.js (45dcd86, may-2026). Se borró en d274aea al
// consolidar funciones por el límite Hobby de 12, porque nada del repo lo
// llamaba; lo llamaba GHL. Desde el 24-jun el webhook daba 404 y las opps
// manuales se quedaban sin propuesta (Xavi 16-oct: Noelia López, Alex Salloum).
// A diferencia de ensure-proposal-for-lead, va por opp y no por contacto: un
// cliente que repite con otro evento tiene opp nueva y necesita propuesta nueva.
// Idempotente por ghl_opportunity_id (GHL puede reenviar el webhook).
async function initOppProposal(req, res, env) {
  const body = req.body || {};
  const cd = body.customData || {};
  const td = body.triggerData || {};
  const q = req.query || {};
  // Primero las claves explícitas de opp; los `id` genéricos al final, porque
  // en el payload de GHL el `id` de primer nivel puede ser el del contacto.
  const opportunityId = String(
    body.opportunityId || body.opportunity_id || body.opportunityID || body.opportunity?.id ||
    cd.opportunityId || cd.opportunity_id || td.opportunityId || td.opportunity_id ||
    q.opportunityId || q.opportunity_id ||
    cd.id || td.id || body.id || q.id || ''
  ).trim();
  if (!opportunityId) {
    console.error('init-opp-proposal: sin opportunityId. Body keys:', Object.keys(body),
      'customData:', JSON.stringify(cd).slice(0, 300));
    return res.status(400).json({
      error: 'opportunityId required',
      hint: 'En el Webhook del workflow GHL, Custom Data: opportunityId = {{opportunity.id}}',
      receivedKeys: Object.keys(body),
      customDataKeys: Object.keys(cd)
    });
  }
  const parse = (g) => { try { return JSON.parse(g.body); } catch { return {}; } };

  // 1. Opp y contacto
  const go = await ghlFetch('GET', `/opportunities/${encodeURIComponent(opportunityId)}`, env);
  if (!go.ok) return res.status(go.status || 502).json({ error: 'No se pudo leer la opportunity', opportunityId, status: go.status });
  const opp = parse(go).opportunity;
  if (!opp) return res.status(404).json({ error: 'Opportunity not found', opportunityId });
  const contactId = opp.contactId || opp.contact?.id || '';
  if (!contactId) return res.status(400).json({ error: 'Opportunity has no contact', opportunityId });

  const oppCf = opp.customFields || [];
  const oppVal = (id) => { const f = oppCf.find(x => x.id === id); return f?.fieldValue ?? f?.field_value ?? ''; };
  // Los skips responden 200 para que el workflow de GHL no lo marque como error.
  const skip = (reason) => res.status(200).json({ success: true, skipped: reason, opportunityId, contactId });

  // 2. Solo opps de Clientes hechas a mano. Las de formulario y email entrante
  //    tienen su propio camino de propuesta: crear otra aquí dejaría una
  //    propuesta vacía duplicada en /admin. Y si la opp ya tiene URL, no se pisa.
  if (oppVal(OPP_URL_GENERADOR_PROPUESTA)) return skip('already_has_url');
  if (env.GHL_PIPELINE_CLIENTES && opp.pipelineId && opp.pipelineId !== env.GHL_PIPELINE_CLIENTES) {
    return skip('opportunity_not_in_clientes_pipeline');
  }
  if (AUTO_OPP_SOURCE_RE.test(opp.source || '')) return skip('auto_source');

  const cr = await ghlFetch('GET', `/contacts/${encodeURIComponent(contactId)}`, env);
  const contact = cr.ok ? (parse(cr).contact || {}) : {};
  const contactVal = (id) => {
    const f = (contact.customFields || []).find(x => x.id === id);
    return f ? (Array.isArray(f.value) ? f.value[0] : f.value) : '';
  };
  const contactType = contactVal(GHL_CONTACT_TYPE_FIELD);
  if (NON_CLIENT_CONTACT_TYPES.has(contactType)) return skip(`contact_type=${contactType}`);

  const sbHdr = {
    apikey: env.SUPABASE_KEY,
    Authorization: `Bearer ${env.SUPABASE_KEY}`,
    'Content-Type': 'application/json'
  };

  // 3. ¿Ya hay propuesta para esta opp?
  let proposalId = null;
  const fr = await fetch(
    `${env.SUPABASE_URL}/rest/v1/proposals?ghl_opportunity_id=eq.${encodeURIComponent(opportunityId)}&select=id&order=created_at.desc&limit=1`,
    { headers: sbHdr }
  );
  if (fr.ok) proposalId = (await fr.json())[0]?.id || null;

  // 4. Si no, crearla con lo que Xavi haya rellenado en la opp
  if (!proposalId) {
    const tipoRaw = oppVal(OPP_TIPO_EVENTO);
    const tipoEvento = String((Array.isArray(tipoRaw) ? tipoRaw[0] : tipoRaw) || '');
    // El form guarda la fecha como YYYY-MM-DD; el campo fecha de GHL puede
    // venir en milisegundos o ISO con hora.
    const fechaRaw = oppVal(OPP_FECHA_EVENTO);
    let fecha = String(fechaRaw || '');
    if (/^\d{10,}$/.test(fecha)) fecha = new Date(Number(fecha)).toISOString().slice(0, 10);
    else if (/^\d{4}-\d{2}-\d{2}T/.test(fecha)) fecha = fecha.slice(0, 10);
    const clientName = [contact.firstName, contact.lastName].filter(Boolean).join(' ').trim()
      || contact.contactName || opp.name || 'Cliente';
    const row = {
      status: 'revision',
      lang: contactVal(CONTACT_IDIOMA) === 'English' ? 'en' : 'es',
      client_name: clientName,
      client_company: contact.companyName || '',
      client_email: contact.email || '',
      client_phone: contact.phone || '',
      event_name: `${tipoEvento || 'Evento'} — ${contact.companyName || clientName}`,
      event_type: tipoEvento,
      event_date: fecha,
      event_guests: parseInt(oppVal(OPP_NUMERO_ASISTENTES), 10) || 0,
      event_location: String(oppVal(OPP_CIUDAD_EVENTO) || ''),
      category: 'shows',
      concept_title: '',
      concept_text: '',
      shows: '[]',
      ghl_contact_id: contactId,
      ghl_opportunity_id: opportunityId
    };
    const ins = await fetch(`${env.SUPABASE_URL}/rest/v1/proposals`, {
      method: 'POST', headers: { ...sbHdr, Prefer: 'return=representation' }, body: JSON.stringify(row)
    });
    if (!ins.ok) return res.status(502).json({ error: 'No se pudo crear la propuesta', detail: (await ins.text()).slice(0, 200) });
    proposalId = (await ins.json())[0]?.id || null;
    if (!proposalId) return res.status(502).json({ error: 'Propuesta creada sin id', opportunityId });
  }

  // 5. URL del generador en la opp
  const url = `${siteUrl(env)}/propuesta.html?id=${encodeURIComponent(proposalId)}&admin=1`;
  const put = await ghlFetch('PUT', `/opportunities/${encodeURIComponent(opportunityId)}`, env, {
    customFields: [{ id: OPP_URL_GENERADOR_PROPUESTA, field_value: url }]
  });
  const oppSync = { ok: put.ok, status: put.status };
  if (!put.ok) {
    oppSync.error = put.body.slice(0, 160);
    console.error('init-opp-proposal: PUT opp', put.status, oppSync.error);
  }

  return res.status(200).json({ success: true, proposalId, opportunityId, contactId, url, oppSync });
}

// Busca contactos en GHL por texto (para el picker de artistas). GHL es la
// fuente de la verdad: hay artistas que están en GHL pero no en Supabase (ej.
// creados directo en GHL, sin tag). El picker antes solo miraba Supabase y
// decía "no existe". Devuelve candidatos + flag inSupabase (por ghl_contact_id
// o email) para que el frontend ofrezca "importar" solo los que faltan.
async function searchGhlArtistas(req, res, env) {
  const q = (req.query.q || '').trim();
  if (q.length < 2) return res.status(200).json({ success: true, contacts: [] });
  if (!env.GHL_TOKEN || !env.GHL_LOC) return res.status(200).json({ success: true, contacts: [], skipped: 'no_ghl' });

  const r = await fetch(`${GHL_API}/contacts/?locationId=${env.GHL_LOC}&query=${encodeURIComponent(q)}&limit=20`, {
    headers: ghlHeaders(env)
  });
  if (!r.ok) return res.status(502).json({ error: 'GHL search failed', detail: (await r.text()).slice(0, 200) });
  const d = await r.json();
  const contacts = d.contacts || [];
  if (!contacts.length) return res.status(200).json({ success: true, contacts: [] });

  // Dedup contra Supabase por ghl_contact_id y por email
  const ghlIds = contacts.map(c => c.id).filter(Boolean);
  const emails = contacts.map(c => (c.email || '').toLowerCase().trim()).filter(Boolean);
  const existing = new Set(); const existingEmails = new Set();
  const sbAuth = { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` };
  try {
    if (ghlIds.length) {
      const q1 = await fetch(`${env.SUPABASE_URL}/rest/v1/artistas?ghl_contact_id=in.(${ghlIds.map(encodeURIComponent).join(',')})&select=ghl_contact_id`, { headers: sbAuth });
      if (q1.ok) (await q1.json()).forEach(a => existing.add(a.ghl_contact_id));
    }
    if (emails.length) {
      const q2 = await fetch(`${env.SUPABASE_URL}/rest/v1/artistas?email=in.(${emails.map(encodeURIComponent).join(',')})&select=email`, { headers: sbAuth });
      if (q2.ok) (await q2.json()).forEach(a => existingEmails.add((a.email || '').toLowerCase().trim()));
    }
  } catch (e) { /* si falla el dedup, devolvemos todo como importable */ }

  const out = contacts.map(c => {
    const name = [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || c.contactName || c.companyName || '';
    const email = (c.email || '').toLowerCase().trim();
    return {
      ghlContactId: c.id,
      name,
      email: c.email || '',
      phone: c.phone || '',
      company: c.companyName || '',
      inSupabase: existing.has(c.id) || (email && existingEmails.has(email))
    };
  });
  return res.status(200).json({ success: true, contacts: out });
}

// Importa un contacto GHL → crea/upsert la fila en Supabase artistas (con
// ghl_contact_id) para poder vincularlo a shows. Marca tag artista_ok en GHL.
async function importArtistaFromGhl(req, res, env) {
  const ghlContactId = (req.body && req.body.ghlContactId || '').trim();
  if (!ghlContactId) return res.status(400).json({ error: 'Missing ghlContactId' });
  if (!env.GHL_TOKEN || !env.GHL_LOC) return res.status(500).json({ error: 'Missing GHL config' });

  // 1. Leer contacto GHL
  const r = await fetch(`${GHL_API}/contacts/${encodeURIComponent(ghlContactId)}`, { headers: ghlHeaders(env) });
  if (!r.ok) return res.status(502).json({ error: 'GHL contact fetch failed', detail: (await r.text()).slice(0, 200) });
  const cd = await r.json();
  const c = cd.contact || cd;
  const nombre = [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || c.contactName || c.companyName || '';

  // 1b. Dedupe previo (por ghl_contact_id, email o teléfono). Evita duplicar
  //     cuando el mismo contacto GHL ya fue importado, o cuando un artista
  //     "manual" tiene el mismo email/teléfono que el que se está importando.
  const existing = await findExistingArtista(env, {
    ghl_contact_id: ghlContactId, email: c.email, telefono: c.phone
  });
  if (existing) {
    try { await ghlAddTag(env, ghlContactId, 'artista_ok'); } catch (e) { /* no bloquea */ }
    return res.status(200).json({
      success: true, artista: existing, existed: true,
      message: `Artista ya existía (id ${existing.id}). No se creó duplicado.`
    });
  }

  // 2. Insertar / upsert en Supabase (dedup por ghl_contact_id)
  const row = {
    nombre,
    nombre_artistico: nombre,
    compania: c.companyName || '',
    email: c.email || `no-email-${ghlContactId}@placeholder.eventosbarcelona.local`,
    telefono: c.phone || '',
    ciudad: c.city || '',
    disciplinas: [],
    tipo: 'artista',
    ghl_contact_id: ghlContactId,
    origen: 'import-ghl'
  };
  const ins = await fetch(`${env.SUPABASE_URL}/rest/v1/artistas?on_conflict=ghl_contact_id`, {
    method: 'POST',
    headers: {
      apikey: env.SUPABASE_KEY,
      Authorization: `Bearer ${env.SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=representation'
    },
    body: JSON.stringify(row)
  });
  if (!ins.ok) return res.status(ins.status).json({ error: await ins.text() });
  const created = await ins.json();
  const artista = Array.isArray(created) ? created[0] : created;

  // 3. Tag artista_ok en GHL (best-effort)
  try { await ghlAddTag(env, ghlContactId, 'artista_ok'); } catch (e) { /* no bloquea */ }

  return res.status(200).json({ success: true, artista });
}

async function getArtistaDetail(req, res, env) {
  const id = (req.query.id || '').trim();
  if (!id) return res.status(400).json({ error: 'Missing id' });
  if (!UUID_RE.test(id)) return res.status(400).json({ error: 'id must be a UUID' });

  const sbHeaders = { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` };

  // Shows legacy (FK shows.artista_id) + shows N:M (show_artistas), unidos sin duplicar.
  // El legacy queda como fallback hasta que se migren todos los shows a join table.
  const [artistaRes, joinRes] = await Promise.all([
    fetch(`${env.SUPABASE_URL}/rest/v1/artistas?id=eq.${encodeURIComponent(id)}&select=*,shows(*)`, { headers: sbHeaders }),
    fetch(`${env.SUPABASE_URL}/rest/v1/show_artistas?artista_id=eq.${encodeURIComponent(id)}&select=posicion,show:show_id(*)`, { headers: sbHeaders })
  ]);
  if (!artistaRes.ok) return res.status(artistaRes.status).json({ error: await artistaRes.text() });
  const rows = await artistaRes.json();
  if (!rows.length) return res.status(404).json({ error: 'Artista not found' });

  const artista = rows[0];
  const legacyShows = Array.isArray(artista.shows) ? artista.shows : [];
  let joinShows = [];
  if (joinRes.ok) {
    const joinRows = await joinRes.json();
    joinShows = joinRows.map(x => x.show).filter(Boolean);
  }
  const byId = new Map();
  for (const s of [...legacyShows, ...joinShows]) {
    if (s && s.id && !byId.has(s.id)) byId.set(s.id, s);
  }
  artista.shows = [...byId.values()];

  return res.status(200).json({ success: true, artista });
}

// Legacy: vincula 1:1. Delega en setShowArtistas pasando 0 o 1 artista.
async function linkShowToArtista(req, res, env) {
  const { showId, artistaId } = req.body || {};
  if (!showId) return res.status(400).json({ error: 'Missing showId' });
  if (artistaId && !UUID_RE.test(artistaId)) {
    return res.status(400).json({ error: 'artistaId must be a UUID' });
  }
  req.body = {
    showId,
    artistas: artistaId ? [{ artistaId, posicion: 1 }] : []
  };
  return setShowArtistas(req, res, env);
}

// Setea el array completo de artistas de un show (N:M):
//   body: { showId, artistas: [{ artistaId, posicion? }, ...] }  // máx 3
// Idempotente. Sincroniza:
//   - show_artistas: borra todo y reinserta en el orden dado (posicion = 1..N)
//   - shows.artista_id: cache de artistas[0].artistaId (compat con el resto)
//   - GHL: crea associations contact↔show para los nuevos, borra las que ya no estén.
//     GHL es best-effort: si falta config o ids, devuelve `ghl_sync.skipped`.
async function setShowArtistas(req, res, env) {
  const { showId } = req.body || {};
  let { artistas } = req.body || {};
  if (!showId) return res.status(400).json({ error: 'Missing showId' });
  if (!Array.isArray(artistas)) return res.status(400).json({ error: 'artistas debe ser array' });
  if (artistas.length > 3) return res.status(400).json({ error: 'Máximo 3 artistas por show' });

  // Normalizar + dedupe + validar UUIDs
  const seen = new Set();
  const clean = [];
  for (const a of artistas) {
    const id = a && a.artistaId;
    if (!id) continue;
    if (!UUID_RE.test(id)) return res.status(400).json({ error: `artistaId inválido: ${id}` });
    if (seen.has(id)) continue;
    seen.add(id);
    clean.push({ artistaId: id, posicion: clean.length + 1 });
  }
  artistas = clean;

  const headers = {
    apikey: env.SUPABASE_KEY,
    Authorization: `Bearer ${env.SUPABASE_KEY}`,
    'Content-Type': 'application/json'
  };

  // 1) Validar que todos los artistas existen y traer sus ghl_contact_id
  let artistasFull = [];
  if (artistas.length) {
    const ids = artistas.map(a => a.artistaId).map(encodeURIComponent).join(',');
    const ar = await fetch(
      `${env.SUPABASE_URL}/rest/v1/artistas?id=in.(${ids})&select=id,nombre,ghl_contact_id`,
      { headers }
    );
    if (!ar.ok) return res.status(ar.status).json({ error: await ar.text() });
    artistasFull = await ar.json();
    if (artistasFull.length !== artistas.length) {
      const missing = artistas.map(a => a.artistaId).filter(id => !artistasFull.find(x => x.id === id));
      return res.status(400).json({ error: 'Artistas no encontrados', hint: missing });
    }
  }

  // 2) Estado actual: traer show + show_artistas para diffear contra GHL
  const cur = await fetch(
    `${env.SUPABASE_URL}/rest/v1/shows?id=eq.${encodeURIComponent(showId)}`
    + `&select=id,name,ghl_show_id,show_artistas(artista_id,posicion,artista:artista_id(id,ghl_contact_id))`,
    { headers }
  );
  if (!cur.ok) return res.status(cur.status).json({ error: await cur.text() });
  const curRows = await cur.json();
  if (!curRows.length) return res.status(404).json({ error: 'Show not found', hint: showId });
  const show = curRows[0];
  const prevArtistaIds = new Set((show.show_artistas || []).map(sa => sa.artista_id));
  const prevByArtId = new Map((show.show_artistas || []).map(sa => [sa.artista_id, sa]));
  const nextArtistaIds = new Set(artistas.map(a => a.artistaId));

  // 3) Wipe + reinsert show_artistas. PostgREST no tiene tx multi-statement,
  //    así que dos requests concurrentes (doble click, dos pestañas) pueden
  //    chocar en las constraints UNIQUE (show_id, artista_id) y (show_id, posicion).
  //    Estrategia: retry hasta 3 veces con backoff. Cada retry vuelve a hacer
  //    DELETE + INSERT desde cero, así si la primera concurrente ya completó,
  //    la segunda termina con el mismo resultado idempotente.
  const insertRows = artistas.map(a => ({
    show_id: showId, artista_id: a.artistaId, posicion: a.posicion, source: 'admin-ui'
  }));
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const delRes = await fetch(
      `${env.SUPABASE_URL}/rest/v1/show_artistas?show_id=eq.${encodeURIComponent(showId)}`,
      { method: 'DELETE', headers }
    );
    if (!delRes.ok) {
      const txt = await delRes.text();
      if (/show_artistas/i.test(txt) && /relation|not exist|could not find/i.test(txt)) {
        return res.status(409).json({
          error: 'Tabla show_artistas no existe',
          hint: 'Aplicar migración supabase/migrations/20260513_show_artistas_join.sql'
        });
      }
      return res.status(delRes.status).json({ error: txt });
    }
    if (!insertRows.length) { lastErr = null; break; }
    const insRes = await fetch(`${env.SUPABASE_URL}/rest/v1/show_artistas`, {
      method: 'POST',
      headers: { ...headers, Prefer: 'return=minimal' },
      body: JSON.stringify(insertRows)
    });
    if (insRes.ok) { lastErr = null; break; }
    const errTxt = await insRes.text();
    lastErr = { status: insRes.status, body: errTxt };
    // Solo retry en duplicate-key (23505) — race condition real.
    if (insRes.status !== 409 || !/23505/.test(errTxt)) break;
    await new Promise(r => setTimeout(r, 100 * attempt));
  }
  if (lastErr) return res.status(lastErr.status).json({ error: lastErr.body });

  // 4) shows.artista_id = primer artista (cache para queries 1:1)
  const primaryId = artistas[0]?.artistaId || null;
  const showSelect = '*'
    + ',artista:artista_id(id,nombre,nombre_artistico,compania,email,telefono,fotos_urls,ghl_contact_id)'
    + ',show_artistas(posicion,artista:artista_id(id,nombre,nombre_artistico,compania,email,telefono,fotos_urls,ghl_contact_id))';
  const patch = await fetch(
    `${env.SUPABASE_URL}/rest/v1/shows?id=eq.${encodeURIComponent(showId)}&select=${showSelect}`,
    {
      method: 'PATCH',
      headers: { ...headers, Prefer: 'return=representation' },
      body: JSON.stringify({ artista_id: primaryId })
    }
  );
  if (!patch.ok) return res.status(patch.status).json({ error: await patch.text() });
  const updatedRows = await patch.json();
  const updated = updatedRows[0];
  if (updated.show_artistas) {
    updated.show_artistas.sort((a, b) => (a.posicion || 99) - (b.posicion || 99));
  }

  // 5) Sync a GHL: añadir associations nuevas, borrar las que ya no existen.
  const ghlByArt = new Map(artistasFull.map(a => [a.id, a]));
  const toAdd = artistas
    .map(a => ghlByArt.get(a.artistaId))
    .filter(a => a && a.ghl_contact_id && !prevArtistaIds.has(a.id));
  const toRemove = (show.show_artistas || [])
    .filter(sa => !nextArtistaIds.has(sa.artista_id) && sa.artista?.ghl_contact_id);

  const ghlSync = await syncShowAssociationsToGhl(env, show, toAdd, toRemove);

  // Re-sync custom field shows_vinculados de TODOS los artistas afectados
  // (prev ∪ next). Sin esto, el contacto GHL del artista quedaría con un
  // shows_vinculados desactualizado tras cambiar su asignación a un show.
  const affectedIds = uniq([
    ...Array.from(prevArtistaIds),
    ...artistas.map(a => a.artistaId)
  ]);
  const ghlContactSync = await syncArtistasToGhlBulk(env, affectedIds);

  return res.status(200).json({ success: true, show: updated, ghl_sync: ghlSync, ghl_contact_sync: ghlContactSync });
}

// Crea / borra associations GHL contact ↔ custom_objects.shows.
// Best-effort: si falta ghl_show_id o ghl_contact_id, se loguea y skipea.
async function syncShowAssociationsToGhl(env, show, toAdd, toRemove) {
  const result = { added: 0, removed: 0, skipped_no_show_id: 0, skipped_no_contact_id: 0, errors: [] };
  if (!env.GHL_TOKEN || !env.GHL_LOC) {
    result.skipped_reason = 'missing_ghl_config';
    return result;
  }
  if (!show.ghl_show_id) {
    result.skipped_no_show_id = (toAdd?.length || 0) + (toRemove?.length || 0);
    result.skipped_reason = 'show_has_no_ghl_show_id';
    return result;
  }

  // Add
  for (const a of toAdd) {
    if (!a.ghl_contact_id) { result.skipped_no_contact_id++; continue; }
    const r = await ghlFetch('POST', '/associations/relations', env, {
      locationId: env.GHL_LOC,
      associationId: GHL_SHOW_CONTACT_ASSOCIATION_ID,
      firstRecordId: a.ghl_contact_id,
      secondRecordId: show.ghl_show_id
    });
    if (r.ok) {
      result.added++;
    } else if (r.status === 400 && /duplicate relation/i.test(r.body)) {
      result.added++; // ya existía → tratamos como ok
    } else {
      result.errors.push({ op: 'add', artista: a.nombre, status: r.status, body: r.body.slice(0, 160) });
    }
  }

  // Remove: GHL no expone "delete by pair" directo. Listamos relations del
  // record show y borramos las que matcheen contactIds a remover.
  if (toRemove.length) {
    const list = await ghlFetch('GET',
      `/associations/relations/${encodeURIComponent(show.ghl_show_id)}?locationId=${encodeURIComponent(env.GHL_LOC)}`,
      env);
    if (!list.ok) {
      result.errors.push({ op: 'list', status: list.status, body: list.body.slice(0, 160) });
    } else {
      let relations = [];
      try { relations = JSON.parse(list.body).relations || []; } catch {}
      // Filtrar solo associations contact↔show de nuestro associationId
      // (el record puede tener otros tipos de relations).
      relations = relations.filter(r => r.associationId === GHL_SHOW_CONTACT_ASSOCIATION_ID);
      const contactsToRemove = new Set(toRemove.map(sa => sa.artista.ghl_contact_id));
      for (const rel of relations) {
        const cid = rel.firstRecordId === show.ghl_show_id ? rel.secondRecordId : rel.firstRecordId;
        if (!contactsToRemove.has(cid)) continue;
        const del = await ghlFetch('DELETE',
          `/associations/relations/${encodeURIComponent(rel.id)}?locationId=${encodeURIComponent(env.GHL_LOC)}`,
          env);
        if (del.ok) result.removed++;
        else result.errors.push({ op: 'remove', relationId: rel.id, status: del.status, body: del.body.slice(0, 160) });
      }
    }
  }

  return result;
}

// ---- artistas ADD/EDIT ----
// GHL_API ya está declarado arriba.
function ghlHeaders(env) {
  return {
    Authorization: `Bearer ${env.GHL_TOKEN}`,
    Version: '2021-07-28',
    'Content-Type': 'application/json'
  };
}

async function ghlUpsertContact(env, body) {
  const r = await fetch(`${GHL_API}/contacts/upsert`, {
    method: 'POST',
    headers: ghlHeaders(env),
    body: JSON.stringify({ locationId: env.GHL_LOC, ...body })
  });
  if (!r.ok) {
    const txt = await r.text();
    throw new Error(`GHL upsert ${r.status}: ${txt.slice(0, 160)}`);
  }
  const d = await r.json();
  return d.contact?.id || null;
}

async function ghlPutContact(env, id, body) {
  const r = await fetch(`${GHL_API}/contacts/${id}`, {
    method: 'PUT',
    headers: ghlHeaders(env),
    body: JSON.stringify(body)
  });
  if (!r.ok) {
    const txt = await r.text();
    throw new Error(`GHL put ${r.status}: ${txt.slice(0, 160)}`);
  }
}

async function ghlAddTag(env, id, tag) {
  await fetch(`${GHL_API}/contacts/${id}/tags`, {
    method: 'POST', headers: ghlHeaders(env),
    body: JSON.stringify({ tags: [tag] })
  }).catch(() => {});
}
async function ghlDelTag(env, id, tag) {
  await fetch(`${GHL_API}/contacts/${id}/tags`, {
    method: 'DELETE', headers: ghlHeaders(env),
    body: JSON.stringify({ tags: [tag] })
  }).catch(() => {});
}

async function addArtista(req, res, env) {
  const { nombre, nombre_artistico, compania, email, telefono, ciudad, tipo, disciplinas, bio_show } = req.body || {};
  if (!nombre && !compania && !nombre_artistico) {
    return res.status(400).json({ error: 'Debe haber al menos nombre, nombre_artistico o compania' });
  }
  const tipoSafe = ['artista', 'proveedor', 'venue'].includes(tipo) ? tipo : 'artista';

  // 0. Dedupe previo: si ya existe artista con este email o teléfono, no crear
  //    otro contacto en GHL (que generaría ghl_contact_id nuevo y fila duplicada
  //    en Supabase). Reusar el existente y devolverlo con existed:true.
  const existing = await findExistingArtista(env, { email, telefono });
  if (existing) {
    // Best-effort re-sync a GHL por si cambió algún dato del artista existente
    try { await syncArtistaToGhlFull(env, existing); } catch (e) { /* no bloquea */ }
    return res.status(200).json({
      success: true, artista: existing, existed: true,
      message: `Artista ya existía (id ${existing.id}). No se creó duplicado.`
    });
  }

  // 1. Create GHL contact (upsert: dedupe by email if provided)
  let ghlContactId = null;
  try {
    const ghlBody = {
      firstName: nombre || nombre_artistico || compania || '',
      lastName: '',
      companyName: compania || '',
      email: email || '',
      phone: telefono || '',
      city: ciudad || '',
      tags: [],
      customFields: [
        { key: 'tipo', field_value: tipoSafe.charAt(0).toUpperCase() + tipoSafe.slice(1) },
        { key: 'origen', field_value: 'Admin' }
      ]
    };
    if (!email) delete ghlBody.email;
    ghlContactId = await ghlUpsertContact(env, ghlBody);
  } catch (e) {
    return res.status(500).json({ error: 'GHL contact failed: ' + e.message });
  }

  // 2. Insert in Supabase
  const row = {
    nombre: nombre || '',
    nombre_artistico: nombre_artistico || '',
    compania: compania || '',
    email: email || `no-email-${ghlContactId}@placeholder.eventosbarcelona.local`,
    telefono: telefono || '',
    ciudad: ciudad || '',
    disciplinas: Array.isArray(disciplinas) ? disciplinas : [],
    bio_show: bio_show || '',
    tipo: tipoSafe,
    ghl_contact_id: ghlContactId,
    origen: 'admin-create'
  };
  const sbRes = await fetch(`${env.SUPABASE_URL}/rest/v1/artistas?on_conflict=ghl_contact_id`, {
    method: 'POST',
    headers: {
      apikey: env.SUPABASE_KEY,
      Authorization: `Bearer ${env.SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=representation'
    },
    body: JSON.stringify(row)
  });
  if (!sbRes.ok) return res.status(sbRes.status).json({ error: await sbRes.text() });
  const created = await sbRes.json();
  const artista = Array.isArray(created) ? created[0] : created;

  // Sync completo a GHL: custom fields + url_supabase + tag artista_ok/proveedor_ok.
  // Best-effort: no bloquea la respuesta si falla.
  const ghlSync = await syncArtistaToGhlFull(env, artista);

  // Sin show automático (Xavi 2026-09-21): el artista va solo a Artistas y el
  // show se crea a mano con "+ Crear show con datos del artista".
  return res.status(200).json({ success: true, artista, ghl_sync: ghlSync });
}

// Crea un NUEVO show pre-llenado con todos los datos del artista (bio, video,
// fotos, disciplinas → category). Se llama desde el modal artista con el botón
// "+ Crear show con datos del artista" y permite múltiples shows por artista.
// NO dedupea — siempre crea uno nuevo con sufijo -2/-3 si hace falta.
async function createShowFromArtista(req, res, env) {
  const { artistaId } = req.body || {};
  if (!artistaId) return res.status(400).json({ error: 'Missing artistaId' });
  if (!UUID_RE.test(artistaId)) return res.status(400).json({ error: 'artistaId must be a UUID' });

  const sbHdr = {
    apikey: env.SUPABASE_KEY,
    Authorization: `Bearer ${env.SUPABASE_KEY}`,
    'Content-Type': 'application/json'
  };

  // 1. Leer artista completo
  const ar = await fetch(
    `${env.SUPABASE_URL}/rest/v1/artistas?id=eq.${encodeURIComponent(artistaId)}&select=*`,
    { headers: sbHdr }
  );
  if (!ar.ok) return res.status(ar.status).json({ error: await ar.text() });
  const arRows = await ar.json();
  if (!arRows.length) return res.status(404).json({ error: 'Artista no encontrado' });
  const artista = arRows[0];

  const displayName = artista.nombre_artistico || artista.compania || artista.nombre || 'Show sin nombre';

  // 2. Categoría desde disciplinas[0]
  const DISC_MAP = {
    danza: 'danza', musica: 'musica', 'música': 'musica',
    circo: 'circo', wow: 'wow', 'wow effect': 'wow',
    proveedores: null
  };
  let category = null;
  let subcategory = null;
  const discs = Array.isArray(artista.disciplinas) ? artista.disciplinas.filter(Boolean) : [];
  if (discs.length) {
    const first = String(discs[0]).toLowerCase().trim();
    if (first in DISC_MAP) category = DISC_MAP[first];
    if (discs.length > 1) subcategory = String(discs[1]).trim();
  }

  // 3. Slug único — siempre permitimos N shows por artista
  const baseSlug = slugifyShowName(displayName);
  let showId = baseSlug;
  try {
    const ex = await fetch(
      `${env.SUPABASE_URL}/rest/v1/shows?id=like.${encodeURIComponent(baseSlug + '*')}&select=id`,
      { headers: sbHdr }
    );
    if (ex.ok) {
      const taken = new Set((await ex.json()).map(r => r.id));
      if (taken.has(showId)) {
        let n = 2;
        while (taken.has(`${baseSlug}-${n}`)) n++;
        showId = `${baseSlug}-${n}`;
      }
    }
  } catch (e) { /* seguimos con baseSlug */ }

  // 4. Fotos: copiamos todas las del artista
  const fotos = Array.isArray(artista.fotos_urls) ? artista.fotos_urls.filter(Boolean) : [];

  // 5. Insert row
  const row = {
    id: showId,
    name: displayName,
    category,
    subcategory,
    description: artista.bio_show || null,
    base_price: 0,
    price_note: null,
    video_url: artista.video1 || null,
    image_url: fotos[0] || null,
    image_urls: fotos.length ? fotos : null,
    status: 'pending_review',
    artista_id: artista.id,
    submitted_at: new Date().toISOString()
  };

  let r = await fetch(`${env.SUPABASE_URL}/rest/v1/shows`, {
    method: 'POST',
    headers: { ...sbHdr, Prefer: 'return=representation' },
    body: JSON.stringify(row)
  });
  // Fallback si la migración category-nullable no se aplicó
  if (!r.ok && row.category == null) {
    const txt = await r.clone().text();
    if (/category.*not.*null|23502/i.test(txt)) {
      row.category = 'shows';
      r = await fetch(`${env.SUPABASE_URL}/rest/v1/shows`, {
        method: 'POST',
        headers: { ...sbHdr, Prefer: 'return=representation' },
        body: JSON.stringify(row)
      });
    }
  }
  if (!r.ok) return res.status(r.status).json({ error: await r.text() });
  const created = await r.json();
  const show = Array.isArray(created) ? created[0] : created;

  // 6. Vincular en show_artistas (N:M, posición 1)
  try {
    await fetch(`${env.SUPABASE_URL}/rest/v1/show_artistas`, {
      method: 'POST',
      headers: { ...sbHdr, Prefer: 'resolution=merge-duplicates' },
      body: JSON.stringify({
        show_id: show.id, artista_id: artista.id, posicion: 1,
        source: 'admin-create-from-artista'
      })
    });
  } catch (e) { /* legacy artista_id ya garantiza el vínculo */ }

  return res.status(200).json({
    success: true,
    show,
    artista_id: artista.id,
    copied_fields: {
      name: !!row.name,
      category: !!row.category,
      subcategory: !!row.subcategory,
      description: !!row.description,
      video_url: !!row.video_url,
      image_urls_count: fotos.length
    }
  });
}

async function editArtista(req, res, env) {
  const { id, patch } = req.body || {};
  if (!id) return res.status(400).json({ error: 'Missing id' });
  if (!patch || typeof patch !== 'object') return res.status(400).json({ error: 'Missing patch' });

  // 1. Fetch current row to detect tipo change
  const curR = await fetch(
    `${env.SUPABASE_URL}/rest/v1/artistas?id=eq.${encodeURIComponent(id)}&select=*`,
    { headers: { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` } }
  );
  if (!curR.ok) return res.status(curR.status).json({ error: await curR.text() });
  const curRows = await curR.json();
  if (!curRows.length) return res.status(404).json({ error: 'Artista not found' });
  const cur = curRows[0];

  const allowed = ['nombre', 'nombre_artistico', 'compania', 'email', 'telefono', 'ciudad', 'tipo', 'disciplinas', 'bio_show', 'rango_cache', 'video1', 'video2', 'web_rrss', 'fotos_urls'];
  const update = {};
  for (const k of allowed) if (k in patch) update[k] = patch[k];
  if (Object.keys(update).length === 0) return res.status(400).json({ error: 'patch is empty' });

  if ('tipo' in update && !['artista', 'proveedor', 'venue'].includes(update.tipo)) {
    return res.status(400).json({ error: 'tipo invalid' });
  }
  // Don't downgrade real email back to placeholder
  if (update.email === '') update.email = cur.email;

  // 2. Patch Supabase
  const r = await fetch(
    `${env.SUPABASE_URL}/rest/v1/artistas?id=eq.${encodeURIComponent(id)}&select=*`,
    {
      method: 'PATCH',
      headers: {
        apikey: env.SUPABASE_KEY,
        Authorization: `Bearer ${env.SUPABASE_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation'
      },
      body: JSON.stringify(update)
    }
  );
  if (!r.ok) return res.status(r.status).json({ error: await r.text() });
  const rows = await r.json();
  const artista = rows[0];

  // 3. Sync to GHL (best-effort)
  const ghlErrors = [];
  if (cur.ghl_contact_id) {
    try {
      const ghlBody = {};
      if ('nombre' in update) ghlBody.firstName = update.nombre || '';
      if ('compania' in update) ghlBody.companyName = update.compania || '';
      if ('email' in update && update.email && !/@placeholder\.eventosbarcelona\.(local|com)\b/i.test(update.email)) ghlBody.email = update.email;
      if ('telefono' in update) ghlBody.phone = update.telefono || '';
      if ('ciudad' in update) ghlBody.city = update.ciudad || '';
      if (Object.keys(ghlBody).length) await ghlPutContact(env, cur.ghl_contact_id, ghlBody);
    } catch (e) { ghlErrors.push('contact: ' + e.message); }

    if ('tipo' in update && update.tipo !== cur.tipo) {
      try {
        await ghlPutContact(env, cur.ghl_contact_id, {
          customFields: [{ key: 'tipo', field_value: update.tipo.charAt(0).toUpperCase() + update.tipo.slice(1) }]
        });
        // Limpieza pasiva: borrar tag legacy tipo:* si existe en el contacto
        await ghlDelTag(env, cur.ghl_contact_id, `tipo:${cur.tipo}`);
      } catch (e) { ghlErrors.push('tipo-field: ' + e.message); }
    }
  }

  // Sync completo: re-popula custom fields (categoria_artista, shows_vinculados,
  // url_supabase, tipo, nombre) desde estado Supabase actual. Idempotente.
  const ghlSync = await syncArtistaToGhlFull(env, artista);

  // Propagar a shows vinculados los campos del artista que se acabaron de
  // actualizar (foto, bio, video, subcategoría). NO pisa shows con campo
  // propio ya cargado. Solo corremos si el patch tocó algún campo relevante.
  let showsSync = { updated: 0 };
  const PROPAGATABLE = ['fotos_urls', 'bio_show', 'video1', 'disciplinas'];
  if (PROPAGATABLE.some(f => f in update)) {
    try { showsSync = await propagateArtistaDataToEmptyShows(env, id, artista); }
    catch (e) { showsSync = { updated: 0, error: e.message }; }
  }

  return res.status(200).json({ success: true, artista, ghl_sync: ghlSync, shows_sync: showsSync, ghlErrors: ghlErrors.length ? ghlErrors : undefined });
}

// Aprobar un artista nuevo (o devolverlo a revisión). Solo toca Supabase:
// review_status es un estado interno del panel, no viaja a GHL.
async function reviewArtista(req, res, env) {
  const { id, action } = req.body || {};
  if (!id) return res.status(400).json({ error: 'Missing id' });
  if (!UUID_RE.test(id)) return res.status(400).json({ error: 'id must be a UUID' });
  if (!['approve', 'to-pending'].includes(action)) {
    return res.status(400).json({ error: 'action must be approve|to-pending' });
  }
  const update = action === 'approve'
    ? { review_status: 'approved', reviewed_at: new Date().toISOString() }
    : { review_status: 'pending_review', reviewed_at: null };
  const r = await fetch(
    `${env.SUPABASE_URL}/rest/v1/artistas?id=eq.${encodeURIComponent(id)}&select=id,review_status,reviewed_at`,
    {
      method: 'PATCH',
      headers: {
        apikey: env.SUPABASE_KEY,
        Authorization: `Bearer ${env.SUPABASE_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation'
      },
      body: JSON.stringify(update)
    }
  );
  if (!r.ok) return res.status(r.status).json({ error: await r.text() });
  const rows = await r.json();
  if (!rows.length) return res.status(404).json({ error: 'Artista not found' });
  return res.status(200).json({ success: true, artista: rows[0] });
}

async function showsPending(req, res, env) {
  const status = req.query.status || 'pending_review';
  // show_artistas (N:M) viene como array embebido y ordenado por posicion.
  // Legacy artista_id se mantiene como cache de posicion=1 para compat con
  // queries antiguas que aún hacen JOIN directo.
  const select = '*'
    + ',artista:artista_id(id,nombre,nombre_artistico,compania,email,telefono,fotos_urls,ghl_contact_id)'
    + ',show_artistas(posicion,artista:artista_id(id,nombre,nombre_artistico,compania,email,telefono,fotos_urls,ghl_contact_id))';
  const url = `${env.SUPABASE_URL}/rest/v1/shows?status=eq.${encodeURIComponent(status)}`
    + `&select=${select}`
    + `&order=submitted_at.desc.nullslast`;

  let r = await fetch(url, {
    headers: { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` }
  });
  // Fallback si el join show_artistas falla (tabla no creada en este entorno)
  if (!r.ok) {
    const txt = await r.clone().text();
    if (/show_artistas/i.test(txt) && /relation|not exist|could not find/i.test(txt)) {
      const fallbackSel = select.replace(/,show_artistas\([^)]+\)/, '');
      r = await fetch(`${env.SUPABASE_URL}/rest/v1/shows?status=eq.${encodeURIComponent(status)}&select=${fallbackSel}&order=submitted_at.desc.nullslast`, {
        headers: { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` }
      });
    }
  }
  if (!r.ok) {
    const txt = await r.text();
    if (/column.*does not exist/i.test(txt)) {
      return res.status(409).json({
        error: 'Migración shows↔artista no aplicada',
        hint: 'Correr scripts/apply-shows-artista-migration.js y pegar el SQL en Supabase'
      });
    }
    return res.status(r.status).json({ error: txt });
  }
  const rows = await r.json();
  // Normaliza: ordena show_artistas por posicion para que el front no se preocupe
  for (const row of rows) {
    if (Array.isArray(row.show_artistas)) {
      row.show_artistas.sort((a, b) => (a.posicion || 99) - (b.posicion || 99));
    }
  }
  return res.status(200).json({ success: true, count: rows.length, shows: rows });
}

async function editShow(req, res, env) {
  const { id, patch } = req.body || {};
  if (!id) return res.status(400).json({ error: 'Missing id' });
  if (!patch || typeof patch !== 'object') return res.status(400).json({ error: 'Missing patch' });

  const allowed = [
    'name', 'category', 'subcategory', 'description', 'base_price', 'price_note', 'video_url', 'image_url', 'image_urls',
    'name_en', 'description_en', 'subcategory_en', 'price_note_en'
  ];
  const update = {};
  for (const k of allowed) if (k in patch) update[k] = patch[k];
  if (Object.keys(update).length === 0) return res.status(400).json({ error: 'patch is empty' });
  if ('video_url' in update) update.video_url = normalizeVideoUrl(update.video_url);

  const r = await fetch(
    `${env.SUPABASE_URL}/rest/v1/shows?id=eq.${encodeURIComponent(id)}&select=*,artista:artista_id(id,nombre,nombre_artistico,compania,email,telefono,fotos_urls)`,
    {
      method: 'PATCH',
      headers: {
        apikey: env.SUPABASE_KEY,
        Authorization: `Bearer ${env.SUPABASE_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation'
      },
      body: JSON.stringify(update)
    }
  );
  if (!r.ok) return res.status(r.status).json({ error: await r.text() });
  const rows = await r.json();
  if (!rows.length) return res.status(404).json({ error: 'Show not found' });
  const show = rows[0];

  // GHL sync: si el show tiene ghl_show_id y se tocó algún campo que viaja a
  // GHL (name → nombre_show, description → descripcion_show, video_url →
  // url_video), actualizamos el record. Best-effort.
  const ghlResult = { updated: false };
  const touchesGhl = ('name' in update) || ('description' in update) || ('video_url' in update) || ('image_url' in update);
  if (touchesGhl && show.ghl_show_id) {
    if (!env.GHL_TOKEN || !env.GHL_LOC) {
      ghlResult.skipped = 'missing_ghl_config';
    } else {
      // Siempre incluir url_admin (idempotente, garantiza que el link al panel
      // nunca quede vacío incluso si alguien lo limpió en GHL).
      const props = { url_admin: adminUrlShow(env, show.id) };
      if ('name' in update) props.nombre_show = show.name || '';
      if ('description' in update) props.descripcion_show = show.description || '';
      if ('video_url' in update) props.url_video = show.video_url || '';
      if ('image_url' in update) props[GHL_SHOW_CF_KEYS.foto_show_url] = show.image_url || '';
      const g = await ghlFetch('PUT', `/objects/${GHL_SHOWS_OBJECT_KEY}/records/${encodeURIComponent(show.ghl_show_id)}?locationId=${encodeURIComponent(env.GHL_LOC)}`, env, {
        properties: props
      });
      if (g.ok) {
        ghlResult.updated = true;
        ghlResult.fields = Object.keys(props);
      } else {
        ghlResult.error = `GHL ${g.status}: ${g.body.slice(0, 200)}`;
      }
    }
  } else if (touchesGhl && !show.ghl_show_id) {
    ghlResult.skipped = 'no_ghl_show_id';
  }

  // Si se cambió category o subcategory del show, re-sync los artistas
  // vinculados a GHL (sus campos categoria_artista / subcategoria_artista se
  // agregan desde los shows). Best-effort.
  let artistasSync = { synced: 0 };
  if ('category' in update || 'subcategory' in update) {
    try {
      const ids = new Set();
      const sa = await fetch(
        `${env.SUPABASE_URL}/rest/v1/show_artistas?show_id=eq.${encodeURIComponent(id)}&select=artista_id`,
        { headers: { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` } }
      );
      if (sa.ok) (await sa.json()).forEach(x => ids.add(x.artista_id));
      if (show.artista_id) ids.add(show.artista_id);
      if (ids.size) {
        const r2 = await syncArtistasToGhlBulk(env, [...ids]);
        artistasSync = { synced: ids.size, results: r2 };
      }
    } catch (e) { artistasSync = { synced: 0, error: e.message }; }
  }

  return res.status(200).json({ success: true, show, ghl: ghlResult, artistas_sync: artistasSync });
}

// Crea un nuevo show: 1) inserta en Supabase, 2) crea record en GHL
// custom_objects.shows, 3) persiste ghl_show_id en la fila SB. GHL es
// best-effort: si falla, el show queda creado en SB y se reporta el error.
// shows.id es un slug TEXT (no UUID auto-generado): "Banda de Jazz" → "banda-de-jazz".
// El insert tiene que traerlo explícito o Postgres falla por NOT NULL.
function slugifyShowName(name) {
  return String(name || '')
    .toLowerCase()
    .normalize('NFD').replace(new RegExp('[\\u0300-\\u036f]', 'g'), '') // quita acentos
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'show';
}

async function addShow(req, res, env) {
  const body = req.body || {};
  const name = (body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Nombre del show es requerido' });
  // shows.category es NOT NULL — sin esto Postgres tira 23502 críptico.
  const category = (body.category || '').trim();
  if (!category) return res.status(400).json({ error: 'La categoría del show es requerida' });
  const initialImageUrl = (body.image_url || '').trim() || null;

  // Generar id slug único: si ya existe, añadir sufijo -2, -3...
  const baseSlug = slugifyShowName(name);
  let showId = baseSlug;
  try {
    const existRes = await fetch(
      `${env.SUPABASE_URL}/rest/v1/shows?id=like.${encodeURIComponent(baseSlug + '*')}&select=id`,
      { headers: { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` } }
    );
    if (existRes.ok) {
      const taken = new Set((await existRes.json()).map(r => r.id));
      if (taken.has(showId)) {
        let n = 2;
        while (taken.has(`${baseSlug}-${n}`)) n++;
        showId = `${baseSlug}-${n}`;
      }
    }
  } catch (e) { /* si falla la verificación, seguimos con baseSlug */ }

  const row = {
    id: showId,
    name,
    name_en: (body.name_en || '').trim() || null,
    category,
    subcategory: (body.subcategory || '').trim() || null,
    subcategory_en: (body.subcategory_en || '').trim() || null,
    description: (body.description || '').trim() || null,
    description_en: (body.description_en || '').trim() || null,
    // base_price es NOT NULL — default 0 si no se indica (Xavi lo edita luego).
    base_price: body.base_price != null && body.base_price !== '' ? (parseInt(body.base_price, 10) || 0) : 0,
    price_note: (body.price_note || '').trim() || null,
    price_note_en: (body.price_note_en || '').trim() || null,
    video_url: normalizeVideoUrl(body.video_url),
    image_url: initialImageUrl,
    image_urls: initialImageUrl ? [initialImageUrl] : null,
    status: 'active',
    submitted_at: new Date().toISOString()
  };

  const ins = await fetch(`${env.SUPABASE_URL}/rest/v1/shows`, {
    method: 'POST',
    headers: {
      apikey: env.SUPABASE_KEY,
      Authorization: `Bearer ${env.SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation'
    },
    body: JSON.stringify(row)
  });
  if (!ins.ok) return res.status(ins.status).json({ error: await ins.text() });
  const created = await ins.json();
  const show = Array.isArray(created) ? created[0] : created;

  // GHL: crear record en custom_objects.shows
  const ghlResult = { created: false };
  if (env.GHL_TOKEN && env.GHL_LOC) {
    const props = {
      nombre_show: show.name,
      url_admin: adminUrlShow(env, show.id),
      estado_show: show.status || 'active'
    };
    if (show.description) props.descripcion_show = show.description;
    if (show.video_url) props.url_video = show.video_url;
    if (show.image_url) props[GHL_SHOW_CF_KEYS.foto_show_url] = show.image_url;
    const g = await ghlFetch('POST', `/objects/${GHL_SHOWS_OBJECT_KEY}/records`, env, {
      locationId: env.GHL_LOC, properties: props
    });
    if (g.ok) {
      let ghlShowId = null;
      try {
        const parsed = JSON.parse(g.body);
        ghlShowId = parsed.record?.id || parsed.id || null;
      } catch {}
      if (ghlShowId) {
        const upd = await fetch(
          `${env.SUPABASE_URL}/rest/v1/shows?id=eq.${encodeURIComponent(show.id)}&select=*`,
          {
            method: 'PATCH',
            headers: {
              apikey: env.SUPABASE_KEY,
              Authorization: `Bearer ${env.SUPABASE_KEY}`,
              'Content-Type': 'application/json',
              Prefer: 'return=representation'
            },
            body: JSON.stringify({ ghl_show_id: ghlShowId })
          }
        );
        if (upd.ok) {
          const updRows = await upd.json();
          if (updRows.length) Object.assign(show, updRows[0]);
          ghlResult.created = true;
          ghlResult.ghl_show_id = ghlShowId;
        } else {
          ghlResult.error = 'persist ghl_show_id failed: ' + (await upd.text()).slice(0, 160);
        }
      } else {
        ghlResult.error = 'GHL response missing record id';
      }
    } else {
      ghlResult.error = `GHL ${g.status}: ${g.body.slice(0, 160)}`;
    }
  } else {
    ghlResult.skipped = 'missing_ghl_config';
  }

  return res.status(200).json({ success: true, show, ghl: ghlResult });
}

// Elimina un show permanentemente: borra las filas show_artistas vinculadas
// (FK), el record GHL custom_objects.shows si existe, y el row de shows.
// Las propuestas referencian shows por id dentro de un JSON (sin FK), así que
// el borrado no rompe la BD — solo deja ids colgando en propuestas viejas.
async function deleteShow(req, res, env) {
  const id = (req.body && req.body.id || '').trim();
  if (!id) return res.status(400).json({ error: 'Missing id' });

  const sbHeaders = {
    apikey: env.SUPABASE_KEY,
    Authorization: `Bearer ${env.SUPABASE_KEY}`,
    'Content-Type': 'application/json'
  };

  // 1. Resolver ghl_show_id antes de borrar
  let ghlShowId = null;
  try {
    const r = await fetch(
      `${env.SUPABASE_URL}/rest/v1/shows?id=eq.${encodeURIComponent(id)}&select=ghl_show_id`,
      { headers: sbHeaders }
    );
    if (r.ok) {
      const rows = await r.json();
      if (!rows.length) return res.status(404).json({ error: 'Show no encontrado' });
      ghlShowId = rows[0].ghl_show_id || null;
    }
  } catch (e) { /* sigue: el delete de shows abajo es lo crítico */ }

  // 2. Borrar vínculos show_artistas (FK — el delete del show fallaría si quedan)
  try {
    await fetch(`${env.SUPABASE_URL}/rest/v1/show_artistas?show_id=eq.${encodeURIComponent(id)}`, {
      method: 'DELETE', headers: sbHeaders
    });
  } catch (e) { /* si la tabla no existe, no hay nada que limpiar */ }

  // 3. Borrar el row de shows
  const del = await fetch(`${env.SUPABASE_URL}/rest/v1/shows?id=eq.${encodeURIComponent(id)}`, {
    method: 'DELETE', headers: sbHeaders
  });
  if (!del.ok) {
    return res.status(del.status).json({ error: await del.text() });
  }

  // 4. Borrar el record en GHL custom_objects.shows (best-effort).
  //    El DELETE de custom_objects NO acepta locationId (ni query ni body):
  //    con él GHL responde 422 "property locationId should not exist" y el
  //    record quedaba huérfano. Verificado 2026-09-11.
  const ghlResult = { deleted: false };
  if (ghlShowId && env.GHL_TOKEN && env.GHL_LOC) {
    const g = await ghlFetch(
      'DELETE',
      `/objects/${GHL_SHOWS_OBJECT_KEY}/records/${ghlShowId}`,
      env
    );
    if (g.ok) ghlResult.deleted = true;
    else ghlResult.error = `GHL ${g.status}: ${(g.body || '').slice(0, 160)}`;
  } else {
    ghlResult.skipped = ghlShowId ? 'missing_ghl_config' : 'no_ghl_show_id';
  }

  return res.status(200).json({ success: true, id, ghl: ghlResult });
}

// Elimina un artista. Borra los show_artistas vinculados, los shows que
// quedaban sin ningún otro artista (huérfanos), nulea shows.artista_id legacy
// donde apuntaba a este, y finalmente borra el row de artistas. En GHL NO
// borramos el contacto (puede ser lead/cliente también) — solo le sacamos los
// tags artista_ok/proveedor_ok y limpiamos los custom fields de artista para
// que deje de aparecer como tal.
async function deleteArtista(req, res, env) {
  const id = (req.body && req.body.id || '').trim();
  if (!id) return res.status(400).json({ error: 'Missing id' });
  if (!UUID_RE.test(id)) return res.status(400).json({ error: 'id must be a UUID' });

  const sbHeaders = {
    apikey: env.SUPABASE_KEY,
    Authorization: `Bearer ${env.SUPABASE_KEY}`,
    'Content-Type': 'application/json'
  };

  // 1. Leer artista (necesitamos ghl_contact_id y tipo)
  let artista = null;
  {
    const r = await fetch(
      `${env.SUPABASE_URL}/rest/v1/artistas?id=eq.${encodeURIComponent(id)}&select=id,nombre,nombre_artistico,tipo,ghl_contact_id`,
      { headers: sbHeaders }
    );
    if (!r.ok) return res.status(r.status).json({ error: await r.text() });
    const rows = await r.json();
    if (!rows.length) return res.status(404).json({ error: 'Artista no encontrado' });
    artista = rows[0];
  }

  // 2. Recolectar shows vinculados (N:M + legacy FK)
  const linkedShowIds = new Set();
  try {
    const a = await fetch(
      `${env.SUPABASE_URL}/rest/v1/show_artistas?artista_id=eq.${encodeURIComponent(id)}&select=show_id`,
      { headers: sbHeaders }
    );
    if (a.ok) (await a.json()).forEach(x => linkedShowIds.add(x.show_id));
    const b = await fetch(
      `${env.SUPABASE_URL}/rest/v1/shows?artista_id=eq.${encodeURIComponent(id)}&select=id`,
      { headers: sbHeaders }
    );
    if (b.ok) (await b.json()).forEach(x => linkedShowIds.add(x.id));
  } catch (e) { /* sigue: el delete es lo crítico */ }

  // 3. Decidir cuáles shows quedan huérfanos (no tienen otro artista en N:M)
  const orphanShowIds = [];
  for (const showId of linkedShowIds) {
    try {
      const other = await fetch(
        `${env.SUPABASE_URL}/rest/v1/show_artistas?show_id=eq.${encodeURIComponent(showId)}&artista_id=neq.${encodeURIComponent(id)}&select=artista_id&limit=1`,
        { headers: sbHeaders }
      );
      const rows = other.ok ? await other.json() : [];
      if (!rows.length) orphanShowIds.push(showId);
    } catch (e) { /* lo dejamos como no-huérfano */ }
  }

  // 4. Borrar vínculos show_artistas
  try {
    await fetch(`${env.SUPABASE_URL}/rest/v1/show_artistas?artista_id=eq.${encodeURIComponent(id)}`, {
      method: 'DELETE', headers: sbHeaders
    });
  } catch (e) { /* sigue */ }

  // 5. Nulear shows.artista_id legacy (donde apunte a este)
  try {
    await fetch(`${env.SUPABASE_URL}/rest/v1/shows?artista_id=eq.${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: sbHeaders,
      body: JSON.stringify({ artista_id: null })
    });
  } catch (e) { /* sigue */ }

  // 6. Borrar shows huérfanos (eran exclusivos de este artista)
  let deletedShows = 0;
  const ghlShowDeletes = [];
  for (const showId of orphanShowIds) {
    let ghlShowId = null;
    try {
      const r = await fetch(
        `${env.SUPABASE_URL}/rest/v1/shows?id=eq.${encodeURIComponent(showId)}&select=ghl_show_id`,
        { headers: sbHeaders }
      );
      if (r.ok) {
        const rows = await r.json();
        ghlShowId = rows[0]?.ghl_show_id || null;
      }
    } catch (e) { /* sigue */ }
    try {
      const del = await fetch(`${env.SUPABASE_URL}/rest/v1/shows?id=eq.${encodeURIComponent(showId)}`, {
        method: 'DELETE', headers: sbHeaders
      });
      if (del.ok) deletedShows++;
    } catch (e) { /* best-effort */ }
    if (ghlShowId && env.GHL_TOKEN && env.GHL_LOC) {
      try {
        await ghlFetch(
          'DELETE',
          `/objects/${GHL_SHOWS_OBJECT_KEY}/records/${ghlShowId}?locationId=${encodeURIComponent(env.GHL_LOC)}`,
          env
        );
        ghlShowDeletes.push(ghlShowId);
      } catch (e) { /* best-effort */ }
    }
  }

  // 7. Borrar el row de artistas
  const del = await fetch(`${env.SUPABASE_URL}/rest/v1/artistas?id=eq.${encodeURIComponent(id)}`, {
    method: 'DELETE', headers: sbHeaders
  });
  if (!del.ok) {
    return res.status(del.status).json({ error: await del.text() });
  }

  // 8. GHL: NO borramos el contacto. Solo le sacamos tag artista_ok/proveedor_ok
  //    y limpiamos custom fields de artista.
  const ghlResult = { ok: false };
  if (artista.ghl_contact_id && env.GHL_TOKEN && env.GHL_LOC) {
    try {
      const tag = artista.tipo === 'proveedor' ? 'proveedor_ok' : 'artista_ok';
      await ghlDelTag(env, artista.ghl_contact_id, tag);
      await ghlPutContact(env, artista.ghl_contact_id, {
        customFields: [
          { id: GHL_CF.nombre_artista, field_value: '' },
          { id: GHL_CF.categoria_artista, field_value: '' },
          { id: GHL_CF.subcategoria_artista, field_value: '' },
          { id: GHL_CF.shows_vinculados, field_value: '' },
          { id: GHL_CF.url_supabase, field_value: '' }
        ]
      });
      ghlResult.ok = true;
    } catch (e) { ghlResult.error = e.message; }
  } else {
    ghlResult.skipped = artista.ghl_contact_id ? 'missing_ghl_config' : 'no_ghl_contact_id';
  }

  return res.status(200).json({
    success: true,
    id,
    deleted_shows: deletedShows,
    ghl_show_deletes: ghlShowDeletes,
    ghl: ghlResult
  });
}

// Sube una imagen (data URL base64) al bucket artist-assets y la APPENDS al
// array shows.image_urls del show. La primera del array se sincroniza también
// como shows.image_url para compatibilidad con queries que aún leen la columna
// vieja (admin listings, etc).
//
// Si querés reemplazar imágenes existentes (reorder/delete), usá set-show-images.
async function uploadShowImage(req, res, env) {
  const { id, dataUrl } = req.body || {};
  if (!id) return res.status(400).json({ error: 'Missing id' });
  if (!dataUrl || typeof dataUrl !== 'string') return res.status(400).json({ error: 'Missing dataUrl' });

  const m = /^data:(image\/(?:jpeg|png|webp|gif));base64,(.+)$/s.exec(dataUrl);
  if (!m) return res.status(400).json({ error: 'dataUrl debe ser image/jpeg|png|webp|gif en base64' });
  const mime = m[1];
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' }[mime];
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 15 * 1024 * 1024) return res.status(413).json({ error: 'Imagen supera 15MB' });

  // Trae el array actual para append. Si la columna no existe (migración no
  // corrida), trata el row como single-image (sólo image_url).
  const cur = await fetch(
    `${env.SUPABASE_URL}/rest/v1/shows?id=eq.${encodeURIComponent(id)}&select=image_url,image_urls`,
    { headers: { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` } }
  );
  if (!cur.ok) return res.status(cur.status).json({ error: await cur.text() });
  const curRows = await cur.json();
  if (!curRows.length) return res.status(404).json({ error: 'Show not found' });
  const existing = Array.isArray(curRows[0].image_urls) ? curRows[0].image_urls.filter(Boolean) : [];
  const legacy = curRows[0].image_url && !existing.includes(curRows[0].image_url) ? [curRows[0].image_url] : [];
  const baseArray = existing.length ? existing : legacy;

  // sufijo timestamp: cada upload genera URL única (evita cache CDN viejo)
  const objectPath = `shows/${encodeURIComponent(id)}-${Date.now()}.${ext}`;
  const up = await fetch(`${env.SUPABASE_URL}/storage/v1/object/artist-assets/${objectPath}`, {
    method: 'POST',
    headers: {
      apikey: env.SUPABASE_KEY,
      Authorization: `Bearer ${env.SUPABASE_KEY}`,
      'Content-Type': mime,
      'x-upsert': 'true'
    },
    body: buf
  });
  if (!up.ok) return res.status(up.status).json({ error: 'storage: ' + (await up.text()).slice(0, 200) });

  const publicUrl = `${env.SUPABASE_URL}/storage/v1/object/public/artist-assets/${objectPath}`;
  const nextArray = [...baseArray, publicUrl];

  return await patchShowImages(env, id, nextArray, res, publicUrl);
}

// ---------- banco de imágenes (propuestas conceptuales) ----------
// Xavi (weekly sep 2026): imágenes sueltas, p. ej. generadas con IA (un artista
// en un escenario árabe), para usar en una propuesta sin dar de alta un show
// falso. Viven solo en Storage (artist-assets/banco/): el nombre del archivo
// hace de título, así no hace falta tabla ni migración.
const BANCO_BUCKET = 'artist-assets';
const BANCO_PREFIX = 'banco';

function bancoPublicUrl(env, path) {
  return `${env.SUPABASE_URL}/storage/v1/object/public/${BANCO_BUCKET}/${path}`;
}

// "water-drummers-dubai-1790000000000.jpg" → "water drummers dubai"
function bancoNombre(file) {
  return String(file || '')
    .replace(/-\d{10,}\.(jpe?g|png|webp|gif)$/i, '')
    .replace(/\.(jpe?g|png|webp|gif)$/i, '')
    .replace(/[-_]+/g, ' ')
    .trim();
}

async function listBanco(req, res, env) {
  const r = await fetch(`${env.SUPABASE_URL}/storage/v1/object/list/${BANCO_BUCKET}`, {
    method: 'POST',
    headers: {
      apikey: env.SUPABASE_KEY,
      Authorization: `Bearer ${env.SUPABASE_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ prefix: BANCO_PREFIX, limit: 1000, offset: 0, sortBy: { column: 'created_at', order: 'desc' } })
  });
  if (!r.ok) return res.status(r.status).json({ error: 'storage: ' + (await r.text()).slice(0, 200) });
  const rows = await r.json();
  // Las carpetas vuelven con id null y Supabase deja ".emptyFolderPlaceholder".
  const items = (Array.isArray(rows) ? rows : [])
    .filter(o => o && o.id && o.name && !o.name.startsWith('.'))
    .map(o => ({
      path: `${BANCO_PREFIX}/${o.name}`,
      url: bancoPublicUrl(env, `${BANCO_PREFIX}/${o.name}`),
      nombre: bancoNombre(o.name),
      created_at: o.created_at || null,
      size: (o.metadata && o.metadata.size) || null
    }));
  return res.status(200).json({ items, total: items.length });
}

async function uploadBancoImage(req, res, env) {
  const { dataUrl, nombre } = req.body || {};
  if (!dataUrl || typeof dataUrl !== 'string') return res.status(400).json({ error: 'Missing dataUrl' });

  const m = /^data:(image\/(?:jpeg|png|webp|gif));base64,(.+)$/s.exec(dataUrl);
  if (!m) return res.status(400).json({ error: 'dataUrl debe ser image/jpeg|png|webp|gif en base64' });
  const mime = m[1];
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' }[mime];
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 15 * 1024 * 1024) return res.status(413).json({ error: 'Imagen supera 15MB' });

  const slug = slugifyShowName(nombre || 'imagen');
  const path = `${BANCO_PREFIX}/${slug}-${Date.now()}.${ext}`;
  const up = await fetch(`${env.SUPABASE_URL}/storage/v1/object/${BANCO_BUCKET}/${path}`, {
    method: 'POST',
    headers: {
      apikey: env.SUPABASE_KEY,
      Authorization: `Bearer ${env.SUPABASE_KEY}`,
      'Content-Type': mime
    },
    body: buf
  });
  if (!up.ok) return res.status(up.status).json({ error: 'storage: ' + (await up.text()).slice(0, 200) });

  return res.status(200).json({
    success: true,
    item: { path, url: bancoPublicUrl(env, path), nombre: bancoNombre(path.split('/').pop()) }
  });
}

async function deleteBancoImage(req, res, env) {
  const { path } = req.body || {};
  if (!path || typeof path !== 'string') return res.status(400).json({ error: 'Missing path' });
  // Solo se borra dentro de banco/: nunca fotos de shows ni de artistas.
  if (!/^banco\/[a-z0-9._-]+$/i.test(path) || path.includes('..')) {
    return res.status(400).json({ error: 'Ruta no permitida' });
  }
  const r = await fetch(`${env.SUPABASE_URL}/storage/v1/object/${BANCO_BUCKET}`, {
    method: 'DELETE',
    headers: {
      apikey: env.SUPABASE_KEY,
      Authorization: `Bearer ${env.SUPABASE_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ prefixes: [path] })
  });
  if (!r.ok) return res.status(r.status).json({ error: 'storage: ' + (await r.text()).slice(0, 200) });
  return res.status(200).json({ success: true });
}

// Propaga datos del artista a los shows vinculados que tengan los campos
// vacíos. NO pisa shows con campo ya cargado. Campos propagados:
//   - image_url + image_urls ← artista.fotos_urls
//   - description ← artista.bio_show
//   - video_url ← artista.video1
//   - subcategory ← artista.disciplinas[1] (la primera ya es category)
// Se llama desde uploadArtistaPhoto, edit-artista, y el script de backfill.
async function propagateArtistaDataToEmptyShows(env, artistaId, artista) {
  const sbHdr = {
    apikey: env.SUPABASE_KEY,
    Authorization: `Bearer ${env.SUPABASE_KEY}`,
    'Content-Type': 'application/json'
  };

  const fotos = Array.isArray(artista?.fotos_urls) ? artista.fotos_urls.filter(Boolean) : [];
  const bio = (artista?.bio_show || '').trim();
  const video = (artista?.video1 || '').trim();
  const discs = Array.isArray(artista?.disciplinas) ? artista.disciplinas.filter(Boolean) : [];
  const subcat = discs.length > 1 ? String(discs[1]).trim() : '';

  // Si artista no tiene NADA que aportar, salir temprano
  if (!fotos.length && !bio && !video && !subcat) return { updated: 0, no_data: true };

  // 1. Recolectar shows vinculados (N:M + legacy FK), sin duplicar
  const linkedIds = new Set();
  try {
    const a = await fetch(
      `${env.SUPABASE_URL}/rest/v1/show_artistas?artista_id=eq.${encodeURIComponent(artistaId)}&select=show_id`,
      { headers: sbHdr }
    );
    if (a.ok) (await a.json()).forEach(x => linkedIds.add(x.show_id));
    const b = await fetch(
      `${env.SUPABASE_URL}/rest/v1/shows?artista_id=eq.${encodeURIComponent(artistaId)}&select=id`,
      { headers: sbHdr }
    );
    if (b.ok) (await b.json()).forEach(x => linkedIds.add(x.id));
  } catch (e) { return { updated: 0, error: e.message }; }
  if (!linkedIds.size) return { updated: 0 };

  // 2. Leer estado actual de los shows
  const idsList = [...linkedIds];
  const showsRes = await fetch(
    `${env.SUPABASE_URL}/rest/v1/shows?id=in.(${idsList.map(encodeURIComponent).join(',')})&select=id,image_url,image_urls,description,video_url,subcategory`,
    { headers: sbHdr }
  );
  if (!showsRes.ok) return { updated: 0, error: await showsRes.text() };
  const shows = await showsRes.json();

  // 3. Para cada show, construir patch SOLO con campos que están vacíos
  let updated = 0;
  const fieldsByShow = {};
  for (const s of shows) {
    const patch = {};
    const hasImgUrl = s.image_url && String(s.image_url).trim();
    const hasImgArr = Array.isArray(s.image_urls) && s.image_urls.filter(Boolean).length > 0;
    if (fotos.length && !hasImgUrl && !hasImgArr) {
      patch.image_url = fotos[0];
      patch.image_urls = fotos;
    }
    if (bio && !(s.description && String(s.description).trim())) patch.description = bio;
    if (video && !(s.video_url && String(s.video_url).trim())) patch.video_url = video;
    if (subcat && !(s.subcategory && String(s.subcategory).trim())) patch.subcategory = subcat;

    if (Object.keys(patch).length === 0) continue;
    const r = await fetch(`${env.SUPABASE_URL}/rest/v1/shows?id=eq.${encodeURIComponent(s.id)}`, {
      method: 'PATCH', headers: sbHdr, body: JSON.stringify(patch)
    });
    if (r.ok) { updated++; fieldsByShow[s.id] = Object.keys(patch); }
  }
  return { updated, fields_by_show: fieldsByShow };
}

// Alias retrocompatible (algunos sitios viejos llaman al nombre original).
async function propagateFotosToEmptyShows(env, artistaId, fotos) {
  return propagateArtistaDataToEmptyShows(env, artistaId, { fotos_urls: fotos });
}

async function uploadArtistaPhoto(req, res, env) {
  const { id, dataUrl } = req.body || {};
  if (!id) return res.status(400).json({ error: 'Missing id' });
  if (!UUID_RE.test(id)) return res.status(400).json({ error: 'id must be a UUID' });
  if (!dataUrl || typeof dataUrl !== 'string') return res.status(400).json({ error: 'Missing dataUrl' });

  const m = /^data:(image\/(?:jpeg|png|webp|gif));base64,(.+)$/s.exec(dataUrl);
  if (!m) return res.status(400).json({ error: 'dataUrl debe ser image/jpeg|png|webp|gif en base64' });
  const mime = m[1];
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' }[mime];
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 15 * 1024 * 1024) return res.status(413).json({ error: 'Imagen supera 15MB' });

  const cur = await fetch(
    `${env.SUPABASE_URL}/rest/v1/artistas?id=eq.${encodeURIComponent(id)}&select=fotos_urls`,
    { headers: { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` } }
  );
  if (!cur.ok) return res.status(cur.status).json({ error: await cur.text() });
  const curRows = await cur.json();
  if (!curRows.length) return res.status(404).json({ error: 'Artista not found' });
  const existing = Array.isArray(curRows[0].fotos_urls) ? curRows[0].fotos_urls.filter(Boolean) : [];

  const objectPath = `artistas/${encodeURIComponent(id)}-${Date.now()}.${ext}`;
  const up = await fetch(`${env.SUPABASE_URL}/storage/v1/object/artist-assets/${objectPath}`, {
    method: 'POST',
    headers: {
      apikey: env.SUPABASE_KEY,
      Authorization: `Bearer ${env.SUPABASE_KEY}`,
      'Content-Type': mime,
      'x-upsert': 'true'
    },
    body: buf
  });
  if (!up.ok) return res.status(up.status).json({ error: 'storage: ' + (await up.text()).slice(0, 200) });

  const publicUrl = `${env.SUPABASE_URL}/storage/v1/object/public/artist-assets/${objectPath}`;
  const nextArray = [...existing, publicUrl];

  const patch = await fetch(
    `${env.SUPABASE_URL}/rest/v1/artistas?id=eq.${encodeURIComponent(id)}&select=*`,
    {
      method: 'PATCH',
      headers: {
        apikey: env.SUPABASE_KEY,
        Authorization: `Bearer ${env.SUPABASE_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation'
      },
      body: JSON.stringify({ fotos_urls: nextArray })
    }
  );
  if (!patch.ok) return res.status(patch.status).json({ error: await patch.text() });
  const updated = (await patch.json())[0];

  // Propagar foto a shows vinculados sin imagen propia (best-effort, no bloquea)
  let showsSync = { updated: 0 };
  try { showsSync = await propagateFotosToEmptyShows(env, id, nextArray); }
  catch (e) { showsSync = { updated: 0, error: e.message }; }

  return res.status(200).json({ success: true, artista: updated, uploadedUrl: publicUrl, shows_sync: showsSync });
}

// Reemplaza el array completo de imágenes (reorder/delete desde el admin).
async function setShowImages(req, res, env) {
  const { id, image_urls } = req.body || {};
  if (!id) return res.status(400).json({ error: 'Missing id' });
  if (!Array.isArray(image_urls)) return res.status(400).json({ error: 'image_urls debe ser array' });
  const clean = image_urls.filter(u => typeof u === 'string' && u.trim()).map(u => u.trim());
  return await patchShowImages(env, id, clean, res);
}

// PATCH compartido por upload-show-image y set-show-images.
// Si la columna image_urls no existe todavía (migración pendiente), reintenta
// sólo con image_url para no fallar — la galería se degrada a single-image.
async function patchShowImages(env, id, arr, res, uploadedUrl) {
  const primary = arr[0] || null;
  const body = { image_urls: arr, image_url: primary };
  const url = `${env.SUPABASE_URL}/rest/v1/shows?id=eq.${encodeURIComponent(id)}&select=*,artista:artista_id(id,nombre,nombre_artistico,compania,email,telefono,fotos_urls)`;
  const headers = {
    apikey: env.SUPABASE_KEY,
    Authorization: `Bearer ${env.SUPABASE_KEY}`,
    'Content-Type': 'application/json',
    Prefer: 'return=representation'
  };

  let patch = await fetch(url, { method: 'PATCH', headers, body: JSON.stringify(body) });
  if (!patch.ok) {
    const txt = await patch.clone().text();
    if (/column "?image_urls"?.*does not exist/i.test(txt) || /Could not find the 'image_urls' column/i.test(txt)) {
      // Fallback: migración aún no corrida → sólo escribir image_url
      patch = await fetch(url, { method: 'PATCH', headers, body: JSON.stringify({ image_url: primary }) });
    }
  }
  if (!patch.ok) return res.status(patch.status).json({ error: await patch.text() });
  const rows = await patch.json();
  if (!rows.length) return res.status(404).json({ error: 'Show not found' });
  const show = rows[0];

  // GHL sync: url_imagen (FILE_UPLOAD) no acepta URL externa, así que enviamos
  // la URL pública al custom field TEXT `foto_show_url` creado 2026-08-27.
  const ghlImg = { updated: false };
  if (show.ghl_show_id && env.GHL_TOKEN && env.GHL_LOC) {
    const g = await ghlFetch('PUT',
      `/objects/${GHL_SHOWS_OBJECT_KEY}/records/${encodeURIComponent(show.ghl_show_id)}?locationId=${encodeURIComponent(env.GHL_LOC)}`,
      env,
      { properties: { [GHL_SHOW_CF_KEYS.foto_show_url]: primary || '' } }
    );
    if (g.ok) ghlImg.updated = true;
    else ghlImg.error = `GHL ${g.status}: ${g.body.slice(0, 160)}`;
  } else if (!show.ghl_show_id) {
    ghlImg.skipped = 'no_ghl_show_id';
  } else {
    ghlImg.skipped = 'missing_ghl_config';
  }

  return res.status(200).json({ success: true, url: uploadedUrl, image_urls: arr, show, ghl_image_sync: ghlImg });
}

async function toggleFavorite(req, res, env) {
  const { id, is_favorite } = req.body || {};
  if (!id) return res.status(400).json({ error: 'Missing id' });
  if (typeof is_favorite !== 'boolean') return res.status(400).json({ error: 'is_favorite must be boolean' });

  const r = await fetch(
    `${env.SUPABASE_URL}/rest/v1/shows?id=eq.${encodeURIComponent(id)}&select=id,is_favorite,ghl_show_id`,
    {
      method: 'PATCH',
      headers: {
        apikey: env.SUPABASE_KEY,
        Authorization: `Bearer ${env.SUPABASE_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation'
      },
      body: JSON.stringify({ is_favorite })
    }
  );
  if (!r.ok) {
    const txt = await r.text();
    if (/column.*is_favorite.*does not exist/i.test(txt)) {
      return res.status(409).json({
        error: 'Columna is_favorite no existe',
        hint: 'Pega en Supabase: ALTER TABLE shows ADD COLUMN is_favorite boolean NOT NULL DEFAULT false;'
      });
    }
    return res.status(r.status).json({ error: txt });
  }
  const rows = await r.json();
  if (!rows.length) return res.status(404).json({ error: 'Show not found' });
  const show = rows[0];

  // Sync es_favorito al record GHL custom_objects.shows.
  let ghl = null;
  if (show.ghl_show_id && env.GHL_TOKEN && env.GHL_LOC) {
    const g = await ghlFetch('PUT', `/objects/${GHL_SHOWS_OBJECT_KEY}/records/${encodeURIComponent(show.ghl_show_id)}?locationId=${encodeURIComponent(env.GHL_LOC)}`, env, {
      properties: { es_favorito: is_favorite }
    });
    ghl = g.ok ? { updated: true } : { error: `GHL ${g.status}: ${g.body.slice(0,160)}` };
  }
  return res.status(200).json({ success: true, show, ghl });
}

// Busca en GHL un record de custom_objects.shows que ya represente a este
// show. Clave: url_admin termina en "?show=<show.id>" (único por show). Sirve
// para NO crear un duplicado al aprobar si el record ya existe (doble-click,
// re-aprobación, ghl_show_id perdido). Devuelve el id GHL o null.
async function findGhlShowRecordId(env, show) {
  if (!env.GHL_TOKEN || !env.GHL_LOC || !show || !show.id) return null;
  const suffix = `?show=${show.id}`;
  const query = show.name || show.id;
  try {
    const g = await ghlFetch('POST', `/objects/${GHL_SHOWS_OBJECT_KEY}/records/search`, env, {
      locationId: env.GHL_LOC, query, page: 1, pageLimit: 20
    });
    if (!g.ok) return null;
    let recs = [];
    try { recs = (JSON.parse(g.body).records) || []; } catch { return null; }
    const match = recs.find(rec => String((rec.properties || {}).url_admin || '').endsWith(suffix));
    return match ? match.id : null;
  } catch (e) { return null; }
}

// Publica (o actualiza) un show en el CPT `espectaculos` de WordPress cuando
// se aprueba en /admin. Xavi 2026-08-28: shows aprobados en /admin deben
// aparecer automáticamente en el catálogo público. Status=draft para que Xavi
// pueda revisar la maquetación antes de publicar.
async function syncShowToWordpress(env, show) {
  const wpUser = process.env.WP_USER;
  const wpPass = process.env.WP_PASS;
  if (!wpUser || !wpPass) return { skipped: 'no_wp_creds' };
  if (!show || !show.name) return { skipped: 'no_show_name' };

  const WP = 'https://www.eventosbarcelona.com/wp-json/wp/v2';
  const wpAuth = { Authorization: `Basic ${Buffer.from(`${wpUser}:${wpPass}`).toString('base64')}` };
  const slug = (show.slug || show.name).toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
  const content = `
    ${show.description ? `<p>${show.description}</p>` : ''}
    ${show.video_url ? `<p><a href="${normalizeVideoUrl(show.video_url)}" target="_blank" rel="noopener">Ver video</a></p>` : ''}
    ${show.image_url ? `<p><img src="${show.image_url}" alt="${show.name}" style="max-width:100%;height:auto;border-radius:14px" /></p>` : ''}
    <p><em>Show sincronizado desde /admin · id ${show.id}</em></p>
  `.trim();

  // Buscar existente por slug
  const searchR = await fetch(`${WP}/espectaculos?slug=${encodeURIComponent(slug)}&_fields=id,slug&per_page=1`, { headers: wpAuth });
  const existing = searchR.ok ? await searchR.json() : [];
  const existingId = existing[0]?.id;

  const body = {
    title: show.name,
    slug,
    status: 'draft',
    content,
    excerpt: show.description ? show.description.slice(0, 240) : ''
  };

  const url = existingId ? `${WP}/espectaculos/${existingId}` : `${WP}/espectaculos`;
  const r = await fetch(url, {
    method: 'POST',
    headers: { ...wpAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (!r.ok) return { error: `WP ${r.status}: ${(await r.text()).slice(0, 180)}` };
  const created = await r.json();
  return { ok: true, wp_post_id: created.id, wp_link: created.link, mode: existingId ? 'updated' : 'created' };
}

async function reviewShow(req, res, env) {
  const { id, action, patch } = req.body || {};
  if (!id) return res.status(400).json({ error: 'Missing id' });
  if (!['approve', 'archive', 'to-pending', 'edit'].includes(action)) {
    return res.status(400).json({ error: 'action must be approve|archive|to-pending|edit' });
  }

  const now = new Date().toISOString();
  const update = { reviewed_at: now, reviewed_by: 'admin' };
  if (action === 'approve') update.status = 'active';
  if (action === 'archive') update.status = 'archived';
  if (action === 'to-pending') update.status = 'pending_review';
  if (action === 'edit' && patch && typeof patch === 'object') {
    const allowed = ['name', 'category', 'subcategory', 'description', 'base_price', 'price_note', 'video_url', 'image_url'];
    for (const k of allowed) if (k in patch) update[k] = patch[k];
    if ('video_url' in update) update.video_url = normalizeVideoUrl(update.video_url);
  }

  const r = await fetch(
    `${env.SUPABASE_URL}/rest/v1/shows?id=eq.${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      headers: {
        apikey: env.SUPABASE_KEY,
        Authorization: `Bearer ${env.SUPABASE_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation'
      },
      body: JSON.stringify(update)
    }
  );
  if (!r.ok) return res.status(r.status).json({ error: await r.text() });
  const rows = await r.json();
  const show = rows[0];

  // GHL sync best-effort.
  // Si el show NO tiene ghl_show_id y se está APROBANDO, lo creamos en GHL
  // custom_objects.shows ahora (los shows auto-creados desde form/admin no
  // tienen ghl_show_id hasta que pasan por approve). Spec Xavi 2026-05-28:
  // aprobar = publicar en el catálogo + sincronizar a GHL.
  let ghl = null;
  if (show && env.GHL_TOKEN && env.GHL_LOC) {
    // Idempotencia anti-duplicado: si vamos a crear (approve sin ghl_show_id),
    // primero re-leemos ghl_show_id fresco de Supabase (otra request concurrente
    // —doble-click en Aprobar— pudo haberlo creado) y buscamos un record GHL
    // existente para este show. Si existe, lo adoptamos en vez de crear otro.
    if (!show.ghl_show_id && action === 'approve') {
      let existingId = null;
      try {
        const fr = await fetch(
          `${env.SUPABASE_URL}/rest/v1/shows?id=eq.${encodeURIComponent(show.id)}&select=ghl_show_id`,
          { headers: { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` } }
        );
        if (fr.ok) { const rr = await fr.json(); existingId = rr[0]?.ghl_show_id || null; }
      } catch (e) { /* sigue */ }
      if (!existingId) existingId = await findGhlShowRecordId(env, show);
      if (existingId) {
        // Adoptar el record existente (no crear duplicado)
        if (existingId !== show.ghl_show_id) {
          await fetch(`${env.SUPABASE_URL}/rest/v1/shows?id=eq.${encodeURIComponent(show.id)}`, {
            method: 'PATCH',
            headers: { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ ghl_show_id: existingId })
          });
        }
        show.ghl_show_id = existingId;
      }
    }
    if (!show.ghl_show_id && action === 'approve') {
      // CREATE en GHL custom_objects.shows
      const props = {
        nombre_show: show.name || '',
        url_admin: adminUrlShow(env, show.id),
        estado_show: show.status || 'active'
      };
      if (show.description) props.descripcion_show = show.description;
      if (show.video_url) props.url_video = show.video_url;
      if (show.image_url) props[GHL_SHOW_CF_KEYS.foto_show_url] = show.image_url;
      const g = await ghlFetch('POST', `/objects/${GHL_SHOWS_OBJECT_KEY}/records`, env, {
        locationId: env.GHL_LOC, properties: props
      });
      if (g.ok) {
        let ghlShowId = null;
        try {
          const parsed = JSON.parse(g.body);
          ghlShowId = parsed.record?.id || parsed.id || null;
        } catch {}
        if (ghlShowId) {
          // Persistir ghl_show_id en Supabase para futuras sync
          await fetch(
            `${env.SUPABASE_URL}/rest/v1/shows?id=eq.${encodeURIComponent(show.id)}`,
            {
              method: 'PATCH',
              headers: {
                apikey: env.SUPABASE_KEY,
                Authorization: `Bearer ${env.SUPABASE_KEY}`,
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({ ghl_show_id: ghlShowId })
            }
          );
          show.ghl_show_id = ghlShowId;
          ghl = { created: true, ghl_show_id: ghlShowId, fields: Object.keys(props) };
        } else {
          ghl = { error: 'GHL response missing record id' };
        }
      } else {
        ghl = { error: `GHL ${g.status}: ${g.body.slice(0, 200)}` };
      }
    } else if (show.ghl_show_id) {
      // UPDATE — propaga estado_show y campos editados al record existente
      const props = { url_admin: adminUrlShow(env, show.id) };
      if (update.status) props.estado_show = update.status;
      if (action === 'edit') {
        if ('name' in update) props.nombre_show = show.name || '';
        if ('description' in update) props.descripcion_show = show.description || '';
        if ('video_url' in update) props.url_video = show.video_url || '';
        if ('image_url' in update) props[GHL_SHOW_CF_KEYS.foto_show_url] = show.image_url || '';
      }
      const g = await ghlFetch('PUT', `/objects/${GHL_SHOWS_OBJECT_KEY}/records/${encodeURIComponent(show.ghl_show_id)}?locationId=${encodeURIComponent(env.GHL_LOC)}`, env, {
        properties: props
      });
      ghl = g.ok ? { updated: true, fields: Object.keys(props) } : { error: `GHL ${g.status}: ${g.body.slice(0, 200)}` };
    }
  }

  // Al aprobar, asociar el show a sus artistas en GHL. set-show-artistas solo
  // empuja asociaciones si el show ya tenía ghl_show_id, y los shows que llegan
  // por formulario o import se vinculan antes de existir en GHL: sin esto el
  // record quedaba huérfano. Idempotente ("duplicate relation" cuenta como ok).
  if (show && show.ghl_show_id && action === 'approve' && env.GHL_TOKEN && env.GHL_LOC) {
    try {
      const sa = await fetch(
        `${env.SUPABASE_URL}/rest/v1/show_artistas?show_id=eq.${encodeURIComponent(show.id)}&select=artista:artista_id(nombre,ghl_contact_id)`,
        { headers: { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` } }
      );
      const toAdd = sa.ok ? (await sa.json()).map(x => x.artista).filter(Boolean) : [];
      if (toAdd.length) ghl = { ...(ghl || {}), associations: await syncShowAssociationsToGhl(env, show, toAdd, []) };
    } catch (e) {
      ghl = { ...(ghl || {}), associations: { error: e.message } };
    }
  }

  // WP sync: al aprobar (o editar cuando ya está activo), publicar/actualizar
  // el show como draft en el CPT `espectaculos` para que Xavi lo revise antes
  // de publicar en el catálogo público. Best-effort, no bloquea la respuesta.
  let wp = { skipped: 'not_approve_or_edit' };
  if (show && (action === 'approve' || (action === 'edit' && show.status === 'active'))) {
    try { wp = await syncShowToWordpress(env, show); } catch (e) { wp = { error: e.message }; }
  }

  return res.status(200).json({ success: true, show, ghl, wp });
}

// === LinkedIn (pestaña LinkedIn del panel) ===
// El servidor de Rianex corre el outbound de LinkedIn de Xavi (Unipile) y el pipeline
// "Outbound LinkedIn" de GHL. Cada día a las 9:00 manda aquí las métricas ya calculadas
// (panel_metricas.py) y se guardan en linkedin_metricas: la fila 'actual' y una por día
// con los totales. Lleva su propio token, LINKEDIN_PUSH_TOKEN, para no dar al servidor
// el de todo el panel.
function pushTokenOk(req) {
  const esperado = (process.env.LINKEDIN_PUSH_TOKEN || '').trim();
  const dado = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!esperado || dado.length !== esperado.length) return false;
  let diff = 0;
  for (let i = 0; i < dado.length; i++) diff |= dado.charCodeAt(i) ^ esperado.charCodeAt(i);
  return diff === 0;
}

async function linkedinPush(req, res, env) {
  if (!pushTokenOk(req)) return res.status(401).json({ error: 'unauthorized' });
  const datos = req.body;
  if (!datos || typeof datos !== 'object' || !datos.totales || !Array.isArray(datos.respuestas)) {
    return res.status(400).json({ error: 'Faltan totales o respuestas' });
  }
  const dia = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(new Date());
  const ahora = new Date().toISOString();
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/linkedin_metricas?on_conflict=id`, {
    method: 'POST',
    headers: {
      apikey: env.SUPABASE_KEY,
      Authorization: `Bearer ${env.SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal'
    },
    body: JSON.stringify([
      { id: 'actual', datos, updated_at: ahora },
      { id: dia, datos: { totales: datos.totales, generado: datos.generado || ahora }, updated_at: ahora }
    ])
  });
  if (!r.ok) return res.status(500).json({ error: `Supabase ${r.status}: ${(await r.text()).slice(0, 200)}` });
  return res.status(200).json({ ok: true, dia });
}

async function linkedinMetricas(req, res, env) {
  const r = await fetch(
    `${env.SUPABASE_URL}/rest/v1/linkedin_metricas?select=id,datos,updated_at&order=id.asc`,
    { headers: { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` } }
  );
  if (!r.ok) return res.status(500).json({ error: `Supabase ${r.status}: ${(await r.text()).slice(0, 200)}` });
  const filas = await r.json();
  const actual = filas.find(f => f.id === 'actual');
  return res.status(200).json({
    actual: actual ? { ...actual.datos, recibido: actual.updated_at } : null,
    // Solo las filas con fecha: la tabla guarda también otras claves (leads-evolucion).
    historico: filas.filter(f => /^\d{4}-\d{2}-\d{2}$/.test(f.id)).map(f => ({ dia: f.id, ...f.datos.totales }))
  });
}

// === Newsletter: mapa de clics (pestaña Outbound) ===
// La API de GHL no da los clics por enlace de una campaña, así que cada enlace de la
// newsletter pasa por /r (rewrite de vercel.json), que apunta el clic en newsletter_clics y
// lleva al destino. scripts/newsletter-enlaces.mjs prepara el HTML:
//   /r?n=<campaña>&b=<bloque>&c={{contact.id}}&d=<destino en base64url>
// El destino va en base64url porque el seguimiento de clics de GHL decodifica la query al
// redirigir: un u=<destino> con su propia query (?utm_source=…&utm_medium=…) llegaba cortado
// en el primer &. u= se sigue aceptando para los enlaces ya enviados.
// Solo se redirige a dominios de EB y de sus redes; cualquier otro destino va a la home sin
// apuntar nada, para que /r no sirva para mandar a nadie a una web ajena.
const CLIC_HOME = 'https://www.eventosbarcelona.com/';
const CLIC_HOSTS = ['eventosbarcelona.com', 'youtube.com', 'youtu.be', 'wa.me', 'whatsapp.com',
  'instagram.com', 'linkedin.com', 'facebook.com', 'tiktok.com', 'vimeo.com'];
const CLIC_CAMPANA_RE = /^[a-z0-9][a-z0-9-]{0,59}$/;
const CLIC_BLOQUE_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const GHL_CONTACT_ID_RE = /^[A-Za-z0-9]{12,40}$/;
// Escáneres de correo (Safe Links, Barracuda, Mimecast…) y clientes sin navegador. Los que se
// hacen pasar por navegador se pillan al leer: abren varios enlaces en pocos segundos.
const CLIC_BOT_UA_RE = /bot|crawl|spider|preview|scan|safelinks|barracuda|mimecast|proofpoint|symantec|trendmicro|forcepoint|ironport|googleimageproxy|python|curl|wget|go-http|okhttp|headless|java\//i;

function clicDesdeB64(d) {
  const s = String(d || '');
  if (!/^[A-Za-z0-9_-]{8,2000}$/.test(s)) return null;
  return Buffer.from(s, 'base64url').toString('utf8');
}

function clicDestino(u) {
  let url;
  try { url = new URL(String(u || '')); } catch { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const h = url.hostname.toLowerCase();
  return CLIC_HOSTS.some(d => h === d || h.endsWith('.' + d)) ? url : null;
}

async function clic(req, res, env) {
  const campana = String(req.query.n || '').toLowerCase();
  const bloque = String(req.query.b || '').toLowerCase();
  const contacto = String(req.query.c || '');
  const destino = clicDestino(clicDesdeB64(req.query.d) || req.query.u);
  const valido = destino && CLIC_CAMPANA_RE.test(campana) && CLIC_BLOQUE_RE.test(bloque);

  const ir = new URL(destino ? destino.href : CLIC_HOME);
  // Las visitas a la web llegan a GA4 con la campaña y el bloque, salvo que el enlace ya traiga los suyos.
  if (valido && /(^|\.)eventosbarcelona\.com$/i.test(ir.hostname)) {
    const p = ir.searchParams;
    if (!p.has('utm_source')) p.set('utm_source', 'newsletter');
    if (!p.has('utm_medium')) p.set('utm_medium', 'email');
    if (!p.has('utm_campaign')) p.set('utm_campaign', campana);
    if (!p.has('utm_content')) p.set('utm_content', bloque);
  }

  if (valido && env.SUPABASE_URL && env.SUPABASE_KEY) {
    const ua = String(req.headers['user-agent'] || '').slice(0, 300);
    const fila = {
      campana,
      bloque,
      destino: destino.href.slice(0, 1000),
      contact_id: GHL_CONTACT_ID_RE.test(contacto) ? contacto : null,
      metodo: req.method,
      user_agent: ua || null,
      pais: String(req.headers['x-vercel-ip-country'] || '').slice(0, 8) || null,
      es_bot: req.method === 'HEAD' || !ua || CLIC_BOT_UA_RE.test(ua)
    };
    // El clic no debe esperar a Supabase más de la cuenta: si tarda, se pierde el dato, no la visita.
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 2000);
    try {
      await fetch(`${env.SUPABASE_URL}/rest/v1/newsletter_clics`, {
        method: 'POST',
        headers: {
          apikey: env.SUPABASE_KEY,
          Authorization: `Bearer ${env.SUPABASE_KEY}`,
          'Content-Type': 'application/json',
          Prefer: 'return=minimal'
        },
        body: JSON.stringify(fila),
        signal: ctl.signal
      });
    } catch { /* sin dato, pero el lector llega a su destino */ }
    clearTimeout(t);
  }

  res.statusCode = 302;
  res.setHeader('Location', ir.href);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  return res.end();
}

// Cuenta los clics de verdad. Se descartan los de escáner (es_bot) y las ráfagas: el mismo
// contacto (o, sin contacto, el mismo user agent) abriendo 3 o más enlaces distintos en 10 s,
// que es lo que hacen los antivirus de empresa al recibir el correo.
function resumenClics(filas) {
  const quien = f => f.contact_id || `ua:${f.user_agent || ''}|${f.pais || ''}`;
  const grupos = new Map();
  for (const f of filas) {
    f._t = new Date(f.ts).getTime();
    if (!grupos.has(quien(f))) grupos.set(quien(f), []);
    grupos.get(quien(f)).push(f);
  }
  for (const g of grupos.values()) {
    g.sort((a, b) => a._t - b._t);
    for (let i = 0, j = 0; i < g.length; i++) {
      while (g[j]._t < g[i]._t - 10000) j++;
      const ventana = g.slice(j, i + 1);
      if (new Set(ventana.map(f => f.bloque)).size >= 3) ventana.forEach(f => { f._rafaga = true; });
    }
  }
  const buenos = filas.filter(f => !f.es_bot && !f._rafaga);
  const bloques = new Map();
  const contactos = new Map();
  for (const f of buenos) {
    if (!bloques.has(f.bloque)) bloques.set(f.bloque, { bloque: f.bloque, destino: f.destino, clics: 0, personas: new Set() });
    const b = bloques.get(f.bloque);
    b.clics++;
    b.personas.add(quien(f));
    if (!f.contact_id) continue;
    if (!contactos.has(f.contact_id)) contactos.set(f.contact_id, { id: f.contact_id, clics: 0, bloques: new Set(), primero: f.ts });
    const c = contactos.get(f.contact_id);
    c.clics++;
    c.bloques.add(f.bloque);
  }
  return {
    clics: buenos.length,
    personas: new Set(buenos.map(quien)).size,
    descartados: filas.length - buenos.length,
    sin_contacto: buenos.filter(f => !f.contact_id).length,
    bloques: [...bloques.values()].map(b => ({ bloque: b.bloque, destino: b.destino, clics: b.clics, personas: b.personas.size }))
      .sort((a, b) => b.clics - a.clics),
    contactos: [...contactos.values()].map(c => ({ id: c.id, clics: c.clics, bloques: [...c.bloques], primero: c.primero }))
      .sort((a, b) => b.clics - a.clics || a.primero.localeCompare(b.primero))
  };
}

// Nombre y empresa de quien ha pinchado, de GHL. Como mucho 100, de 8 en 8.
async function nombresGhl(env, ids) {
  const out = {};
  const cola = ids.slice(0, 100);
  await Promise.all(Array.from({ length: Math.min(8, cola.length) }, async () => {
    while (cola.length) {
      const id = cola.shift();
      try {
        const g = await ghlFetch('GET', `/contacts/${encodeURIComponent(id)}`, env);
        if (!g.ok) continue;
        const c = JSON.parse(g.body).contact || {};
        const nombre = [c.firstName, c.lastName].filter(Boolean).join(' ') || c.contactName || null;
        out[id] = { nombre, empresa: c.companyName || null, email: c.email || null };
      } catch { /* sin nombre */ }
    }
  }));
  return out;
}

// GET ?action=newsletter-mapa&vista=<HTML de la campaña en GHL>  -> {html, campanas, resumen}
// vista es el nonTrackingDownloadUrl que manda panel_metricas.py en newsletters[]. Las campañas
// salen de los enlaces /r del propio HTML; ?n= las fuerza.
async function newsletterMapa(req, res, env) {
  let html = null;
  const vista = String(req.query.vista || '');
  if (vista) {
    let url;
    try { url = new URL(vista); } catch { return res.status(400).json({ error: 'vista no es una URL' }); }
    const deGhl = url.protocol === 'https:' && url.hostname === 'firebasestorage.googleapis.com'
      && (!env.GHL_LOC || url.pathname.includes(`location%2F${env.GHL_LOC}%2F`) || url.pathname.includes(`location/${env.GHL_LOC}/`));
    if (!deGhl) return res.status(400).json({ error: 'vista tiene que ser el HTML de una campaña de GHL' });
    const r = await fetch(url.href);
    if (!r.ok) return res.status(502).json({ error: `No se pudo leer la newsletter (${r.status})` });
    html = (await r.text()).slice(0, 3_000_000);
  }

  const campanas = new Set(String(req.query.n || '').toLowerCase().split(',').filter(s => CLIC_CAMPANA_RE.test(s)));
  if (html) {
    // Los enlaces van directos a /r o envueltos en el seguimiento de GHL (link.msgsndr.com), que
    // conserva la query: en los dos casos llevan n (campaña) y b (bloque).
    for (const m of html.matchAll(/href=["']([^"']+)["']/gi)) {
      const href = m[1].replace(/&amp;/g, '&');
      const i = href.indexOf('?');
      if (i < 0) continue;
      const p = new URLSearchParams(href.slice(i + 1));
      const n = (p.get('n') || '').toLowerCase();
      if (p.get('b') && CLIC_CAMPANA_RE.test(n)) campanas.add(n);
    }
  }
  if (!campanas.size) return res.status(200).json({ html, campanas: [], resumen: null });

  const lista = [...campanas].map(encodeURIComponent).join(',');
  const r = await fetch(
    `${env.SUPABASE_URL}/rest/v1/newsletter_clics?campana=in.(${lista})&select=ts,bloque,destino,contact_id,user_agent,pais,es_bot&order=ts.asc&limit=20000`,
    { headers: { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` } }
  );
  if (!r.ok) return res.status(500).json({ error: `Supabase ${r.status}: ${(await r.text()).slice(0, 200)}` });
  const resumen = resumenClics(await r.json());
  const nombres = await nombresGhl(env, resumen.contactos.map(c => c.id));
  resumen.contactos = resumen.contactos.map(c => ({ ...c, ...(nombres[c.id] || {}) }));
  resumen.ghl_location = env.GHL_LOC || null;
  return res.status(200).json({ html, campanas: [...campanas], resumen });
}

// === Docs (tab Docs) ===
// Informes, presentaciones, datos y notas de EB que no son propuestas. Viven en
// el bucket privado docs-internos de Supabase y no en el repo, que es público:
// llevan datos de contactos. Cada doc es una carpeta <id>/ con su archivo de
// entrada y lo que cargue (imágenes...), y index.json en la raíz los describe:
// [{id, titulo, tipo, fecha, resumen, entrada | enlace}]. Los sube scripts/subir-docs.mjs.
// /docs-privados/<id>/<archivo> llega aquí por el rewrite de vercel.json, y así
// las rutas relativas de cada HTML (img/...) siguen funcionando.
const DOCS_BUCKET = 'docs-internos';
const DOC_ID_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;
const DOC_ARCHIVO_RE = /^(?!.*\.\.)[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

async function docsList(req, res, env) {
  const r = await fetch(`${env.SUPABASE_URL}/storage/v1/object/${DOCS_BUCKET}/index.json`, {
    headers: { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` }
  });
  if (r.status === 400 || r.status === 404) return res.status(200).json([]);
  if (!r.ok) return res.status(500).json({ error: `Supabase ${r.status}: ${(await r.text()).slice(0, 200)}` });
  const docs = await r.json();
  res.setHeader('Cache-Control', 'private, no-store');
  // Un doc con enlace es una página de esta misma web (los paneles en directo, como
  // /dashboard): la tarjeta va ahí y no al bucket.
  const esEnlaceLocal = (u) => typeof u === 'string' && u.startsWith('/') && !u.startsWith('//') && !u.startsWith('/\\');
  return res.status(200).json(docs.map(d => ({
    ...d,
    url: esEnlaceLocal(d.enlace) ? d.enlace : `/docs-privados/${d.id}/${d.entrada}`
  })));
}

async function servirDoc(req, res, env) {
  const id = String(req.query.id || '');
  const archivo = String(req.query.f || '') || 'index.html';
  if (!DOC_ID_RE.test(id) || !DOC_ARCHIVO_RE.test(archivo)) return res.status(404).send('No encontrado');
  const ruta = `${id}/${archivo}`.split('/').map(encodeURIComponent).join('/');
  const sbAuth = { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` };
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');

  // El HTML se sirve desde aquí: Supabase no lo entrega como página y desde su
  // dominio no cargarían las rutas relativas. Lo demás (imágenes, CSV) va por una
  // URL firmada de un minuto, que no pasa por el límite de tamaño de la función.
  if (/\.html?$/i.test(archivo)) {
    const r = await fetch(`${env.SUPABASE_URL}/storage/v1/object/${DOCS_BUCKET}/${ruta}`, { headers: sbAuth });
    if (!r.ok) return res.status(r.status === 400 || r.status === 404 ? 404 : 502).send('No encontrado');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(await r.text());
  }
  const s = await fetch(`${env.SUPABASE_URL}/storage/v1/object/sign/${DOCS_BUCKET}/${ruta}`, {
    method: 'POST',
    headers: { ...sbAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expiresIn: 60 })
  });
  if (!s.ok) return res.status(s.status === 400 || s.status === 404 ? 404 : 502).send('No encontrado');
  const { signedURL } = await s.json();
  const descarga = /\.(csv|xlsx?|json|zip)$/i.test(archivo) ? `&download=${encodeURIComponent(archivo.split('/').pop())}` : '';
  res.setHeader('Location', `${env.SUPABASE_URL}/storage/v1${signedURL}${descarga}`);
  return res.status(302).end();
}

// === geo-metrics ===
// Consume el MCP/REST de eventosbarcelona.com (WordPress) con auth Basic
// server-side (WP_USER/WP_PASS desde env vars) y devuelve métricas
// GEO/AEO/SEO normalizadas para el dashboard live. Sin secretos en el browser.
// Consolidado dentro de /api/admin para no exceder el límite Hobby de 12
// funciones serverless.
async function geoMetrics(req, res, env) {
  const WP_BASE = 'https://www.eventosbarcelona.com/wp-json';
  const user = process.env.WP_USER;
  const pass = process.env.WP_PASS;
  if (!user || !pass) {
    return res.status(500).json({ error: 'WP_USER / WP_PASS no configurados en Vercel env vars' });
  }
  const auth = Buffer.from(`${user}:${pass}`).toString('base64');
  async function wp(method, path, body) {
    const opts = {
      method,
      headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
    };
    if (body !== undefined) opts.body = JSON.stringify(body);
    const r = await fetch(WP_BASE + path, opts);
    if (!r.ok) return { _error: `HTTP ${r.status}`, _path: path };
    return r.json();
  }
  try {
    const [
      visibility, audit, llmsStatus, robotsStatus, siteInfo,
      botTraffic, schemaStatus, recommendations, topPages,
    ] = await Promise.all([
      wp('POST', '/llm-analytics/v1/visibility-score/calculate', {}),
      wp('POST', '/llm-analytics/v1/agent-audit/run', {}),
      wp('GET', '/wp-abilities/v1/abilities/llmagnet/get-llms-txt-status/run'),
      wp('GET', '/wp-abilities/v1/abilities/llmagnet/get-robots-txt-status/run'),
      wp('GET', '/wp-abilities/v1/abilities/llmagnet/get-site-info/run'),
      wp('GET', '/wp-abilities/v1/abilities/llmagnet/get-bot-traffic/run'),
      wp('GET', '/wp-abilities/v1/abilities/llmagnet/get-schema-status/run'),
      wp('GET', '/wp-abilities/v1/abilities/llmagnet/get-recommendations/run'),
      wp('GET', '/wp-abilities/v1/abilities/llmagnet/get-top-pages/run'),
    ]);
    res.setHeader('Cache-Control', 's-maxage=600, stale-while-revalidate=1200');
    return res.status(200).json({
      generated_at: new Date().toISOString(),
      visibility: visibility?.score_data ?? visibility,
      audit: {
        score: audit?.score,
        agent_ready: audit?.agent_ready,
        counts: audit?.counts,
        flag_checks: audit?.flag_checks,
        domains: audit?.domains,
      },
      llms_txt: llmsStatus?.data ?? llmsStatus,
      robots: robotsStatus?.data ?? robotsStatus,
      site: siteInfo?.data ?? siteInfo,
      bots: botTraffic?.data ?? botTraffic,
      schema: schemaStatus?.data ?? schemaStatus,
      recommendations: recommendations?.data ?? recommendations,
      top_pages: topPages?.data ?? topPages,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || String(err) });
  }
}

// ---------------------------------------------------------------------------
// MOTOR DE IDEAS — endpoints para el GPT de Xavi (GPT Actions)
//
// El cerebro vive en el GPT de Xavi: la inferencia la paga su suscripción de
// ChatGPT, así que esto NO llama a ninguna API de pago ni genera coste.
// Aquí solo servimos el catálogo REAL de Supabase para que el GPT deje de
// inventarse shows y trabaje con lo que Eventos Barcelona puede producir.
//
// Rutas limpias vía rewrites en vercel.json (no suman función, siguen siendo
// este mismo handler, que el plan Hobby está a 12/12):
//   GET /api/gpt/catalogo -> action=gpt-catalogo
//   GET /api/gpt/show     -> action=gpt-show
//
// Auth: bearer token en GPT_ACTION_TOKEN. Aquí sí tiene sentido, porque el
// token vive en la config del GPT y no en una página pública.
// ---------------------------------------------------------------------------

function ideasSbHeaders(env) {
  return { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` };
}

async function ideasSbGet(env, path) {
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, { headers: ideasSbHeaders(env) });
  if (!r.ok) throw new Error(`Supabase GET ${path.split('?')[0]}: ${await r.text()}`);
  return r.json();
}

// Comparación en tiempo constante para no filtrar el token carácter a carácter.
function tokenValido(recibido, esperado) {
  if (!recibido || !esperado || recibido.length !== esperado.length) return false;
  let diff = 0;
  for (let i = 0; i < recibido.length; i++) diff |= recibido.charCodeAt(i) ^ esperado.charCodeAt(i);
  return diff === 0;
}

function gptAuthOk(req, env) {
  if (!env.GPT_TOKEN) return { ok: false, code: 500, error: 'Falta GPT_ACTION_TOKEN en el servidor' };
  const raw = req.headers && (req.headers.authorization || req.headers.Authorization);
  const bearer = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '').trim() : '';
  if (!tokenValido(bearer, env.GPT_TOKEN)) return { ok: false, code: 401, error: 'Token inválido' };
  return { ok: true };
}

// ---------- referencias (CRUD que usa Xavi desde el tab Ideas) ----------

// El handler hace `return fn(...)` sin await, así que un throw asíncrono se
// escapa de su try/catch y Vercel lo convierte en un crash sin cuerpo. Las
// acciones del motor de ideas capturan aquí para devolver JSON legible.
async function listReferencias(req, res, env) {
  try {
    // Devolvemos también el estado de la conexión con el GPT para que el tab
    // pueda decir si está listo sin exponer el token al browser.
    // El radar vive en Supabase, no en un fichero: `data/` está en .gitignore,
    // así que un JSON ahí nunca llegaría a producción. Y así refrescarlo no
    // obliga a redesplegar.
    const [rows, activos, radar] = await Promise.all([
      ideasSbGet(env, 'referencias?select=*&order=created_at.asc'),
      ideasSbGet(env, 'shows?status=eq.active&select=id'),
      ideasSbGet(env, 'ideas_sesiones?brief->>tipo=eq.radar-sector&select=resultado,created_at&order=created_at.desc&limit=1')
    ]);
    return res.status(200).json({
      items: rows,
      gpt: { token_configurado: !!env.GPT_TOKEN, shows_activos: activos.length },
      radar: radar[0] ? radar[0].resultado : null
    });
  } catch (err) {
    const falta = /Could not find the table/i.test(err.message);
    return res.status(500).json({
      error: falta ? 'Falta la tabla `referencias`: aplica supabase/migrations/20260816_referencias_ideas.sql' : err.message
    });
  }
}

async function saveReferencia(req, res, env) {
  const b = req.body || {};
  const nombre = (b.nombre || '').trim();
  const url = (b.url || '').trim();
  if (!nombre || !url) return res.status(400).json({ error: 'nombre y url son obligatorios' });
  if (!/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'La url tiene que empezar por http:// o https://' });

  const row = {
    nombre,
    url,
    tipo: (b.tipo || 'web').trim(),
    notas: (b.notas || '').trim() || null,
    tags: Array.isArray(b.tags) ? b.tags.filter(Boolean) : [],
    activa: b.activa !== false
  };

  const isEdit = b.id && UUID_RE.test(b.id);
  const endpoint = isEdit
    ? `${env.SUPABASE_URL}/rest/v1/referencias?id=eq.${encodeURIComponent(b.id)}`
    : `${env.SUPABASE_URL}/rest/v1/referencias`;
  if (isEdit) row.updated_at = new Date().toISOString();

  const r = await fetch(endpoint, {
    method: isEdit ? 'PATCH' : 'POST',
    headers: { ...ideasSbHeaders(env), 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify(row)
  });
  if (!r.ok) return res.status(500).json({ error: await r.text() });
  const saved = await r.json();
  return res.status(200).json({ ok: true, referencia: saved[0] || null });
}

// Publica un informe de radar. Lo llama scripts/radar-publicar.js desde local,
// que es donde hay salida a internet para leer los sitemaps.
async function saveRadar(req, res, env) {
  const resultado = req.body && req.body.resultado;
  if (!resultado || typeof resultado !== 'object') {
    return res.status(400).json({ error: 'Falta el objeto `resultado`' });
  }
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/ideas_sesiones`, {
    method: 'POST',
    headers: { ...ideasSbHeaders(env), 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify({ brief: { tipo: 'radar-sector' }, resultado, modelo: 'claude-code-local' })
  });
  if (!r.ok) return res.status(500).json({ error: await r.text() });
  const saved = await r.json();
  return res.status(200).json({ ok: true, id: saved[0] && saved[0].id });
}

async function deleteReferencia(req, res, env) {
  const id = (req.body && req.body.id) || '';
  if (!UUID_RE.test(id)) return res.status(400).json({ error: 'id inválido' });
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/referencias?id=eq.${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: ideasSbHeaders(env)
  });
  if (!r.ok) return res.status(500).json({ error: await r.text() });
  return res.status(200).json({ ok: true });
}

// ---------- catálogo para el GPT ----------

function nombreArtista(a) {
  return a ? (a.nombre_artistico || a.nombre) : null;
}

// Sin esto "laser" no encuentra "Show Láser", y el catálogo está lleno de
// acentos (Aéreas, Acróbatas, Dúo). El GPT escribe sin acentos la mitad de las
// veces, así que normalizamos los dos lados.
function sinAcentos(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

function artistasDeShow(s) {
  return uniq((Array.isArray(s.show_artistas) ? s.show_artistas : []).map(sa => nombreArtista(sa && sa.artista)));
}

// Ficha mínima. Las Actions meten la respuesta entera en el contexto del GPT,
// así que por defecto va sin descripciones: 250 shows compactos ocupan poco y
// el GPT los ve TODOS. Si necesita detalle de alguno, tira de /api/gpt/show.
function showCompacto(s) {
  return {
    id: s.id,
    nombre: s.name,
    categoria: s.category || null,
    subcategoria: s.subcategory || null,
    artistas: artistasDeShow(s)
  };
}

async function gptCatalogo(req, res, env) {
  const auth = gptAuthOk(req, env);
  if (!auth.ok) return res.status(auth.code).json({ error: auth.error });

  try {
    const showCols = 'id,name,category,subcategory,description,status,show_artistas(artista:artista_id(nombre,nombre_artistico))';
    const [shows, referencias] = await Promise.all([
      ideasSbGet(env, `shows?status=eq.active&select=${showCols}&order=category,name`),
      ideasSbGet(env, 'referencias?activa=is.true&select=nombre,url,notas,tags&order=created_at.asc')
    ]);

    const q = sinAcentos((req.query.q || '').trim());
    const categoria = sinAcentos((req.query.categoria || '').trim());
    const conDescripcion = String(req.query.incluir_descripciones || '') === 'true';

    let filtrados = shows;
    if (categoria) {
      filtrados = filtrados.filter(s => sinAcentos(s.category) === categoria);
    }
    if (q) {
      // Filtro amplio a propósito: es mejor que al GPT le sobren shows a que le
      // falten. La selección fina la hace él, que para eso ve la lista entera.
      filtrados = filtrados.filter(s => sinAcentos([s.name, s.category, s.subcategory, s.description]
        .filter(Boolean).join(' ')).includes(q));
    }

    const items = filtrados.map(s => {
      const base = showCompacto(s);
      if (conDescripcion && s.description) base.descripcion = s.description.replace(/\s+/g, ' ').trim().slice(0, 300);
      return base;
    });

    return res.status(200).json({
      total_catalogo: shows.length,
      devueltos: items.length,
      categorias: uniq(shows.map(s => s.category)).sort(),
      shows: items,
      referencias: referencias.map(r => ({ nombre: r.nombre, url: r.url, notas: r.notas, tags: r.tags })),
      instrucciones: 'Estos son los unicos shows que Eventos Barcelona puede producir directamente. Usa el id exacto al citarlos. Si el concepto necesita algo que no esta en esta lista, dilo como "a producir a medida" y no lo presentes como show existente.'
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

async function gptShow(req, res, env) {
  const auth = gptAuthOk(req, env);
  if (!auth.ok) return res.status(auth.code).json({ error: auth.error });

  const ids = String(req.query.ids || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 12);
  if (!ids.length) return res.status(400).json({ error: 'Pasa al menos un id en ?ids=' });

  try {
    const cols = 'id,name,category,subcategory,description,base_price,price_note,video_url,image_url,'
      + 'show_artistas(artista:artista_id(nombre,nombre_artistico,compania,ciudad,bio_show))';
    const lista = ids.map(encodeURIComponent).join(',');
    const shows = await ideasSbGet(env, `shows?id=in.(${lista})&select=${cols}`);

    const encontrados = shows.map(s => ({
      id: s.id,
      nombre: s.name,
      categoria: s.category || null,
      subcategoria: s.subcategory || null,
      descripcion: s.description || null,
      precio_base: s.base_price || null,
      nota_precio: s.price_note || null,
      video: s.video_url || null,
      imagen: s.image_url || null,
      url_ficha: adminUrlShow(env, s.id),
      artistas: (Array.isArray(s.show_artistas) ? s.show_artistas : [])
        .map(sa => sa && sa.artista)
        .filter(Boolean)
        .map(a => ({ nombre: nombreArtista(a), compania: a.compania || null, ciudad: a.ciudad || null, bio: a.bio_show || null }))
    }));

    // Devolvemos los que no existen para que el GPT sepa que se los inventó.
    const noExisten = ids.filter(id => !shows.some(s => s.id === id));
    return res.status(200).json({ shows: encontrados, no_encontrados: noExisten });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();

  // Trim defensivo: las env vars de Vercel a veces vienen con \n al final
  // (bug Xavi QA 2026-05-28: las URLs de imágenes quedaban con "\n" en
  // medio, ej. https://...supabase.co\n/storage/... → 404 en el browser).
  const trim = (v) => (typeof v === 'string' ? v.trim() : v);
  const env = {
    SUPABASE_URL: trim(process.env.SUPABASE_URL),
    SUPABASE_KEY: trim(process.env.SUPABASE_SERVICE_KEY),
    GHL_TOKEN: trim(process.env.GHL_API_KEY),
    GHL_LOC: trim(process.env.GHL_LOCATION_ID),
    GHL_PIPELINE_CLIENTES: trim(process.env.GHL_PIPELINE_CLIENTES),
    GPT_TOKEN: trim(process.env.GPT_ACTION_TOKEN)
  };
  const action = (req.query.action || '').trim();
  // El clic de la newsletter redirige siempre, aunque falle todo lo demás.
  if (action === 'clic') return clic(req, res, env);
  if (!env.SUPABASE_URL || !env.SUPABASE_KEY) {
    return res.status(500).json({ error: 'Supabase not configured' });
  }

  // Dashboard de resultados (/dashboard y su cron): van aquí porque el plan Hobby de Vercel no
  // admite más de 12 funciones. Cada una comprueba su acceso (ver lib/dashboard/handlers.js).
  if (req.method === 'GET' && action === 'dashboard') return paginaDashboard(req, res);
  if (req.method === 'GET' && action === 'dashboard-cron') return generarDashboard(req, res);
  if (!ACCIONES_SIN_SESION.has(action) && !(await esEquipo(req))) return noAutorizado(res);

  try {
    if (req.method === 'GET') {
      if (action === 'list-artistas') return listArtistas(req, res, env);
      if (action === 'list-proposals') return listProposals(req, res, env);
      if (action === 'proposal-views') return proposalViews(req, res, env);
      if (action === 'ghl-lost-proposals') return ghlLostProposals(req, res, env);
      if (action === 'leads-evolucion') return leadsEvolucion(req, res, env);
      if (action === 'leads-cron') return leadsCron(req, res, env);
      if (action === 'get-artista-detail') return getArtistaDetail(req, res, env);
      if (action === 'shows-pending') return showsPending(req, res, env);
      if (action === 'search-ghl-artistas') return searchGhlArtistas(req, res, env);
      if (action === 'geo-metrics') return geoMetrics(req, res, env);
      if (action === 'linkedin-metricas') return linkedinMetricas(req, res, env);
      if (action === 'newsletter-mapa') return newsletterMapa(req, res, env);
      if (action === 'list-referencias') return listReferencias(req, res, env);
      if (action === 'docs-list') return docsList(req, res, env);
      if (action === 'doc') return servirDoc(req, res, env);
      if (action === 'gpt-catalogo') return gptCatalogo(req, res, env);
      if (action === 'gpt-show') return gptShow(req, res, env);
      if (action === 'list-banco') return listBanco(req, res, env);
      if (action === 'dashboard-gsc') return consultaGsc(req, res);
    }
    if (req.method === 'POST') {
      if (action === 'link-show-to-artista') return linkShowToArtista(req, res, env);
      if (action === 'set-proposal-outcome') return setProposalOutcome(req, res, env);
      if (action === 'set-show-artistas') return setShowArtistas(req, res, env);
      if (action === 'review-show') return reviewShow(req, res, env);
      if (action === 'edit-show') return editShow(req, res, env);
      if (action === 'add-show') return addShow(req, res, env);
      if (action === 'delete-show') return deleteShow(req, res, env);
      if (action === 'upload-show-image') return uploadShowImage(req, res, env);
      if (action === 'upload-banco-image') return uploadBancoImage(req, res, env);
      if (action === 'delete-banco-image') return deleteBancoImage(req, res, env);
      if (action === 'upload-artista-photo') return uploadArtistaPhoto(req, res, env);
      if (action === 'set-show-images') return setShowImages(req, res, env);
      if (action === 'toggle-favorite') return toggleFavorite(req, res, env);
      if (action === 'add-artista') return addArtista(req, res, env);
      if (action === 'edit-artista') return editArtista(req, res, env);
      if (action === 'review-artista') return reviewArtista(req, res, env);
      if (action === 'delete-artista') return deleteArtista(req, res, env);
      if (action === 'create-show-from-artista') return createShowFromArtista(req, res, env);
      if (action === 'import-artista-from-ghl') return importArtistaFromGhl(req, res, env);
      if (action === 'delete-proposal') return deleteProposal(req, res, env);
      if (action === 'delete-proposals') return deleteProposals(req, res, env);
      if (action === 'duplicate-proposal') return duplicateProposal(req, res, env);
      if (action === 'ensure-proposal-for-lead') return ensureProposalForLead(req, res, env);
      if (action === 'init-opp-proposal') return initOppProposal(req, res, env);
      if (action === 'save-referencia') return saveReferencia(req, res, env);
      if (action === 'delete-referencia') return deleteReferencia(req, res, env);
      if (action === 'save-radar') return saveRadar(req, res, env);
      if (action === 'linkedin-push') return linkedinPush(req, res, env);
    }
    return res.status(400).json({
      error: 'Unknown action',
      hint: 'GET list-artistas|list-proposals|proposal-views|ghl-lost-proposals|get-artista-detail|shows-pending|list-banco | POST link-show-to-artista|set-show-artistas|review-show|edit-show|add-show|delete-show|upload-show-image|upload-banco-image|delete-banco-image|upload-artista-photo|set-show-images|toggle-favorite|add-artista|edit-artista|delete-artista|create-show-from-artista|delete-proposal|delete-proposals|duplicate-proposal|set-proposal-outcome|ensure-proposal-for-lead|init-opp-proposal'
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
