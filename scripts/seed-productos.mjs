#!/usr/bin/env node
// Siembra el catalogo de productos desde lo que ya se ha vendido en
// Playtomic. Los codigos y nombres vienen de payments, asi que no hay
// que teclearlos ni arriesgarse a que no casen con el CSV de stock.
// Uso: node --env-file=.env.local scripts/seed-productos.mjs
import { getSql } from '../lib/db.mjs';

// Lo que no es mercancia no lleva inventario. Playtomic usa el mismo
// criterio con su campo "Stock managed".
const SIN_STOCK = ['PARKING01', 'ALQUPALA01', 'ALQUBOLA01'];

const sql = getSql();

const vistos = await sql.query(`
  SELECT item_code, item_name,
         MAX(total / NULLIF(COALESCE(unidades,1),0))::numeric(10,2) AS pvp
  FROM payments
  WHERE status = 'PAID' AND item_code IS NOT NULL AND item_name IS NOT NULL
  GROUP BY 1, 2 ORDER BY 1`);

let n = 0;
for (const p of vistos) {
  await sql.query(
    `INSERT INTO productos (product_code, nombre, pvp, stock_gestionado)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (product_code) DO UPDATE SET nombre = EXCLUDED.nombre`,
    [p.item_code, p.item_name, p.pvp, !SIN_STOCK.includes(p.item_code)]);
  n++;
}

// El club renombro los codigos: los de diciembre de 2025 (AGUAMINE, GRIP,
// PARKING...) se sustituyeron por los acabados en 01 desde agosto de 2026.
// Se desactivan en lugar de borrarlos, para no perder el historico de
// ventas, pero quedan fuera del catalogo y del calculo de stock: si no,
// las ventas de un mismo articulo se repartirian entre dos codigos.
const [{ desactivados }] = await sql.query(`
  WITH ultima AS (
    SELECT item_code, MAX(payment_date) ult FROM payments
    WHERE status='PAID' AND item_code IS NOT NULL GROUP BY 1)
  UPDATE productos p SET activo = false
  FROM ultima u
  WHERE u.item_code = p.product_code
    AND u.ult < now() - INTERVAL '6 months'
    AND p.activo
  RETURNING (SELECT count(*)::int FROM productos WHERE NOT activo) AS desactivados`);

console.log(`${n} productos vistos, ${desactivados ?? 0} desactivados por obsoletos.`);
console.table(await sql.query(
  `SELECT product_code, nombre, pvp::float8, stock_gestionado FROM productos ORDER BY product_code`));
