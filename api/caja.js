// Tesoreria: efectivo contado por dia, saldo en caja e ingresos al banco.
//
// Playtomic marca como ONSITE todo lo cobrado en el club sin separar
// efectivo de datafono. Con el efectivo contado aqui, el TPV sale por
// diferencia y el cuadro de pagos queda completo.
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
      const mes = /^\d{4}-\d{2}-01$/.test(req.query?.mes || '')
        ? req.query.mes
        : new Date().toLocaleDateString('sv-SE',{timeZone:'Europe/Madrid'}).slice(0,8)+'01';

      const [dias, caja, saldo, ingresos] = await Promise.all([
        // Ventas por dia del mes: reservas mas tienda, y lo cobrado en
        // club (ONSITE), que es el techo de lo que puede ser efectivo.
        sql.query(`
          WITH r AS (
            SELECT (start_at AT TIME ZONE 'Europe/Madrid')::date d,
                   SUM(price_amount)::float8 reservas
            FROM bookings
            WHERE NOT is_canceled
              AND payment_status IN ('PAID','PARTIAL_PAID','PENDING','UNPAID')
              AND (start_at AT TIME ZONE 'Europe/Madrid')::date
                  >= $1::date
              AND (start_at AT TIME ZONE 'Europe/Madrid')::date
                  < ($1::date + INTERVAL '1 month')
            GROUP BY 1),
          t AS (
            SELECT (payment_date AT TIME ZONE 'Europe/Madrid')::date d,
                   SUM(total) FILTER (WHERE item_name IS NOT NULL)::float8 tienda,
                   SUM(total) FILTER (WHERE metodo = 'ONSITE')::float8 en_club
            FROM payments
            WHERE status='PAID'
              AND (payment_date AT TIME ZONE 'Europe/Madrid')::date >= $1::date
              AND (payment_date AT TIME ZONE 'Europe/Madrid')::date
                  < ($1::date + INTERVAL '1 month')
            GROUP BY 1)
          SELECT COALESCE(r.d, t.d)::text AS dia,
                 COALESCE(r.reservas,0) AS reservas,
                 COALESCE(t.tienda,0)   AS tienda,
                 COALESCE(t.en_club,0)  AS en_club
          FROM r FULL OUTER JOIN t ON t.d = r.d
          ORDER BY 1`, [mes]),
        sql.query(`
          SELECT fecha::text, efectivo::float8, nota, registrado_por
          FROM caja_diaria
          WHERE fecha >= $1::date AND fecha < ($1::date + INTERVAL '1 month')
          ORDER BY fecha`, [mes]),
        sql.query(`SELECT contado::float8, ingresado::float8, saldo::float8,
                          ultimo_ingreso::text, ultimo_conteo::text FROM caja_saldo`),
        sql.query(`
          SELECT id, fecha::text, importe::float8, acumulado::float8,
                 diferencia::float8, explicacion, desde::text, hasta::text,
                 registrado_por, registrado_at
          FROM caja_ingresos ORDER BY fecha DESC, id DESC LIMIT 50`),
      ]);

      return res.status(200).json({ mes, dias, caja, saldo: saldo[0], ingresos });
    }

    // Efectivo contado de un dia.
    if (req.method === 'POST') {
      const { fecha, efectivo, nota } = req.body ?? {};
      if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha || '')) {
        return res.status(400).json({ error: 'fecha no válida' });
      }
      const email = await quien(req);
      const n = Number(efectivo);
      if (!Number.isFinite(n) || n < 0) return res.status(400).json({ error: 'importe no válido' });

      if (n === 0 && !nota) {
        await sql.query(`DELETE FROM caja_diaria WHERE fecha=$1`, [fecha]);
        return res.status(200).json({ ok: true, borrado: true });
      }
      await sql.query(
        `INSERT INTO caja_diaria (fecha, efectivo, nota, registrado_por)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (fecha) DO UPDATE SET efectivo=EXCLUDED.efectivo,
           nota=EXCLUDED.nota, registrado_por=EXCLUDED.registrado_por,
           registrado_at=now()`,
        [fecha, n, nota?.trim() || null, email]);
      return res.status(200).json({ ok: true });
    }

    // Ingreso bancario. El importe lo decide quien ingresa: casi nunca
    // coincide con el acumulado porque se deja fondo de cambio, asi que
    // la diferencia se guarda explicada en lugar de forzar el cuadre.
    if (req.method === 'PUT') {
      const { fecha, importe, explicacion } = req.body ?? {};
      const email = await quien(req);
      const imp = Number(importe);
      if (!Number.isFinite(imp) || imp < 0) return res.status(400).json({ error: 'importe no válido' });

      const [s] = await sql.query(`SELECT saldo::float8 FROM caja_saldo`);
      const acumulado = s?.saldo ?? 0;
      const dif = Number((acumulado - imp).toFixed(2));
      if (Math.abs(dif) > 0.005 && !explicacion?.trim()) {
        return res.status(400).json({
          error: 'el importe no coincide con el saldo: explica la diferencia' });
      }

      const [rango] = await sql.query(`
        SELECT MIN(fecha)::text desde, MAX(fecha)::text hasta FROM caja_diaria
        WHERE fecha > COALESCE((SELECT MAX(hasta) FROM caja_ingresos), '1900-01-01'::date)`);

      const [ing] = await sql.query(
        `INSERT INTO caja_ingresos (fecha, importe, acumulado, diferencia,
           explicacion, desde, hasta, registrado_por)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [fecha || new Date().toISOString().slice(0,10), imp, acumulado, dif,
         explicacion?.trim() || null, rango?.desde || null, rango?.hasta || null, email]);
      return res.status(200).json({ ok: true, id: ing.id, diferencia: dif });
    }

    return res.status(405).json({ error: 'método no permitido' });
  } catch (err) {
    console.error('caja falló:', err);
    return res.status(500).json({ error: String(err.message) });
  }
}
