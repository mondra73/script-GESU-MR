// export_completo_combinado.js
// v3: dns ipv4first, Connection: close, 60s pause entre zonas,
// 4 retries con backoff largo. Mitiga UND_ERR_CONNECT_TIMEOUT.

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const dns = require("dns");

// FIX IPv6: si el server tiene AAAA pero solo escucha IPv4, undici se traba.
// Forzamos IPv4 primero.
dns.setDefaultResultOrder("ipv4first");

try {
  const envPath = path.join(__dirname, ".env");
  if (fs.existsSync(envPath)) {
    const envContent = fs.readFileSync(envPath, "utf-8");
    for (const line of envContent.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx === -1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      const value = trimmed.slice(eqIdx + 1).trim();
      if (key === "USERNAME" || key === "PASSWORD" || !process.env[key]) process.env[key] = value;
    }
    console.log("[.env] Archivo cargado correctamente.");
  }
} catch (err) {
  console.warn("[.env] No se pudo cargar el archivo .env:", err.message);
}

const BASE = "https://www.rosario.gob.ar/gesu-webapp";
const USERNAME = process.env.USERNAME || "";
const PASSWORD = process.env.PASSWORD || "";

if (!USERNAME || !PASSWORD) {
  console.error("ERROR: Las variables de entorno USERNAME y PASSWORD son obligatorias.");
  process.exit(1);
}

const FILTRO_TIPOS = [71, 43, 45, 44];
const ZONAS = [25, 26, 27];

const FILTRO_CLASIFICACIONES = [
  318,277,310,624,616,623,618,617,619,628,630,615,311,622,315,608,609,610,611,
  634,606,605,607,621,626,613,373,362,317,372,363,367,364,424,625,638,278,620,
  368,307,309,365,421,355,369,370,366,633,691,331,358,648,325,520,360,343,354,
  522,329,359,692,324,523,322,332,627,632,313,276,319,320,374,321,323,316,423,
  357,326,327,422,328,330,371,356,314,639,629,612,312,636,631,614,341,352,344,
  347,349,351,339,635,637
];

function parseCookies(setCookieHeaders) {
  const cookies = {};
  for (const line of setCookieHeaders) {
    const [pair] = line.split(";");
    const idx = pair.indexOf("=");
    const name = pair.slice(0, idx).trim();
    const value = pair.slice(idx + 1).trim();
    cookies[name] = value;
  }
  return cookies;
}

function cookieHeader(cookies) {
  return Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function describirError(err) {
  const cause = err && err.cause
    ? ` (cause: ${err.cause.code || err.cause.message || String(err.cause)})`
    : "";
  return `${err.message}${cause}`;
}

async function fetchConReintento(url, options = {}, config = {}) {
  const { maxIntentos = 3, backoffMs = 3000, timeoutMs = 30000, etiqueta = "fetch" } = config;
  let ultimoError;

  for (let intento = 1; intento <= maxIntentos; intento++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(url, { ...options, signal: controller.signal });
      clearTimeout(timer);
      return resp;
    } catch (err) {
      clearTimeout(timer);
      ultimoError = err;
      const esAbort = err && err.name === "AbortError";
      console.error(`  [${etiqueta} ${intento}/${maxIntentos}] ${esAbort ? "TIMEOUT" : "ERROR"}: ${describirError(err)}`);
      if (intento < maxIntentos) {
        const espera = backoffMs * Math.pow(2, intento - 1);
        console.error(`  Reintentando en ${espera}ms...`);
        await sleep(espera);
      }
    }
  }
  throw ultimoError;
}

async function login() {
  const maxIntentos = 3;
  let ultimoError;

  for (let intento = 1; intento <= maxIntentos; intento++) {
    try {
      let cookies = {};

      const preLoginResp = await fetchConReintento(`${BASE}/login`, {
        method: "GET",
        redirect: "manual",
      }, { maxIntentos: 2, backoffMs: 2000, timeoutMs: 30000, etiqueta: "pre-login" });

      const setCookiePre = preLoginResp.headers.getSetCookie
        ? preLoginResp.headers.getSetCookie()
        : [];
      cookies = { ...cookies, ...parseCookies(setCookiePre) };

      const loginBody = new URLSearchParams({
        username: USERNAME,
        password: PASSWORD,
        login: "",
      });

      const loginResp = await fetchConReintento(`${BASE}/j_security_check`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Cookie": cookieHeader(cookies),
        },
        body: loginBody.toString(),
        redirect: "manual",
      }, { maxIntentos: 2, backoffMs: 2000, timeoutMs: 30000, etiqueta: "login-post" });

      const setCookieLogin = loginResp.headers.getSetCookie
        ? loginResp.headers.getSetCookie()
        : [];
      cookies = { ...cookies, ...parseCookies(setCookieLogin) };

      const location = loginResp.headers.get("location") || "";
      if (loginResp.status !== 302 || location.includes("error")) {
        throw new Error(`Login fallido (status ${loginResp.status}, location: ${location})`);
      }

      console.log(`Login OK (intento ${intento}).`);
      return cookies;
    } catch (err) {
      ultimoError = err;
      console.error(`[login ${intento}/${maxIntentos}] falló: ${describirError(err)}`);
      if (intento < maxIntentos) {
        const espera = 2000 * intento;
        console.error(`Reintentando login en ${espera}ms...`);
        await sleep(espera);
      }
    }
  }
  throw new Error(`Login fallido tras ${maxIntentos} intentos: ${describirError(ultimoError)}`);
}

// Descarga una zona con retry. Backoff agresivo (30s, 60s, 120s, 240s)
// para darle tiempo al server si está rate-limiteando.
async function descargarZona(cookies, idArea) {
  const maxIntentos = 4;
  const backoffs = [30000, 60000, 120000, 240000];

  const params = new URLSearchParams();
  for (const t of FILTRO_TIPOS) params.append("filtroTipos", String(t));
  params.append("d-5687999-e", "1");
  for (const c of FILTRO_CLASIFICACIONES) params.append("filtroClasificaciones", String(c));
  params.append("filtroDireccion", "15");
  params.append("6578706f7274", "1");
  params.append("filtroEstados", "5");
  params.append("filtroArea", String(idArea));

  const url = `${BASE}/equipamiento?${params.toString()}`;
  let ultimoError;

  for (let intento = 1; intento <= maxIntentos; intento++) {
    const inicio = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 600000); // 10 min
    try {
      const resp = await fetch(url, {
        method: "GET",
        headers: {
          "Cookie": cookieHeader(cookies),
          "Referer": `${BASE}/equipamiento`,
          // FIX socket muerto: pedimos que el server cierre la conexión
          // después de esta response. Undici no la va a reusar para la próxima zona.
          "Connection": "close",
        },
        signal: controller.signal,
      });

      if (!resp.ok) throw new Error(`status ${resp.status}`);

      const contentType = resp.headers.get("content-type") || "";
      if (!contentType.includes("csv")) {
        const preview = await resp.text().catch(() => "");
        throw new Error(`content-type inesperado: ${contentType} | preview: ${preview.slice(0, 200)}`);
      }

      const buffer = Buffer.from(await resp.arrayBuffer());
      clearTimeout(timer);
      const tiempo = ((Date.now() - inicio) / 1000).toFixed(1);
      console.log(`  Zona idArea=${idArea}: ${tiempo}s, ${(buffer.length / 1024 / 1024).toFixed(2)} MB (intento ${intento})`);
      return buffer.toString("utf8");
    } catch (err) {
      clearTimeout(timer);
      ultimoError = err;
      const esAbort = err && err.name === "AbortError";
      console.error(`  [zona ${idArea} ${intento}/${maxIntentos}] ${esAbort ? "TIMEOUT" : "ERROR"}: ${describirError(err)}`);
      if (intento < maxIntentos) {
        const espera = backoffs[intento - 1];
        console.error(`  Reintentando zona ${idArea} en ${espera}ms (${(espera/1000).toFixed(0)}s)...`);
        await sleep(espera);
      }
    }
  }
  throw new Error(`Zona ${idArea} falló tras ${maxIntentos} intentos: ${describirError(ultimoError)}`);
}

function parsearCSV(texto) {
  const lineas = texto.split("\n").filter(l => l.trim() !== "");
  if (lineas.length === 0) return [];
  const headers = lineas[0].split(",");
  return lineas.slice(1).map(linea => {
    const valores = linea.split(",");
    const obj = {};
    headers.forEach((h, i) => obj[h.trim()] = (valores[i] || "").trim());
    return obj;
  });
}

async function main() {
  // Log de DNS para diagnóstico (una sola vez)
  try {
    const addr = await dns.promises.lookup("www.rosario.gob.ar", { all: true });
    console.log("DNS www.rosario.gob.ar ->", addr.map(a => `${a.address} (family ${a.family})`).join(", "));
  } catch (e) {
    console.warn("No se pudo resolver DNS:", e.message);
  }

  const cookies = await login();

  console.log("\n== Descargando cada zona por separado ==");
  const todasLasFilas = [];
  const idsVistos = new Set();

  for (let i = 0; i < ZONAS.length; i++) {
    const idArea = ZONAS[i];
    console.log(`Zona idArea=${idArea}...`);
    const texto = await descargarZona(cookies, idArea);
    const filas = parsearCSV(texto);

    let agregadas = 0, duplicadas = 0;
    for (const fila of filas) {
      const id = fila["ID"] || "";
      if (!id) continue;
      if (!idsVistos.has(id)) { idsVistos.add(id); todasLasFilas.push(fila); agregadas++; }
      else duplicadas++;
    }
    console.log(`  Filas nuevas: ${agregadas}, duplicadas (omitidas): ${duplicadas}`);

    if (i < ZONAS.length - 1) {
      console.log("  Pausa de 60s antes de la próxima zona...");
      await sleep(60000);
    }
  }

  const resultado = {
    actualizado: new Date().toISOString(),
    total: todasLasFilas.length,
    datos: todasLasFilas,
  };

  const jsonPath = "datos_completos.json";
  fs.writeFileSync(jsonPath, JSON.stringify(resultado), "utf8");

  const gzipPath = "datos_completos.json.gz";
  const comprimido = zlib.gzipSync(JSON.stringify(resultado));
  fs.writeFileSync(gzipPath, comprimido);

  console.log("\n== Resultado ==");
  console.log(`Total de registros únicos: ${todasLasFilas.length}`);
  console.log(`JSON sin comprimir: ${(fs.statSync(jsonPath).size / 1024 / 1024).toFixed(2)} MB`);
  console.log(`JSON comprimido (gzip): ${(fs.statSync(gzipPath).size / 1024 / 1024).toFixed(2)} MB`);
}

main().catch((err) => {
  console.error("\nError:", describirError(err));
  process.exit(1);
});