// Fuente y medio de un lead que llega sin UTM, como los deduce GA4: por la web
// de la que llegó la visita (referrer) y por el click id de los anuncios.
// Casi todo el tráfico de la web es orgánico, de IA o directo y no trae UTM,
// así que sin esto utm_source/utm_medium quedaban vacíos en GHL.
//
// `ref` es el host de la web de origen ("www.google.com"), "(none)" si la visita
// llegó sin referrer (directo, app, correo de escritorio) o "" si no se sabe.
// `click` es el nombre del parámetro de anuncios que traía la URL ("gclid"...).

const CLICK_IDS = {
  gclid: ['google', 'cpc'],
  gbraid: ['google', 'cpc'],
  wbraid: ['google', 'cpc'],
  msclkid: ['bing', 'cpc'],
  ttclid: ['tiktok', 'cpc'],
  // fbclid y li_fat_id también los ponen los enlaces orgánicos de esas redes
  fbclid: ['facebook', 'social'],
  li_fat_id: ['linkedin', 'social']
};

// Orden importante: gemini.google.com es IA antes que buscador.
const REGLAS = [
  [/(^|\.)(chatgpt\.com|chat\.openai\.com|openai\.com)$/, 'chatgpt.com', 'ai'],
  [/(^|\.)perplexity\.ai$/, 'perplexity', 'ai'],
  [/(^|\.)claude\.ai$/, 'claude.ai', 'ai'],
  [/(^|\.)(gemini|bard)\.google\.com$/, 'gemini', 'ai'],
  [/(^|\.)copilot\.microsoft\.com$/, 'copilot', 'ai'],
  [/(^|\.)deepseek\.com$/, 'deepseek', 'ai'],
  [/(^|\.)meta\.ai$/, 'meta.ai', 'ai'],
  [/(^|\.)(mail\.google\.com|com\.google\.android\.gm)$/, 'gmail', 'email'],
  [/(^|\.)(outlook\.live\.com|outlook\.office\.com|outlook\.office365\.com)$/, 'outlook', 'email'],
  [/(^|\.)mail\.yahoo\.com$/, 'yahoo', 'email'],
  [/(^|\.)(google\.[a-z.]+|com\.google\.android\.googlequicksearchbox)$/, 'google', 'organic'],
  [/(^|\.)bing\.com$/, 'bing', 'organic'],
  [/(^|\.)duckduckgo\.com$/, 'duckduckgo', 'organic'],
  [/(^|\.)yahoo\.[a-z.]+$/, 'yahoo', 'organic'],
  [/(^|\.)ecosia\.org$/, 'ecosia', 'organic'],
  [/(^|\.)yandex\.[a-z.]+$/, 'yandex', 'organic'],
  [/(^|\.)baidu\.com$/, 'baidu', 'organic'],
  [/(^|\.)qwant\.com$/, 'qwant', 'organic'],
  [/(^|\.)search\.brave\.com$/, 'brave', 'organic'],
  [/(^|\.)startpage\.com$/, 'startpage', 'organic'],
  [/(^|\.)(facebook\.com|fb\.com|fb\.me)$/, 'facebook', 'social'],
  [/(^|\.)instagram\.com$/, 'instagram', 'social'],
  [/(^|\.)(linkedin\.com|lnkd\.in)$/, 'linkedin', 'social'],
  [/(^|\.)(t\.co|x\.com|twitter\.com)$/, 'x', 'social'],
  [/(^|\.)(youtube\.com|youtu\.be)$/, 'youtube', 'social'],
  [/(^|\.)tiktok\.com$/, 'tiktok', 'social'],
  [/(^|\.)pinterest\.[a-z.]+$/, 'pinterest', 'social'],
  [/(^|\.)(whatsapp\.com|wa\.me)$/, 'whatsapp', 'social']
];

const INTERNO = /(^|\.)eventosbarcelona\.com$|(^|\.)vercel\.app$/;

const limpiaHost = (h) => String(h || '').trim().toLowerCase().replace(/^www\./, '');

// { utm_source, utm_medium } deducidos, o null si no hay con qué deducirlos.
export function fuenteMedio({ ref, click } = {}) {
  const c = CLICK_IDS[String(click || '').toLowerCase()];
  if (c) return { utm_source: c[0], utm_medium: c[1] };
  const host = limpiaHost(ref);
  if (!host) return null;
  if (host === '(none)') return { utm_source: '(direct)', utm_medium: '(none)' };
  if (INTERNO.test(host)) return null;
  for (const [re, source, medium] of REGLAS) {
    if (re.test(host)) return { utm_source: source, utm_medium: medium };
  }
  return { utm_source: host, utm_medium: 'referral' };
}

// Copia de `origen` con utm_source/utm_medium completados cuando faltan.
// Las UTM reales mandan: solo se deduce lo que viene vacío. Si llega
// utm_source sin medio (ChatGPT pone utm_source=chatgpt.com), el medio sale
// de la misma tabla. `utm_deducido` marca que la fuente no venía en la URL.
export function completarUtm(origen) {
  if (!origen || typeof origen !== 'object') return origen;
  const out = { ...origen };
  if (!out.utm_source && !out.utm_medium) {
    const d = fuenteMedio({ ref: out.ref, click: out.click });
    if (d) Object.assign(out, d, { utm_deducido: true });
  } else if (out.utm_source && !out.utm_medium) {
    const d = fuenteMedio({ ref: out.utm_source });
    if (d && d.utm_medium !== 'referral') out.utm_medium = d.utm_medium;
  }
  return out;
}
