// Generacion de los CSV que importa Playtomic Manager.
//
// Formato tomado de las plantillas oficiales del club (fran_docs/):
//   - catalogo: Product name,Product code,Category,Subcategory,Amount,
//               Cost price,VAT rate,Stock managed,Is quick access
//   - stock:    Product code,Quantity,Cost price
// Separador coma, decimal punto, sin BOM, booleanos en minuscula.

/** Escapa un campo solo si lo necesita, como hacen las plantillas. */
function campo(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// Decimal con punto. Playtomic espera 2.50, no 2,50: un toLocaleString
// español aqui romperia el fichero entero.
const dec = (n, d = 2) =>
  (n === null || n === undefined || n === '') ? '' : Number(n).toFixed(d);


const CAB_CATALOGO = ['Product name','Product code','Category','Subcategory',
                      'Amount','Cost price','VAT rate','Stock managed','Is quick access'];
const CAB_STOCK    = ['Product code','Quantity','Cost price'];

const unir = (cab, filas) =>
  [cab.join(','), ...filas.map(f => f.map(campo).join(','))].join('\n') + '\n';

/** CSV de catalogo a partir de filas de la tabla productos. */
export function csvCatalogo(productos) {
  return unir(CAB_CATALOGO, productos.map(p => [
    p.nombre, p.product_code, p.categoria, p.subcategoria,
    // La plantilla usa dos decimales tambien en el IVA: 0.21 y 0.10.
    dec(p.pvp), dec(p.coste), dec(p.iva),
    p.stock_gestionado ? 'true' : 'false',
    p.acceso_rapido ? 'true' : 'false',
  ]));
}

/**
 * CSV de stock a partir de las lineas de una compra. Es el que deja el
 * inventario de Playtomic consistente con lo que se ha comprado.
 * Se agrupa por codigo: si un albaran repite el mismo articulo en dos
 * lineas, Playtomic debe recibir una sola con el total.
 */
export function csvStock(lineas) {
  const porCodigo = new Map();
  for (const l of lineas) {
    const prev = porCodigo.get(l.product_code);
    if (prev) {
      prev.unidades += Number(l.unidades);
      // Coste medio ponderado: mezclar dos precios sin ponderar daria
      // un coste que no corresponde a ninguna de las dos lineas.
      if (l.coste_unidad != null) {
        prev.importe = (prev.importe ?? 0) + Number(l.coste_unidad) * Number(l.unidades);
      }
    } else {
      porCodigo.set(l.product_code, {
        unidades: Number(l.unidades),
        importe: l.coste_unidad != null ? Number(l.coste_unidad) * Number(l.unidades) : null,
      });
    }
  }
  return unir(CAB_STOCK, [...porCodigo].map(([codigo, v]) => [
    codigo, v.unidades,
    v.importe == null ? '' : dec(v.importe / v.unidades),
  ]));
}
