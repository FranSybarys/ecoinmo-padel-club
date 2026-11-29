// Compras: alta con lineas, listado, cambio de estado de pago,
// solicitud de pago por correo, borrado y CSV de stock para Playtomic.
import { del } from '@vercel/blob';
import { getSql } from '../lib/db.mjs';
import { csvStock } from '../lib/playtomic-csv.mjs';
import { verificarSesion, leerCookie } from '../lib/auth.mjs';

const AVISO_PAGO = ['compras@ecoinmo.com', 'maria@ecoinmo.com'];
const FROM = 'ECOINMO Campus Pádel <tech.reporting@ecoinmo.com>';
const eur = (n) => Number(n||0).toLocaleString('es-ES',
  {minimumFractionDigits:2, maximumFractionDigits:2}) + ' €';

async function quien(req) {
  const s = await verificarSesion(
    leerCookie(req.headers.cookie), process.env.AUTH_SECRET);
  return s?.email ?? null;
}

async function avisarPago(compra, prov, lineas) {
  const key = process.env.RESEND_ECOINMO_API_KEY;
  if (!key) throw new Error('falta RESEND_ECOINMO_API_KEY');
  const filas = lineas.map(l =>
    `<tr><td style="padding:6px;border:1px solid #ddd;">${l.product_code}</td>
     <td style="padding:6px;border:1px solid #ddd;text-align:right;">${l.unidades}</td>
     <td style="padding:6px;border:1px solid #ddd;text-align:right;">${eur(l.coste_unidad)}</td></tr>`).join('');

  const texto = `SOLICITUD DE PAGO\n\nProveedor: ${prov.nombre}${prov.cif ? ' ('+prov.cif+')' : ''}\n`
    + `Factura: ${compra.num_factura || 'sin numero'}\nFecha: ${compra.fecha}\n`
    + `Importe: ${eur(compra.total)}\nMedio: ${compra.medio_pago || 'por determinar'}\n\n`
    + (compra.doc_url ? `Documento adjunto en la plataforma.\n\n` : '')
    + `Registrado por ${compra.creado_por || 'la plataforma'} en www.ecoinmo.club`;

  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: FROM, to: AVISO_PAGO, reply_to: 'fran@ecoinmo.com',
      subject: `Solicitud de pago · ${prov.nombre} · ${eur(compra.total)}`,
      text: texto,
      html: `<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:620px;margin:0 auto;color:#1a1a1a;line-height:1.6;">
<div style="border-bottom:3px solid #e6007e;padding-bottom:14px;margin-bottom:22px;">
  <img src="https://www.ecoinmo.club/assets/ecoinmo-investments.png"
       alt="ECOINMO Investments" width="185" height="32"
       style="display:block;height:32px;width:auto;margin-bottom:12px;border:0;">
  <div style="font-size:12px;color:#888;letter-spacing:1px;text-transform:uppercase;">ECOINMO Campus Pádel</div>
  <h1 style="margin:6px 0 0 0;font-size:21px;">Solicitud de pago</h1></div>
<table style="border-collapse:collapse;width:100%;margin-bottom:18px;">
<tr><td style="padding:6px 0;"><strong>Proveedor</strong></td><td>${prov.nombre}${prov.cif ? ' · '+prov.cif : ''}</td></tr>
<tr><td style="padding:6px 0;"><strong>Factura</strong></td><td>${compra.num_factura || 'sin número'}</td></tr>
<tr><td style="padding:6px 0;"><strong>Fecha</strong></td><td>${compra.fecha}</td></tr>
<tr><td style="padding:6px 0;"><strong>Importe</strong></td><td style="font-size:19px;font-weight:700;">${eur(compra.total)}</td></tr>
<tr><td style="padding:6px 0;"><strong>Medio de pago</strong></td><td>${compra.medio_pago || 'por determinar'}</td></tr>
</table>
${filas ? `<table style="border-collapse:collapse;width:100%;font-size:13px;">
<tr><th style="padding:6px;border:1px solid #ddd;background:#f5f5f5;text-align:left;">Artículo</th>
<th style="padding:6px;border:1px solid #ddd;background:#f5f5f5;text-align:right;">Uds.</th>
<th style="padding:6px;border:1px solid #ddd;background:#f5f5f5;text-align:right;">Coste</th></tr>${filas}</table>` : ''}
<p style="font-size:13px;color:#666;margin-top:20px;">Registrado por ${compra.creado_por || 'la plataforma'}.
El documento queda archivado en <a href="https://www.ecoinmo.club/gestion.html" style="color:#e6007e;">la plataforma</a>.</p>
</div>`,
    }),
  });
  if (!r.ok) {
    const b = await r.json().catch(()=>({}));
    throw new Error(b.message || `Resend ${r.status}`);
  }
}

export default async function handler(req, res) {
  try {
    const sql = getSql();

    if (req.method === 'GET') {
      // CSV de stock de una compra concreta, para importar en Playtomic.
      if (req.query?.csv) {
        const id = Number(req.query.csv);
        const lineas = await sql.query(
          `SELECT product_code, unidades, coste_unidad::float8
           FROM compra_lineas WHERE compra_id = $1`, [id]);
        if (!lineas.length) return res.status(404).json({ error: 'compra sin líneas' });
        await sql.query(`UPDATE compras SET exportado_at = now() WHERE id = $1`, [id]);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition',
          `attachment; filename="stock-compra-${id}.csv"`);
        return res.status(200).send(csvStock(lineas));
      }

      const compras = await sql.query(`
        SELECT c.*, c.base::float8 base, c.iva_importe::float8 iva_importe,
               c.total::float8 total, p.nombre AS proveedor, p.cif,
               COALESCE(json_agg(json_build_object(
                 'product_code', l.product_code, 'unidades', l.unidades,
                 'coste_unidad', l.coste_unidad::float8, 'nombre', pr.nombre)
               ) FILTER (WHERE l.id IS NOT NULL), '[]') AS lineas
        FROM compras c
        JOIN proveedores p ON p.id = c.proveedor_id
        LEFT JOIN compra_lineas l ON l.compra_id = c.id
        LEFT JOIN productos pr ON pr.product_code = l.product_code
        GROUP BY c.id, p.nombre, p.cif
        ORDER BY c.fecha DESC, c.id DESC LIMIT 200`);
      return res.status(200).json({ compras });
    }

    if (req.method === 'POST') {
      // Solicitud de pago y cambio de estado van por POST con accion:
      // vercel dev no entrega el cuerpo de un PATCH y cuelga la peticion.
      if (req.body?.accion === 'eliminar') {
        const id = Number(req.body.id);
        if (!id) return res.status(400).json({ error: 'falta id' });
        const [c] = await sql.query(`SELECT * FROM compras WHERE id=$1`, [id]);
        if (!c) return res.status(404).json({ error: 'compra no encontrada' });
        // Una compra pagada ya ha movido dinero: borrarla dejaria la
        // tesoreria sin el apunte que explica esa salida.
        if (['pagado','conciliado'].includes(c.estado_pago)) {
          return res.status(409).json({
            error: `la compra está en estado "${c.estado_pago}" y no se puede eliminar` });
        }
        // Las lineas caen por ON DELETE CASCADE, y con ellas su stock.
        await sql.query(`DELETE FROM compras WHERE id=$1`, [id]);
        console.log(`compra ${id} eliminada por ${await quien(req) ?? 'desconocido'}`,
          JSON.stringify({ proveedor_id: c.proveedor_id, fecha: c.fecha,
            num_factura: c.num_factura, total: c.total, estado_pago: c.estado_pago }));

        // El documento se borra solo si ninguna otra compra lo usa. Si
        // falla, la compra ya esta eliminada: no se deshace por un PDF.
        if (c.doc_url && process.env.BLOB_READ_WRITE_TOKEN) {
          const [{ n }] = await sql.query(
            `SELECT COUNT(*)::int n FROM compras WHERE doc_url=$1`, [c.doc_url]);
          if (!n) {
            try { await del(c.doc_url, { token: process.env.BLOB_READ_WRITE_TOKEN }); }
            catch (e) { console.error('no se pudo borrar el documento:', e); }
          }
        }
        return res.status(200).json({ ok: true, solicitado: c.estado_pago === 'solicitado' });
      }

      // Adjuntar el documento a una compra que se guardo sin el. Solo si
      // no tiene: sustituir uno existente dejaria el anterior huerfano.
      if (req.body?.accion === 'documento') {
        const { doc_url, doc_nombre } = req.body;
        const id = Number(req.body.id);
        if (!id || !doc_url) return res.status(400).json({ error: 'falta id o documento' });
        const r = await sql.query(
          `UPDATE compras SET doc_url=$2, doc_nombre=$3
           WHERE id=$1 AND doc_url IS NULL RETURNING id`, [id, doc_url, doc_nombre || null]);
        if (!r.length) return res.status(409).json({ error: 'la compra no existe o ya tiene documento' });
        return res.status(200).json({ ok: true });
      }

      if (req.body?.accion === 'solicitar' || req.body?.accion === 'estado') {
        const { id, estado_pago, accion } = req.body;
        if (!id) return res.status(400).json({ error: 'falta id' });

        if (accion === 'solicitar') {
          const [c] = await sql.query(`SELECT * FROM compras WHERE id=$1`, [id]);
          if (!c) return res.status(404).json({ error: 'compra no encontrada' });
          const [p] = await sql.query(`SELECT * FROM proveedores WHERE id=$1`, [c.proveedor_id]);
          const lineas = await sql.query(
            `SELECT product_code, unidades, coste_unidad::float8 FROM compra_lineas WHERE compra_id=$1`, [id]);
          await avisarPago(c, p, lineas);
          await sql.query(
            `UPDATE compras SET estado_pago='solicitado', solicitado_at=now() WHERE id=$1`, [id]);
          return res.status(200).json({ ok: true, avisados: AVISO_PAGO });
        }

        const estados = ['pendiente','solicitado','pagado','conciliado'];
        if (!estados.includes(estado_pago)) return res.status(400).json({ error: 'estado no válido' });
        await sql.query(
          `UPDATE compras SET estado_pago=$2,
             pagado_at = CASE WHEN $2 IN ('pagado','conciliado') AND pagado_at IS NULL
                              THEN now() ELSE pagado_at END
           WHERE id=$1`, [id, estado_pago]);
        return res.status(200).json({ ok: true });
      }

      const b = req.body ?? {};
      if (!b.proveedor_id) return res.status(400).json({ error: 'falta el proveedor' });
      if (!b.fecha) return res.status(400).json({ error: 'falta la fecha' });
      const email = await quien(req);

      const [c] = await sql.query(
        `INSERT INTO compras (proveedor_id, fecha, num_factura, base, iva_importe,
           total, medio_pago, doc_url, doc_nombre, creado_por)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [b.proveedor_id, b.fecha, b.num_factura?.trim() || null,
         b.base ?? null, b.iva_importe ?? null, b.total ?? null,
         b.medio_pago || null, b.doc_url || null, b.doc_nombre || null, email]);

      for (const l of (b.lineas ?? [])) {
        if (!l.product_code || !Number(l.unidades)) continue;
        await sql.query(
          `INSERT INTO compra_lineas (compra_id, product_code, unidades, coste_unidad)
           VALUES ($1,$2,$3,$4)`,
          [c.id, l.product_code, Number(l.unidades), l.coste_unidad ?? null]);
      }
      return res.status(200).json({ compra: c });
    }

    return res.status(405).json({ error: 'método no permitido' });
  } catch (err) {
    console.error('compras falló:', err);
    return res.status(500).json({ error: String(err.message) });
  }
}
