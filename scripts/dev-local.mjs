#!/usr/bin/env node
// Servidor de desarrollo propio.
//
// `vercel dev` 68 devuelve 200 con cuerpo vacio para estos handlers, asi
// que no sirve para probar. Esto carga los mismos ficheros de api/ y los
// sirve con el runtime de Node, que es lo que corre en produccion.
//
// No pasa por el middleware: aqui no hay sesion que validar. Es solo para
// desarrollo local, nunca se despliega.
//
// Uso: node --env-file=.env.local scripts/dev-local.mjs [puerto]
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';

const RAIZ = new URL('..', import.meta.url).pathname;
const PUERTO = Number(process.argv[2] ?? 4173);

const TIPOS = {
  '.html':'text/html; charset=utf-8', '.css':'text/css; charset=utf-8',
  '.js':'text/javascript; charset=utf-8', '.mjs':'text/javascript; charset=utf-8',
  '.json':'application/json; charset=utf-8', '.png':'image/png',
  '.jpg':'image/jpeg', '.svg':'image/svg+xml', '.ico':'image/x-icon',
  '.csv':'text/csv; charset=utf-8', '.pdf':'application/pdf',
};

/** Reproduce el req/res que esperan los handlers de Vercel. */
function adaptar(req, res, url) {
  req.query = Object.fromEntries(url.searchParams);
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (o) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(o));
    return res;
  };
  res.send = (b) => { res.end(b); return res; };
  return req;
}

const leerCuerpo = (req) => new Promise((resolver, rechazar) => {
  const trozos = [];
  req.on('data', t => trozos.push(t));
  req.on('end', () => {
    const txt = Buffer.concat(trozos).toString('utf8');
    if (!txt) return resolver(undefined);
    try { resolver(JSON.parse(txt)); } catch { resolver(txt); }
  });
  req.on('error', rechazar);
});

createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PUERTO}`);
  let ruta = decodeURIComponent(url.pathname);

  try {
    if (ruta.startsWith('/api/')) {
      const fichero = join(RAIZ, normalize(ruta).replace(/^(\.\.[/\\])+/, '') + '.js');
      const mod = await import(`file://${fichero}?v=${Date.now()}`); // sin cache entre peticiones
      adaptar(req, res, url);
      if (req.method !== 'GET' && req.method !== 'HEAD') req.body = await leerCuerpo(req);
      await mod.default(req, res);
      if (!res.writableEnded) res.end();
      return;
    }

    if (ruta === '/') ruta = '/index.html';
    const fichero = join(RAIZ, normalize(ruta).replace(/^(\.\.[/\\])+/, ''));
    await stat(fichero);
    res.setHeader('Content-Type', TIPOS[extname(fichero)] ?? 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');   // recarga siempre al editar
    res.end(await readFile(fichero));
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ERR_MODULE_NOT_FOUND') {
      res.statusCode = 404; res.end('No encontrado');
    } else {
      console.error(req.method, ruta, '->', err);
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: String(err.message) }));
    }
  }
}).listen(PUERTO, () => {
  console.log(`Servidor local en http://localhost:${PUERTO}`);
  console.log('Sin middleware: no hace falta sesión para probar.');
});
