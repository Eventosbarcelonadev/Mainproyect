import { completarUtm } from '../lib/origen-trafico.js';
import { upsertContacto, notaTelefono } from '../lib/ghl-contacto.js';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const API = 'https://services.leadconnectorhq.com';
  const TOKEN = process.env.GHL_API_KEY;
  const LOC = process.env.GHL_LOCATION_ID;
  const PIPELINE = process.env.GHL_PIPELINE_CLIENTES;
  const STAGE = process.env.GHL_STAGE_NEW_LEAD;
  const WORKFLOW_NOTIFY = process.env.GHL_WORKFLOW_NOTIFY_EXISTING_LEAD;
  const HEADERS = {
    'Authorization': `Bearer ${TOKEN}`,
    'Version': '2021-07-28',
    'Content-Type': 'application/json'
  };

  const triggerNotifyXavi = async (contactId) => {
    if (!WORKFLOW_NOTIFY || !contactId) return;
    try {
      await fetch(`${API}/contacts/${contactId}/workflow/${WORKFLOW_NOTIFY}`, { method: 'POST', headers: HEADERS });
    } catch (e) { console.error('Notify Xavi workflow error:', e.message); }
  };

  // De pageUrl/formName a slug corto legible (ej. "/danza/flamenco/" → "flamenco").
  // Igual que en lead-cliente/artista: Xavi necesita saber de qué página vino el
  // lead sin tener que preguntar al cliente. Antes (Elementor) lo veía por formName.
  const extractPageSlug = (pageUrl) => {
    if (!pageUrl) return '';
    // Si ya es un slug directo (sin protocolo, ej. "jazz-barcelona" del hidden
    // field origen_pagina), lo devolvemos limpio.
    if (!/^https?:\/\//i.test(pageUrl)) {
      return String(pageUrl).trim().replace(/^\/+|\/+$/g, '').split('/').filter(Boolean).pop() || '';
    }
    try {
      const u = new URL(pageUrl);
      // Solo páginas de la web: con un referrer externo (buscador, IA, correo)
      // el path no es una página de EB ("/search" de Bing acababa en pagina:search).
      if (!/(^|\.)eventosbarcelona\.com$/i.test(u.hostname)) return '';
      const last = u.pathname.replace(/^\/+|\/+$/g, '').split('/').filter(s => s && s !== 'en' && s !== 'es').pop();
      return last || '';
    } catch { return ''; }
  };
  // Campos utm_* y landing_page del contacto desde el `origen` que manda
  // eb-form.js. Sin UTM, utm_source/utm_medium se deducen del referrer o del
  // click id (lib/origen-trafico.js). landing_page llega como path de la web.
  const buildUtmCustomFields = (raw) => {
    if (!raw || typeof raw !== 'object') return [];
    const origen = completarUtm({
      utm_source: raw.utm_source, utm_medium: raw.utm_medium, utm_campaign: raw.utm_campaign,
      utm_term: raw.utm_term, utm_content: raw.utm_content, ref: raw.ref, click: raw.click
    });
    const fields = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content']
      .filter(k => origen[k]).map(k => ({ key: k, field_value: String(origen[k]).slice(0, 200) }));
    const landing = String(raw.landing_page || '');
    if (landing.charAt(0) === '/') fields.push({ key: 'landing_page', field_value: ('https://eventosbarcelona.com' + landing).slice(0, 500) });
    return fields;
  };
  const postContactNote = async (contactId, body) => {
    if (!contactId || !body) return;
    try {
      await fetch(`${API}/contacts/${contactId}/notes`, {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify({ body })
      });
    } catch (e) { console.error('Note post error:', e.message); }
  };
  const addContactTag = async (contactId, tag) => {
    if (!contactId || !tag) return;
    try {
      await fetch(`${API}/contacts/${contactId}/tags`, {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify({ tags: [tag] })
      });
    } catch (e) { console.error('Tag add error:', e.message); }
  };

  try {
    const raw = req.body;
    console.log('Webhook received:', JSON.stringify(raw));

    // Parse fields from various Elementor formats
    let fields = {};

    // Elementor form-urlencoded: Vercel may flatten "form_fields[field_1]" as a string key
    // or parse it as nested object depending on content-type
    if (raw.form_fields && typeof raw.form_fields === 'object') {
      fields = raw.form_fields;
    } else {
      // Check for flattened keys like "form_fields[field_1]"
      const flatKeys = Object.keys(raw).filter(k => k.startsWith('form_fields['));
      if (flatKeys.length > 0) {
        flatKeys.forEach(k => {
          const match = k.match(/form_fields\[(.+)\]/);
          if (match) fields[match[1]] = raw[k];
        });
      } else if (Array.isArray(raw.fields)) {
        raw.fields.forEach(f => { fields[f.id] = f.value; });
      } else if (raw.fields && typeof raw.fields === 'object') {
        fields = raw.fields;
      } else {
        fields = raw;
      }
    }

    console.log('Parsed fields:', JSON.stringify(fields));

    // Map fields — Elementor uses field IDs from the form builder
    // The contact form has: Elemento #1 through #6 + "ciudad"
    // Typical order: nombre, empresa/email, correo/telefono, telefono/fecha, mensaje, etc.
    // We also check by common field names and labels
    const allValues = Object.values(fields);
    const allKeys = Object.keys(fields);

    // Campos con nombre propio que manda eb-form.js (formulario corto de la web):
    // fecha, lugar e invitados del evento (paso 1, 20-nov-2026) y el show pedido
    // desde una ficha (snippet WP EB-PEDIR-SHOW). Se leen aquí y se sacan de la
    // detección por patrón de abajo: un "150" o un "Hotel Arts" acabarían si no
    // como empresa o nombre.
    // origen_pagina también va fuera: es un slug (se lee más abajo) y, sin
    // excluirlo, acababa como companyName del contacto.
    const EB_EVENT_KEYS = ['fecha_evento', 'fecha_evento_iso', 'ciudad_evento', 'numero_asistentes', 'show_solicitado', 'origen_pagina'];
    const str = (v) => (v == null ? '' : String(v)).trim();
    const fechaEventoTxt = str(fields.fecha_evento);
    const fechaIsoRaw = str(fields.fecha_evento_iso) || fechaEventoTxt;
    const fechaEventoIso = /^\d{4}-\d{2}-\d{2}$/.test(fechaIsoRaw) && !isNaN(Date.parse(fechaIsoRaw + 'T00:00:00Z')) ? fechaIsoRaw : '';
    const ciudadEvento = str(fields.ciudad_evento);
    const asistentesTxt = str(fields.numero_asistentes);
    const asistentesMatch = asistentesTxt.match(/\d[\d.\s]*/);
    const numeroAsistentes = asistentesMatch ? (parseInt(asistentesMatch[0].replace(/[.\s]/g, ''), 10) || 0) : 0;
    const showSolicitado = str(fields.show_solicitado);

    // Smart field detection: find email by pattern
    let emailValue = '';
    let otherFields = {};
    for (const [key, val] of Object.entries(fields)) {
      if (EB_EVENT_KEYS.includes(key)) continue;
      const v = String(val || '');
      if (!emailValue && v.includes('@') && v.includes('.')) {
        emailValue = v;
      } else {
        otherFields[key] = v;
      }
    }

    // Smart phone detection: find phone by pattern (starts with + or 6/7/9, mostly digits)
    let phoneValue = '';
    for (const [key, val] of Object.entries(otherFields)) {
      const v = String(val || '').replace(/\s/g, '');
      if (!phoneValue && /^(\+?\d{7,15})$/.test(v)) {
        phoneValue = val;
        delete otherFields[key];
        break;
      }
    }

    // The remaining fields: first is likely nombre, then empresa, then mensaje (longest)
    const remaining = Object.entries(otherFields);
    let nombre = '';
    let empresa = '';
    let mensaje = '';
    let fecha = fechaEventoTxt;

    for (const [key, val] of remaining) {
      const v = String(val || '');
      const k = key.toLowerCase();

      // Check by key name first
      if (k.includes('nombre') || k.includes('name') || k === 'field_1') {
        nombre = v;
      } else if (k.includes('empresa') || k.includes('company') || k === 'field_2') {
        empresa = v;
      } else if (k.includes('email') || k.includes('correo')) {
        if (!emailValue) emailValue = v;
      } else if (k.includes('telefono') || k.includes('phone') || k.includes('tel')) {
        if (!phoneValue) phoneValue = v;
      } else if (k.includes('mensaje') || k.includes('message') || k.includes('comentario')) {
        mensaje = v;
      } else if (k.includes('fecha') || k.includes('date')) {
        fecha = v;
      } else if (k === 'ciudad' || k.includes('city')) {
        // skip ciudad for now
      } else if (v.length > 50) {
        // Long text is probably the message
        mensaje = v;
      } else if (!nombre) {
        nombre = v;
      } else if (!empresa) {
        empresa = v;
      }
    }

    // Also try explicit field mapping for the "Escríbenos" form
    // Fields: Nombre, Empresa, Correo email, Teléfono, Mensaje
    if (!nombre) nombre = fields.field_1 || '';
    if (!empresa) empresa = fields.field_2 || '';
    if (!emailValue) emailValue = fields.field_3 || '';
    if (!phoneValue) phoneValue = fields.field_4 || '';
    // mensaje: aceptar también el campo directo "mensaje" que manda eb-form.js
    // (mini-form de /contacto/) además de los field_5/field_6 de Elementor.
    if (!mensaje) mensaje = fields.mensaje || fields.field_5 || fields.field_6 || '';

    const formName = raw.form_name || raw.form_id || raw['form_name'] || 'elementor-form';
    // origen_pagina viene del hidden field que WP inyecta a partir del ?from=
    // (CTAs de cada página linkean con ?from=<slug>; JS en /contacto/ lo copia
    // al form Elementor). Tiene prioridad sobre page_url porque page_url casi
    // siempre es "/contacto/" — no la página de la que vino el cliente.
    const originFromField = (fields.origen_pagina || fields['origen_pagina'] || '').toString().trim();
    const pageUrl = originFromField
      || raw.page_url
      || raw.referrer
      || raw['referrer']
      || '';

    console.log('Mapped:', { nombre, empresa, emailValue, phoneValue, mensaje, fecha, formName });

    // Only proceed if we have at least an email or phone
    if (!emailValue && !phoneValue) {
      console.log('No email or phone found, skipping GHL');
      return res.status(200).json({ success: true, skipped: true });
    }

    const lang = (raw.lang === 'en') ? 'en' : 'es';

    // Detectar si el submit viene del mini-form de inscripción (artistas/proveedores)
    // de /unete-al-equipo/. En ese caso NO crear opp en pipeline Clientes ni asumir
    // contact_type=Cliente — el form-artistas.html completo creará la opp correcta
    // (Artistas o Proveedores) al terminar.
    //
    // Importante: regex restringida. Antes incluía "artist|proveedor" lo cual
    // matcheaba falsamente con páginas como /artistas-y-espectaculos/ y dejaba
    // a clientes legítimos sin contact_type=Cliente. Ahora solo matchea las
    // páginas de inscripción reales y los form_name explícitos del eb-form.js.
    const isInscripcion =
      /unete-al-equipo|join-our-team/i.test(pageUrl) ||
      /^(artista|proveedor)-web$/i.test(formName);

    // Spec Ramiro 2026-05-08: solo 3 tags válidos (new_lead/new_artist/new_supplier).
    // El estado "incompleto" se infiere de que los custom fields del opportunity
    // estén vacíos — no se etiqueta con tag.
    const pageSlug = extractPageSlug(pageUrl);
    const sourceSuffix = pageSlug || formName;
    const sourceLabel = sourceSuffix ? `Web Elementor · ${sourceSuffix}` : 'Web Elementor';
    const tags = isInscripcion ? [`lang:${lang}`] : ['new_lead', `lang:${lang}`];
    if (pageSlug) tags.push(`pagina:${pageSlug}`);

    // 1. Create/update contact in GHL
    const contactBody = {
      locationId: LOC,
      firstName: nombre,
      email: emailValue,
      phone: phoneValue,
      companyName: empresa,
      tags: tags,
      source: sourceLabel,
      customFields: [
        { key: 'contact_idioma', field_value: lang === 'en' ? 'English' : 'Español' },
        // contact_type y contact_score se setean en el flow correspondiente
        // (lead-cliente.js para Cliente, lead-artista.js para Artista/Proveedor).
        // En este webhook genérico solo los rellenamos cuando sabemos que es Cliente.
        ...(isInscripcion ? [] : [
          { key: 'contact_type', field_value: 'Cliente' },
          { key: 'contact_score', field_value: 'COLD' },
          ...buildUtmCustomFields(raw.origen)
        ])
      ]
    };

    const { data: contactData, telefonoRechazado } = await upsertContacto({ api: API, headers: HEADERS, body: contactBody });
    console.log('GHL contact response:', JSON.stringify(contactData));

    if (!contactData.contact?.id) {
      console.error('Failed to create contact:', JSON.stringify(contactData));
      // Return 200 anyway so Elementor shows success to the user
      return res.status(200).json({ success: false, error: 'contact creation failed' });
    }

    const contactId = contactData.contact.id;
    if (telefonoRechazado) await postContactNote(contactId, notaTelefono(telefonoRechazado));
    const isExistingContact = !(contactData.new === true || contactData.isNew === true);

    // Spec: si contacto ya existía, notificar a Xavi (workflow GHL)
    if (isExistingContact) await triggerNotifyXavi(contactId);

    // Guardrail: si el contacto ya existía y NO es inscripción, forzar PUT
    // explícito de contact_type=Cliente. GHL upsert a veces no propaga
    // customFields cuando el contacto ya tenía otro valor (caso: lead que
    // primero entró como Artista y luego vuelve por /contacto/).
    if (isExistingContact && !isInscripcion) {
      try {
        await fetch(`${API}/contacts/${contactId}`, {
          method: 'PUT',
          headers: HEADERS,
          body: JSON.stringify({
            source: sourceLabel,
            customFields: [
              { key: 'contact_type', field_value: 'Cliente' }
            ]
          })
        });
      } catch (e) { console.error('Force PUT contact_type error:', e.message); }
    }

    // Tag pagina:<slug> + nota timeline con la URL completa para que Xavi
    // vea exactamente de qué página vino el lead (replica el comportamiento
    // histórico cuando formName ya lo identificaba).
    if (pageSlug) await addContactTag(contactId, `pagina:${pageSlug}`);
    if (pageUrl || formName) {
      const noteLines = ['📍 Origen del lead'];
      if (pageUrl) noteLines.push(`Página: ${pageUrl}`);
      if (formName) noteLines.push(`Form: ${formName}`);
      const o = raw.origen && typeof raw.origen === 'object' ? raw.origen : null;
      if (o && String(o.landing_page || '').charAt(0) === '/') noteLines.push(`Landing: https://eventosbarcelona.com${o.landing_page}`);
      if (o && o.ref) noteLines.push(`Llegó desde: ${o.ref === '(none)' ? 'sin referrer (directo)' : o.ref}`);
      if (o && o.click) noteLines.push(`Anuncio: ${o.click}`);
      const fuente = o ? completarUtm(o) : null;
      if (fuente && fuente.utm_source) noteLines.push(`Fuente: ${fuente.utm_source} / ${fuente.utm_medium || '-'}${fuente.utm_deducido ? ' (deducida)' : ''}`);
      if (mensaje) noteLines.push(`Mensaje del cliente: ${mensaje}`);
      if (showSolicitado) noteLines.push(`Show solicitado: ${showSolicitado}`);
      if (fechaEventoTxt) noteLines.push(`Fecha del evento: ${fechaEventoTxt}`);
      if (ciudadEvento) noteLines.push(`Lugar o ciudad: ${ciudadEvento}`);
      if (asistentesTxt) noteLines.push(`Nº de invitados: ${asistentesTxt}`);
      await postContactNote(contactId, noteLines.join('\n'));
    }

    // 2. Create opportunity en pipeline Clientes — solo si NO es inscripción
    // (los flows de artistas/proveedores crean su propia opp en su pipeline).
    // Nombre: "{nombre} - {teléfono}" (Ramiro 2026-05-08).
    // Los custom fields del opportunity quedan vacíos en este mini-form;
    // se rellenan cuando el lead completa el formulario inteligente
    // (lead-cliente.js localiza esta opp por contact y la actualiza).
    let oppData = {};
    if (!isInscripcion) {
      const oppName = nombre
        ? `${nombre}${phoneValue ? ' - ' + phoneValue : (emailValue ? ' - ' + emailValue : '')}`
        : (empresa || emailValue || phoneValue || 'Lead');
      // Propagar el mensaje del cliente como comentarios_adicionales del opp.
      // Así Xavi lo ve directo en el opportunity sin tener que abrir la nota
      // del contacto. Si después llenan el form inteligente, lead-cliente.js
      // sobreescribe con el mensaje extendido del wizard.
      const oppCustomFields = [];
      // Lo que no cabe en su campo (fecha sin día, "150-200" invitados) va
      // también en comentarios_adicionales, además de la nota del contacto.
      // El show va en su campo de oportunidad show_solicitado (creado por Rami el
      // 22-nov-2026) y también en el mensaje ("Me interesa: …", eb-form.js lo
      // garantiza); si no estuviera en el mensaje, se añade aquí.
      const extra = [];
      if (showSolicitado && !mensaje.toLowerCase().includes(showSolicitado.toLowerCase())) {
        extra.push(`Show solicitado: ${showSolicitado}`);
      }
      if (fechaEventoTxt && !fechaEventoIso) extra.push(`Fecha del evento: ${fechaEventoTxt}`);
      if (asistentesTxt && String(numeroAsistentes) !== asistentesTxt) extra.push(`Nº de invitados: ${asistentesTxt}`);
      const comentarios = [mensaje, extra.join('\n')].filter(Boolean).join('\n\n');
      if (comentarios) oppCustomFields.push({ key: 'comentarios_adicionales', field_value: comentarios });
      // Custom fields de oportunidad que ya existen en GHL (spec 12-may-2026),
      // los mismos que rellena lead-cliente.js en el formulario completo.
      if (fechaEventoIso) oppCustomFields.push({ key: 'fecha_evento', field_value: fechaEventoIso });
      if (numeroAsistentes) oppCustomFields.push({ key: 'numero_asistentes', field_value: numeroAsistentes });
      if (ciudadEvento) oppCustomFields.push({ key: 'ciudad_evento', field_value: ciudadEvento });
      if (showSolicitado) oppCustomFields.push({ key: 'show_solicitado', field_value: showSolicitado });
      const oppBody = {
        locationId: LOC,
        pipelineId: PIPELINE,
        pipelineStageId: STAGE,
        contactId: contactId,
        name: oppName,
        status: 'open',
        monetaryValue: 0,
        source: sourceLabel,
        customFields: oppCustomFields
      };

      const oppRes = await fetch(`${API}/opportunities/`, {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify(oppBody)
      });
      oppData = await oppRes.json();
    }

    // 3. Holded sync (non-blocking)
    try {
      const holdedBody = {
        name: empresa || nombre || '',
        email: emailValue,
        phone: phoneValue,
        type: 'client',
        tags: [],
        notes: [
          mensaje ? `Mensaje: ${mensaje}` : '',
          fecha ? `Fecha: ${fecha}` : '',
          ciudadEvento ? `Lugar: ${ciudadEvento}` : '',
          asistentesTxt ? `Invitados: ${asistentesTxt}` : '',
          showSolicitado ? `Show: ${showSolicitado}` : '',
          pageUrl ? `Página: ${pageUrl}` : ''
        ].filter(Boolean).join('\n')
      };

      await fetch('https://api.holded.com/api/invoicing/v1/contacts', {
        method: 'POST',
        headers: { 'key': process.env.HOLDED_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify(holdedBody)
      });
    } catch (holdedErr) {
      console.error('Holded sync error:', holdedErr.message);
    }

    // Always return 200 so Elementor shows success message
    return res.status(200).json({
      success: true,
      contactId: contactId,
      opportunityId: oppData.opportunity?.id || null
    });

  } catch (err) {
    console.error('Webhook Elementor error:', err.message);
    // Return 200 anyway so user sees success in the form
    return res.status(200).json({ success: false, error: err.message });
  }
}
