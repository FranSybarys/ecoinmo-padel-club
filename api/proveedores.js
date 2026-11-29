// Alta y listado de proveedores.
import { getSql } from '../lib/db.mjs';
import { verificarSesion, leerCookie } from '../lib/auth.mjs';

async function quien(req) {
  const s = await verificarSesion(
    leerCookie(req.headers.cookie), process.env.AUTH_SECRET);
  return s?.email ?? null;
}

export default async function handler(req, res) {
  try {
    const sql = getSql();

    if (req.method === 'GET') {
      const filas = await sql.query(`
        SELECT p.*, COUNT(c.id)::int AS compras,
               COALESCE(SUM(c.total),0)::float8 AS total_comprado
        FROM proveedores p LEFT JOIN compras c ON c.proveedor_id = p.id
        GROUP BY p.id ORDER BY p.activo DESC, lower(p.nombre)`);
      return res.status(200).json({ proveedores: filas });
    }

    if (req.method === 'POST') {
      // Las mutaciones van por POST con un campo de accion en lugar de
      // PATCH: vercel dev no entrega el cuerpo de un PATCH a estos
      // handlers y la peticion se queda colgada sin responder.
      if (req.body?.accion === 'activar') {
        const { id, activo } = req.body;
        if (!id) return res.status(400).json({ error: 'falta id' });
        await sql.query(`UPDATE proveedores SET activo=$2 WHERE id=$1`, [id, !!activo]);
        return res.status(200).json({ ok: true });
      }

      const { nombre, cif, email, telefono, direccion, notas } = req.body ?? {};
      if (!nombre?.trim()) return res.status(400).json({ error: 'el nombre es obligatorio' });
      const [p] = await sql.query(
        `INSERT INTO proveedores (nombre, cif, email, telefono, direccion, notas)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (lower(nombre)) DO UPDATE SET
           cif = COALESCE(EXCLUDED.cif, proveedores.cif),
           email = COALESCE(EXCLUDED.email, proveedores.email),
           telefono = COALESCE(EXCLUDED.telefono, proveedores.telefono),
           direccion = COALESCE(EXCLUDED.direccion, proveedores.direccion),
           notas = COALESCE(EXCLUDED.notas, proveedores.notas)
         RETURNING *`,
        [nombre.trim(), cif?.trim() || null, email?.trim() || null,
         telefono?.trim() || null, direccion?.trim() || null, notas?.trim() || null]);
      return res.status(200).json({ proveedor: p });
    }

    return res.status(405).json({ error: 'método no permitido' });
  } catch (err) {
    console.error('proveedores falló:', err);
    return res.status(500).json({ error: String(err.message) });
  }
}
