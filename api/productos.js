// Catalogo de productos y stock vivo.
// El product_code es el de Playtomic: sin el no cuadra el stock ni se
// puede generar el CSV de importacion.
import { getSql } from '../lib/db.mjs';
import { csvCatalogo } from '../lib/playtomic-csv.mjs';

export default async function handler(req, res) {
  try {
    const sql = getSql();

    if (req.method === 'GET') {
      // ?csv=1 devuelve el catalogo en el formato de Playtomic.
      if (req.query?.csv) {
        const filas = await sql.query(
          `SELECT * FROM productos WHERE activo ORDER BY product_code`);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition',
          'attachment; filename="catalogo-playtomic.csv"');
        return res.status(200).send(csvCatalogo(filas));
      }
      const filas = await sql.query(`
        SELECT s.*, p.pvp::float8, p.coste::float8, p.iva::float8,
               p.acceso_rapido, p.proveedor_id, pr.nombre AS proveedor
        FROM stock_actual s
        JOIN productos p ON p.product_code = s.product_code
        LEFT JOIN proveedores pr ON pr.id = p.proveedor_id
        ORDER BY s.nombre`);
      return res.status(200).json({ productos: filas });
    }

    if (req.method === 'POST') {
      // Recuento de inventario: fija el stock de partida y la fecha desde
      // la que se descuentan ventas. Va por POST y no por PATCH porque
      // vercel dev deja colgado el PATCH sin entregar el cuerpo.
      if (req.body?.accion === 'recuento') {
        const { product_code, stock_inicial, stock_desde } = req.body;
        if (!product_code) return res.status(400).json({ error: 'falta product_code' });

        // Un stock_desde nulo explicito deshace el recuento y devuelve el
        // producto a "sin inventariar". Antes se tomaba como ausencia y se
        // ponia la fecha de hoy, asi que no habia forma de retirar un
        // recuento equivocado: quedaba un cero con aspecto de dato real.
        const limpiar = Object.prototype.hasOwnProperty.call(req.body, 'stock_desde')
                        && !stock_desde;
        const fecha = limpiar ? null
                     : (stock_desde || new Date().toISOString().slice(0,10));
        await sql.query(
          `UPDATE productos SET stock_inicial=$2, stock_desde=$3 WHERE product_code=$1`,
          [product_code, limpiar ? 0 : (Number(stock_inicial) || 0), fecha]);
        return res.status(200).json({ ok: true, inventariado: !limpiar });
      }

      const b = req.body ?? {};
      if (!b.product_code?.trim()) return res.status(400).json({ error: 'falta el código de Playtomic' });
      if (!b.nombre?.trim()) return res.status(400).json({ error: 'falta el nombre' });
      const [p] = await sql.query(
        `INSERT INTO productos (product_code, nombre, categoria, subcategoria,
           pvp, coste, iva, stock_gestionado, acceso_rapido, proveedor_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (product_code) DO UPDATE SET
           nombre=EXCLUDED.nombre, categoria=EXCLUDED.categoria,
           subcategoria=EXCLUDED.subcategoria, pvp=EXCLUDED.pvp,
           coste=EXCLUDED.coste, iva=EXCLUDED.iva,
           stock_gestionado=EXCLUDED.stock_gestionado,
           acceso_rapido=EXCLUDED.acceso_rapido, proveedor_id=EXCLUDED.proveedor_id
         RETURNING *`,
        [b.product_code.trim().toUpperCase(), b.nombre.trim(),
         b.categoria?.trim() || null, b.subcategoria?.trim() || null,
         b.pvp ?? null, b.coste ?? null, b.iva ?? 0.21,
         b.stock_gestionado !== false, !!b.acceso_rapido, b.proveedor_id || null]);
      return res.status(200).json({ producto: p });
    }

    return res.status(405).json({ error: 'método no permitido' });
  } catch (err) {
    console.error('productos falló:', err);
    return res.status(500).json({ error: String(err.message) });
  }
}
