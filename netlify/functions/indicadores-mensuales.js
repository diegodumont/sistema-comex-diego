// INDICADORES MENSUALES SIN API — se leen solos de la fuente oficial cada vez
// que se abre el panel, así no hay que cargarlos a mano.
//
//  1) IPCBA (inflación de la Ciudad de Buenos Aires) — Instituto de Estadística
//     y Censos de la Ciudad (IDECBA). Se lee la planilla oficial del "Banco de
//     datos" (índice nivel general y variación mensual). Con el índice se
//     calculan el acumulado del año y el interanual. El link de la planilla se
//     busca cada vez en la página del banco de datos (cambia de carpeta).
//     El informe del mes (para el enlace y la fecha de publicación) sale del
//     RSS del sitio.
//
//  3) (con ?seccion=reservas) Reservas internacionales y compras de divisas del
//     BCRA, desde la API oficial de estadísticas del BCRA.
//
//  2) CAME — Índice de Ventas Minoristas Pyme. Se busca el último comunicado
//     "Las ventas minoristas pyme ... interanual en <mes>" en las novedades de
//     redcame.org.ar y del texto se toman la variación interanual, la mensual
//     y el acumulado del año.
//
// Si una fuente cambia de formato, esa parte devuelve { ok:false, motivo } y el
// panel muestra el último dato conocido con el enlace a la fuente.

const zlib = require("zlib");

const UA = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
  "Accept-Language": "es-AR,es;q=0.9",
};
const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const r1 = (v) => Math.round(v * 10) / 10;
const fmtPct = (v) => (v == null || !isFinite(v) ? null : (v < 0 ? "−" : "") + Math.abs(r1(v)).toLocaleString("es-AR", { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + "%");

async function bajar(url, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms || 7000);
  try {
    const r = await fetch(url, { headers: UA, signal: ctrl.signal });
    if (!r.ok) throw new Error("HTTP " + r.status + " en " + new URL(url).hostname);
    return Buffer.from(await r.arrayBuffer());
  } finally { clearTimeout(t); }
}

// ── Lector mínimo de .xlsx (es un zip): devuelve las filas de la 1ª hoja ──────
function leerXlsx(buf) {
  const archivos = {};
  // Directorio central (al final del zip): da tamaños confiables de cada archivo.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 70000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("planilla ilegible (zip)");
  const n = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let k = 0; k < n; k++) {
    const metodo = buf.readUInt16LE(p + 10);
    const csz = buf.readUInt32LE(p + 20);
    const nl = buf.readUInt16LE(p + 28), el = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32);
    const off = buf.readUInt32LE(p + 42);
    const nombre = buf.slice(p + 46, p + 46 + nl).toString("utf8");
    const lnl = buf.readUInt16LE(off + 26), lel = buf.readUInt16LE(off + 28);
    const datos = buf.slice(off + 30 + lnl + lel, off + 30 + lnl + lel + csz);
    archivos[nombre] = metodo === 0 ? datos : zlib.inflateRawSync(datos);
    p += 46 + nl + el + cl;
  }
  const hoja = archivos["xl/worksheets/sheet1.xml"];
  if (!hoja) throw new Error("planilla sin hoja 1");
  const ss = archivos["xl/sharedStrings.xml"] ? archivos["xl/sharedStrings.xml"].toString("utf8") : "";
  const strs = [...ss.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => m[1].replace(/<[^>]+>/g, ""));
  const filas = [];
  for (const m of hoja.toString("utf8").matchAll(/<row [^>]*>([\s\S]*?)<\/row>/g)) {
    const fila = {};
    for (const c of m[1].matchAll(/<c r="([A-Z]+)\d+"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const v = (c[3] || "").match(/<v>([^<]*)<\/v>/);
      const isS = (c[3] || "").match(/<is>[\s\S]*?<t[^>]*>([^<]*)<\/t>/);
      if (/t="s"/.test(c[2]) && v) fila[c[1]] = strs[+v[1]];
      else if (isS) fila[c[1]] = isS[1];
      else if (v) fila[c[1]] = v[1];
    }
    filas.push(fila);
  }
  return filas;
}

// Fecha de Excel (número de serie) → { anio, mes0 }
function serieAFecha(s) {
  const d = new Date(Date.UTC(1899, 11, 30) + Math.round(+s) * 86400000);
  return { anio: d.getUTCFullYear(), mes0: d.getUTCMonth() };
}

// ── 1) IPCBA ─────────────────────────────────────────────────────────────────
const IPCBA_BANCO = "https://www.estadisticaciudad.gob.ar/eyc/banco-datos/ipcba-base-2021-100-evolucion-del-nivel-general-estacionales-regulados-y-resto-ipcba-indices-y-variaciones-porcentuales-respecto-del-mes-anterior-ciudad-de-buenos-aires-febrero-de-2022-ago/";
const IPCBA_RSS = "https://www.estadisticaciudad.gob.ar/eyc/?s=IPCBA&feed=rss2";

async function ipcba() {
  const html = (await bajar(IPCBA_BANCO)).toString("utf8");
  const m = html.match(/href="([^"]+\.xlsx)"/i);
  if (!m) throw new Error("no se encontró la planilla en el banco de datos");
  const xlsxUrl = new URL(m[1].replace(/&amp;/g, "&"), IPCBA_BANCO).toString();
  const filas = leerXlsx(await bajar(xlsxUrl, 8000));

  // Serie: A = mes (fecha Excel), B = índice nivel general, F = variación mensual oficial
  const serie = filas
    .filter((f) => f.A && /^\d{5}(\.\d+)?$/.test(f.A) && f.B && isFinite(parseFloat(f.B)))
    .map((f) => Object.assign(serieAFecha(f.A), { idx: parseFloat(f.B), mensual: isFinite(parseFloat(f.F)) ? parseFloat(f.F) : null }));
  if (serie.length < 13) throw new Error("serie IPCBA incompleta");
  const ult = serie[serie.length - 1];
  const buscar = (anio, mes0) => serie.find((x) => x.anio === anio && x.mes0 === mes0);
  const haceUnAnio = buscar(ult.anio - 1, ult.mes0);
  const dicAnterior = buscar(ult.anio - 1, 11);
  const ant = serie[serie.length - 2];
  const mensual = ult.mensual != null ? ult.mensual : (ult.idx / ant.idx - 1) * 100;

  // Informe del mes (enlace y fecha de publicación) desde el RSS
  let fuente = IPCBA_BANCO, publicado = null;
  try {
    const rss = (await bajar(IPCBA_RSS)).toString("utf8");
    const nombreMes = cap(MESES[ult.mes0]) + " de " + ult.anio;
    for (const it of rss.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
      const t = (it[1].match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "";
      if (/^IPCBA\. Ciudad de Buenos Aires\./i.test(t.trim()) && t.toLowerCase().includes(nombreMes.toLowerCase())) {
        fuente = ((it[1].match(/<link>([\s\S]*?)<\/link>/) || [])[1] || fuente).trim();
        const pd = (it[1].match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1];
        if (pd) { const d = new Date(pd); publicado = d.getUTCDate() + " de " + MESES[d.getUTCMonth()] + " de " + d.getUTCFullYear(); }
        break;
      }
    }
  } catch (e) { /* el enlace al banco de datos sirve igual */ }

  const sig = new Date(Date.UTC(ult.anio, ult.mes0 + 2, 1));
  return {
    ok: true,
    mes: cap(MESES[ult.mes0]) + " de " + ult.anio,
    anio: ult.anio,
    mensual: fmtPct(mensual),
    acumuladoAnio: ult.mes0 === 11 ? fmtPct((ult.idx / (buscar(ult.anio - 1, 11) || {}).idx - 1) * 100) : (dicAnterior ? fmtPct((ult.idx / dicAnterior.idx - 1) * 100) : null),
    interanual: haceUnAnio ? fmtPct((ult.idx / haceUnAnio.idx - 1) * 100) : null,
    publicado,
    proxima: "primeros días de " + MESES[sig.getUTCMonth()] + " de " + sig.getUTCFullYear() + " (dato de " + MESES[(ult.mes0 + 1) % 12] + ")",
    fuente,
    planilla: xlsxUrl,
  };
}

// ── 2) CAME — Ventas minoristas pyme ─────────────────────────────────────────
const CAME_BASE = "https://www.redcame.org.ar";
const latin1 = (buf) => buf.toString("latin1");
const ENT = { nbsp: " ", aacute: "á", eacute: "é", iacute: "í", oacute: "ó", uacute: "ú", Aacute: "Á", Eacute: "É", Iacute: "Í", Oacute: "Ó", Uacute: "Ú", ntilde: "ñ", Ntilde: "Ñ", uuml: "ü", amp: "&", quot: '"', laquo: "«", raquo: "»", ordm: "º", deg: "°" };
const limpiar = (s) => s.replace(/<[^>]+>/g, " ")
  .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n))
  .replace(/&([A-Za-z]+);/g, (m, n) => (ENT[n] != null ? ENT[n] : " "))
  .replace(/\s+/g, " ").trim();
const num = (s) => parseFloat(String(s).replace(/\./g, "").replace(",", "."));
const NEG = /(baj|cay|ca[ií]d|descend|retroce|disminu|contraj|merma|perdi|declin)/i;

async function came() {
  // Las novedades están ordenadas de la más nueva a la más vieja (8 por página)
  const paginas = ["/novedades", "/novedades/p2/", "/novedades/p3/", "/novedades/p4/", "/novedades/p5/", "/novedades/p6/", "/novedades/p7/", "/novedades/p8/"];
  const htmls = await Promise.all(paginas.map((p) => bajar(CAME_BASE + p).then(latin1).catch(() => "")));
  let link = null, titulo = null;
  for (const h of htmls) {
    for (const a of h.matchAll(/<a[^>]+href="([^"]*\/novedades\/\d+\/[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi)) {
      const txt = limpiar(a[2]);
      if (/ventas minoristas pymes?/i.test(txt) && /(interanual|anual)/i.test(txt)) { link = a[1]; titulo = txt.replace(/^comunicado de prensa\s*/i, "").replace(/\s*\d{1,2} de [A-Za-záéíóú]+ \d{4}.*$/, ""); break; }
    }
    if (link) break;
  }
  if (!link) throw new Error("no se encontró el último comunicado de ventas minoristas");
  const url = new URL(link, CAME_BASE).toString();
  const t = limpiar(latin1(await bajar(url)));

  const ti = (titulo.match(/ventas minoristas pymes? ([a-záéíóú]+) ([\d.,]+)\s*%?\s*(?:interanual|anual)? en ([a-záéíóú]+)/i)) || [];
  const mesTxt = (ti[3] || "").toLowerCase();
  const interanual = ti[2] ? num(ti[2]) * (NEG.test(ti[1]) ? -1 : 1) : null;
  const mesIdx = MESES.indexOf(mesTxt);

  // Fecha del comunicado ("08 de Noviembre 2026")
  const fm = t.match(/(\d{1,2}) de ([A-Za-záéíóú]+) (\d{4})/);
  const publicado = fm ? (+fm[1]) + " de " + fm[2].toLowerCase() + " de " + fm[3] : null;
  const anioPub = fm ? +fm[3] : new Date().getFullYear();
  const anio = mesIdx === 11 && fm && /enero/i.test(fm[2]) ? anioPub - 1 : anioPub;

  // Mensual: "... una suba del 0,3% respecto al mes de septiembre" / "cayeron 1,2% frente a agosto"
  let mensual = null;
  const mm = t.match(/(suba|alza|aumento|incremento|crecimiento|mejora|baja|caída|caida|retroceso|descenso|disminución|merma)\s+(?:mensual\s+)?(?:del|de)?\s*([\d.,]+)\s*%\s*(?:respecto|frente|en relaci[oó]n|contra|en la comparaci[oó]n)[^.]{0,40}?(?:mes|septiembre|octubre|noviembre|diciembre|enero|febrero|marzo|abril|mayo|junio|julio|agosto)/i)
    || t.match(/([\d.,]+)\s*%\s*(mensual|intermensual)/i);
  if (mm) {
    if (/mensual/i.test(mm[2] || "")) mensual = num(mm[1]) * (NEG.test(t.slice(Math.max(0, mm.index - 40), mm.index)) ? -1 : 1);
    else mensual = num(mm[2]) * (NEG.test(mm[1]) ? -1 : 1);
  }

  // Acumulado del año: "En lo que va del año, el retroceso acumulado es del 2%"
  let acumulado = null;
  const am = t.match(/(?:en lo que va del a[ñn]o|en los (?:primeros )?\w+ (?:primeros )?meses del a[ñn]o|acumulad[oa])[^.]{0,80}?([\d.,]+)\s*%/i);
  if (am) acumulado = num(am[1]) * (NEG.test(t.slice(Math.max(0, am.index - 60), am.index) + am[0]) ? -1 : 1);

  const sig = new Date(Date.UTC(anio, (mesIdx < 0 ? 0 : mesIdx) + 2, 1));
  return {
    ok: interanual != null,
    mes: mesIdx >= 0 ? cap(MESES[mesIdx]) + " de " + anio : null,
    anio,
    mensual: fmtPct(mensual),
    acumuladoAnio: fmtPct(acumulado),
    interanual: fmtPct(interanual),
    publicado,
    proxima: "primeros días de " + MESES[sig.getUTCMonth()] + " de " + sig.getUTCFullYear() + (mesIdx >= 0 ? " (dato de " + MESES[(mesIdx + 1) % 12] + ")" : ""),
    titulo,
    fuente: url,
  };
}

// ── 3) RESERVAS Y COMPRAS DEL BCRA ───────────────────────────────────────────
// API oficial de Estadísticas del BCRA (v4.0):
//   serie 1  = Reservas internacionales (millones de US$, diaria)
//   serie 78 = Variación de reservas por compra de divisas (millones de US$, diaria)
// El BCRA carga estas series con 2-3 días hábiles de demora.
const API_BCRA = "https://api.bcra.gob.ar/estadisticas/v4.0/monetarias/";

async function serieBcra(id, desde) {
  const hasta = new Date().toISOString().slice(0, 10);
  const j = JSON.parse((await bajar(API_BCRA + id + "?desde=" + desde + "&hasta=" + hasta + "&limit=3000", 9000)).toString("utf8"));
  const r = j.results;
  const det = Array.isArray(r) && r[0] && r[0].detalle ? r[0].detalle : r;
  if (!Array.isArray(det) || !det.length) throw new Error("serie " + id + " vacía");
  return det.filter((x) => x && x.fecha && isFinite(x.valor)).map((x) => ({ fecha: x.fecha.slice(0, 10), valor: +x.valor })).sort((a, b) => a.fecha.localeCompare(b.fecha));
}

function hoyArt() {
  const s = new Date().toLocaleString("en-CA", { timeZone: "America/Argentina/Buenos_Aires", year: "numeric", month: "2-digit", day: "2-digit" });
  return s.slice(0, 10); // AAAA-MM-DD
}

async function reservas() {
  const hoy = hoyArt();
  const anio = +hoy.slice(0, 4), mes = +hoy.slice(5, 7);
  const desde = (anio - 1) + "-01-01";
  const [res, comp] = await Promise.all([serieBcra(1, desde), serieBcra(78, desde)]);

  // Nivel de reservas
  const ult = res[res.length - 1], prev = res[res.length - 2];
  const antesDe = (f) => { let e = null; for (const x of res) { if (x.fecha < f) e = x; } return e; };
  const mesUlt = ult.fecha.slice(0, 7);
  const cierreMesAnt = antesDe(mesUlt + "-01");
  const cierreAnioAnt = antesDe(ult.fecha.slice(0, 4) + "-01-01");

  // Compras: mes cerrado anterior, acumulado del año hasta ese mes, mes en curso
  const mcAnio = mes === 1 ? anio - 1 : anio, mcMes = mes === 1 ? 12 : mes - 1;
  const mcKey = mcAnio + "-" + String(mcMes).padStart(2, "0");
  const curKey = anio + "-" + String(mes).padStart(2, "0");
  const suma = (f) => Math.round(comp.filter(f).reduce((a, x) => a + x.valor, 0) * 10) / 10;
  const ruedas = (f) => comp.filter(f).length;
  const finMc = mcKey + "-31";
  const ultComp = comp[comp.length - 1];
  const anual = suma((x) => x.fecha >= mcAnio + "-01-01" && x.fecha <= finMc);
  const anualAnt = suma((x) => x.fecha >= (mcAnio - 1) + "-01-01" && x.fecha <= (mcAnio - 1) + finMc.slice(4));
  const mesCerrado = suma((x) => x.fecha.slice(0, 7) === mcKey);
  const mesCurso = suma((x) => x.fecha.slice(0, 7) === curKey);
  // ¿El mes cerrado ya está completo en la serie? (el BCRA publica con demora)
  const mcCompleto = ultComp.fecha.slice(0, 7) > mcKey;

  return {
    ok: true,
    nivel: { fecha: ult.fecha, valor: ult.valor, varDia: prev ? Math.round(ult.valor - prev.valor) : null, fechaPrev: prev ? prev.fecha : null,
      varMes: cierreMesAnt ? Math.round(ult.valor - cierreMesAnt.valor) : null, cierreMesAnt: cierreMesAnt,
      varAnio: cierreAnioAnt ? Math.round(ult.valor - cierreAnioAnt.valor) : null, cierreAnioAnt: cierreAnioAnt },
    compras: {
      ultimaFecha: ultComp.fecha,
      mesCerrado: { clave: mcKey, nombre: cap(MESES[mcMes - 1]) + " " + mcAnio, total: mesCerrado, ruedas: ruedas((x) => x.fecha.slice(0, 7) === mcKey), completo: mcCompleto },
      anual: { anio: mcAnio, desde: "enero", hasta: MESES[mcMes - 1], total: anual, mismoPeriodoAnt: anualAnt },
      mesCurso: { clave: curKey, nombre: cap(MESES[mes - 1]) + " " + anio, total: mesCurso, ruedas: ruedas((x) => x.fecha.slice(0, 7) === curKey) },
      ultimas: comp.slice(-7).reverse(),
    },
    fuentes: {
      api: "https://www.bcra.gob.ar/catalogo-de-apis-banco-central/",
      reservas: API_BCRA + "1",
      compras: API_BCRA + "78",
      pagina: "https://www.bcra.gob.ar/estadisticas-indicadores/",
    },
  };
}

exports.handler = async function (event) {
  const q = (event && event.queryStringParameters) || {};
  if (q.seccion === "reservas") {
    let body;
    try { body = await reservas(); } catch (e) { body = { ok: false, motivo: String((e && e.message) || e) }; }
    return {
      statusCode: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "public, max-age=0, must-revalidate",
        "Netlify-CDN-Cache-Control": "public, durable, max-age=900, stale-while-revalidate=300",
      },
      body: JSON.stringify(Object.assign({ consultado: new Date().toISOString() }, body)),
    };
  }
  const [a, b] = await Promise.allSettled([ipcba(), came()]);
  const res = {
    consultado: new Date().toISOString(),
    ipcba: a.status === "fulfilled" ? a.value : { ok: false, motivo: String((a.reason && a.reason.message) || a.reason) },
    came: b.status === "fulfilled" ? b.value : { ok: false, motivo: String((b.reason && b.reason.message) || b.reason) },
  };
  return {
    statusCode: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      // Netlify guarda la respuesta 1 hora: el panel abre rápido y no se castiga a las fuentes.
      "Cache-Control": "public, max-age=0, must-revalidate",
      "Netlify-CDN-Cache-Control": "public, durable, max-age=3600, stale-while-revalidate=600",
    },
    body: JSON.stringify(res),
  };
};

// Exportado para pruebas
exports._test = { leerXlsx, came, ipcba, reservas };
