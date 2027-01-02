// Alta de contactos en GHL sin perder a nadie por el teléfono.
//
// GHL rechaza el upsert ENTERO (400 "The string supplied did not seem to be a phone
// number") si el teléfono no le cuadra. El formulario de artistas solo ofrecía 10
// prefijos: quien era de otro país escribía el suyo en la casilla, salía "+34+356..." y
// se perdía la ficha completa (dic-2026).

// "+34+35679..." -> "+35679...", "0035679..." -> "+35679...", "+34" a secas -> "".
export function limpiarTelefono(valor) {
  let t = String(valor || '').replace(/[^\d+]/g, '');
  const ultimoMas = t.lastIndexOf('+');
  if (ultimoMas > 0) t = t.slice(ultimoMas);
  t = t.replace(/^00/, '+');
  // Menos de 7 cifras no es un teléfono; más de 15 son dos números seguidos.
  const cifras = t.replace(/\D/g, '').length;
  return cifras < 7 || cifras > 15 ? '' : t;
}

// Upsert con el teléfono limpio. Si GHL lo rechaza, repite SIN teléfono: mejor una ficha
// con el número en una nota que ninguna ficha. Devuelve la respuesta de GHL y, si el
// número no se pudo guardar, `telefonoRechazado` con lo que escribió la persona.
export async function upsertContacto({ api, headers, body, fetchImpl = fetch }) {
  const original = String(body.phone || '').trim();
  const phone = limpiarTelefono(original);
  const { phone: _sinLimpiar, ...sinTelefono } = body; // sin la clave: un "" borraría el que ya tuviera
  const enviar = async (b) => {
    const res = await fetchImpl(`${api}/contacts/upsert`, {
      method: 'POST', headers, body: JSON.stringify(b)
    });
    return { status: res.status, data: await res.json() };
  };

  let { status, data } = await enviar(phone ? { ...sinTelefono, phone } : sinTelefono);
  let guardado = !!phone;
  // Cualquier 400: el texto varía ("Invalid country calling code" no nombra el teléfono).
  if (!data?.contact?.id && phone && status === 400) {
    console.error('contacts/upsert: 400, se repite sin teléfono');
    ({ status, data } = await enviar(sinTelefono));
    guardado = false;
  }
  // Un prefijo sin número ("+34") no es un teléfono que haya que revisar.
  const habiaNumero = original.replace(/\D/g, '').length > 4;
  return { status, data, telefonoRechazado: !guardado && habiaNumero ? original : '' };
}

export const notaTelefono = (t) =>
  `☎️ Teléfono sin guardar: GHL no lo reconoce. La persona escribió: ${t}`;
