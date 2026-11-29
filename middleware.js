// Corta toda peticion antes de servir nada. Es lo que convierte el
// acceso en real: sin esto, index.html y /api quedan publicos aunque
// la pagina pida contrasena por JavaScript.
import { verificarSesion, leerCookie } from './lib/auth.mjs';

// Rutas que tienen que seguir abiertas.
const LIBRES = [
  '/acceso.html',          // pantalla donde se pide el enlace
  '/api/auth/solicitar',
  '/api/auth/entrar',
  '/api/auth/salir',
  '/api/sync',             // lo protege CRON_SECRET
  '/api/informe-mensual',  // idem
  '/favicon.ico',
];

export const config = {
  matcher: '/((?!_next|_vercel|.*\\.(?:png|jpg|jpeg|svg|ico|webp|woff2?)$).*)',
};

export default async function middleware(req) {
  const url = new URL(req.url);
  const ruta = url.pathname;

  if (LIBRES.some(r => ruta === r || ruta.startsWith(r + '/'))) return;

  // Sin secreto no se puede verificar nada. Antes se le pasaba vacio a
  // crypto.subtle, que lanza "Zero-length key is not supported" y el
  // middleware respondia 500: un fallo de configuracion se leia como
  // una averia del servidor. Se deniega el acceso, que es lo correcto.
  const secreto = process.env.AUTH_SECRET;
  if (!secreto) {
    console.error('AUTH_SECRET no está definido en este entorno');
    if (ruta.startsWith('/api/')) {
      return new Response(JSON.stringify({ error: 'servicio no configurado' }), {
        status: 503, headers: { 'Content-Type': 'application/json' },
      });
    }
    return Response.redirect(new URL('/acceso.html', url), 307);
  }

  const sesion = await verificarSesion(
    leerCookie(req.headers.get('cookie')), secreto);

  if (sesion) return;   // adelante

  // Al API se le responde con 401 en JSON; a una pagina se la redirige.
  if (ruta.startsWith('/api/')) {
    return new Response(JSON.stringify({ error: 'no autenticado' }), {
      status: 401, headers: { 'Content-Type': 'application/json' },
    });
  }
  return Response.redirect(new URL('/acceso.html', url), 307);
}
