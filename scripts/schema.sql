-- ---------------------------------------------------------------
-- Campus Padel Club - esquema de seguimiento comercial
-- Fuente: Playtomic Third Party API (thirdparty.playtomic.io)
-- ---------------------------------------------------------------

-- Reserva a reserva. Es la tabla que permite calcular ocupacion.
-- Playtomic solo conserva 3 meses, asi que esta tabla ES el historico.
CREATE TABLE IF NOT EXISTS bookings (
  booking_id        TEXT PRIMARY KEY,
  tenant_id         TEXT NOT NULL,
  resource_id       TEXT,
  resource_name     TEXT,             -- nombre de la pista
  sport_id          TEXT,
  booking_type      TEXT,             -- REGULAR_BOOKING, OPEN_MATCH, CLASS...
  origin            TEXT,             -- PLAYTOMIC_MANAGER = directa; resto = marketplace
  start_at          TIMESTAMPTZ NOT NULL,
  end_at            TIMESTAMPTZ NOT NULL,
  duration_min      INTEGER,
  price_amount      NUMERIC(10,2),    -- "25 EUR" se parte en importe...
  price_currency    TEXT,             -- ...y divisa
  payment_status    TEXT,             -- PAID, UNPAID, REFUNDED...
  status            TEXT,             -- PENDING, IN_PROGRESS, FINISHED, CANCELED
  is_canceled       BOOLEAN DEFAULT FALSE,
  participants      INTEGER,
  owner_id          TEXT,
  raw               JSONB,            -- respuesta original, por si cambia el esquema
  synced_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_bookings_start    ON bookings (start_at);
CREATE INDEX IF NOT EXISTS idx_bookings_resource ON bookings (resource_name);
CREATE INDEX IF NOT EXISTS idx_bookings_origin   ON bookings (origin);

-- Objetivos del ejercicio. Se cargan una vez y no los toca el cron.
CREATE TABLE IF NOT EXISTS targets (
  month       DATE PRIMARY KEY,       -- siempre dia 1
  target      NUMERIC(10,2) NOT NULL
);

-- Ajuste manual por mes: prevalece sobre lo calculado desde Playtomic.
-- Es el puente con el registro manual que ya existe en el dashboard.
CREATE TABLE IF NOT EXISTS manual_overrides (
  month        DATE PRIMARY KEY,
  amount       NUMERIC(10,2) NOT NULL,
  note         TEXT,
  registered_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Capacidad instalada, para el denominador de la ocupacion.
CREATE TABLE IF NOT EXISTS courts (
  resource_id   TEXT PRIMARY KEY,
  resource_name TEXT,
  open_from     TIME NOT NULL DEFAULT '08:00',
  open_to       TIME NOT NULL DEFAULT '24:00',
  active        BOOLEAN NOT NULL DEFAULT TRUE
);

-- Trazabilidad de cada ejecucion del cron.
CREATE TABLE IF NOT EXISTS sync_log (
  id          BIGSERIAL PRIMARY KEY,
  started_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  from_date   DATE,
  to_date     DATE,
  fetched     INTEGER DEFAULT 0,
  upserted    INTEGER DEFAULT 0,
  ok          BOOLEAN,
  error       TEXT
);

-- ---------------------------------------------------------------
-- Vistas de agregacion
-- ---------------------------------------------------------------

-- Facturacion mensual, separando directa de marketplace.
-- Se excluyen canceladas y no cobradas.
-- Canales por los que entra una reserva. Verificado contra datos reales
-- del club: el origen no es un binario manager/marketplace.
--   MANAGER, PLAYTOMIC_MANAGER -> la crea el club (mostrador, telefono)
--   APP_IOS, APP_ANDROID, WEB_* -> la crea el jugador desde Playtomic
DROP VIEW IF EXISTS monthly_revenue;

CREATE VIEW monthly_revenue AS
SELECT
  -- La zona se fija explicitamente: si no, el mes dependeria del
  -- TimeZone de la conexion y una reserva de las 00:30 podria caer
  -- en el mes anterior.
  date_trunc('month', start_at AT TIME ZONE 'Europe/Madrid')::date AS month,
  SUM(price_amount)                                           AS total,
  -- Tres grupos, no dos. Las importadas no son ni manuales ni del
  -- cliente: venian de otro sistema y meterlas en marketplace inflaba
  -- ese canal con reservas que nadie hizo desde la app.
  SUM(price_amount) FILTER (WHERE origin IN ('MANAGER','PLAYTOMIC_MANAGER'))  AS directa,
  SUM(price_amount) FILTER (WHERE origin IN ('APP_IOS','APP_ANDROID','WEB_MOBILE','WEB_DESKTOP')) AS marketplace,
  SUM(price_amount) FILTER (WHERE origin NOT IN ('MANAGER','PLAYTOMIC_MANAGER',
    'APP_IOS','APP_ANDROID','WEB_MOBILE','WEB_DESKTOP'))                      AS importada,
  COUNT(*)                                                    AS reservas,
  COUNT(DISTINCT owner_id)                                    AS jugadores,
  -- Cobrado de verdad frente a lo solo comprometido.
  SUM(price_amount) FILTER (WHERE payment_status = 'PAID')    AS cobrado,
  SUM(price_amount) FILTER (WHERE payment_status IN ('PENDING','UNPAID')) AS pendiente_cobro
FROM bookings
WHERE NOT is_canceled
  -- VOID son reservas anuladas sin cargo: no son facturacion.
  AND payment_status IN ('PAID', 'PARTIAL_PAID', 'PENDING', 'UNPAID')
GROUP BY 1;

-- Ocupacion por mes y franja horaria.
-- Una reserva de 90 min reparte sus minutos entre las franjas que toca:
-- 21:00-22:30 son 60 min en la franja de 21 y 30 min en la de 22.
CREATE OR REPLACE VIEW occupancy_by_slot AS
WITH franjas AS (
  SELECT
    gs AS franja,
    EXTRACT(epoch FROM (
      LEAST(b.end_at, gs + INTERVAL '1 hour') - GREATEST(b.start_at, gs)
    )) / 60.0 AS minutos
  FROM bookings b
  CROSS JOIN LATERAL generate_series(
    date_trunc('hour', b.start_at),
    b.end_at - INTERVAL '1 microsecond',
    INTERVAL '1 hour'
  ) AS gs
  WHERE NOT b.is_canceled
),
vendidas AS (
  SELECT
    date_trunc('month', franja AT TIME ZONE 'Europe/Madrid')::date AS month,
    EXTRACT(hour FROM franja AT TIME ZONE 'Europe/Madrid')::int    AS hora,
    SUM(minutos) / 60.0                                            AS horas
  FROM franjas
  GROUP BY 1, 2
),
-- Dias con actividad en cada mes: sirve de denominador y aguanta
-- meses incompletos y dias de cierre sin falsear la ocupacion.
dias_abiertos AS (
  SELECT
    date_trunc('month', start_at AT TIME ZONE 'Europe/Madrid')::date AS month,
    COUNT(DISTINCT (start_at AT TIME ZONE 'Europe/Madrid')::date)    AS dias
  FROM bookings
  WHERE NOT is_canceled
  GROUP BY 1
),
capacidad AS (
  SELECT COUNT(*)::int AS pistas FROM courts WHERE active
)
SELECT
  v.month,
  v.hora,
  ROUND(v.horas, 1)                                AS horas_vendidas,
  (c.pistas * d.dias)                              AS horas_disponibles,
  ROUND(100.0 * v.horas / NULLIF(c.pistas * d.dias, 0), 1) AS ocupacion_pct
FROM vendidas v
JOIN dias_abiertos d ON d.month = v.month
CROSS JOIN capacidad c;

-- ---------------------------------------------------------------
-- Acceso por enlace magico
-- ---------------------------------------------------------------

-- Token de un solo uso enviado por correo. Se guarda el hash, nunca
-- el token en claro: si alguien lee la tabla, no puede entrar con el.
CREATE TABLE IF NOT EXISTS auth_tokens (
  token_hash  TEXT PRIMARY KEY,
  email       TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_exp ON auth_tokens (expires_at);

-- Quien entra y cuando. Sirve para auditar, no para autenticar.
CREATE TABLE IF NOT EXISTS auth_log (
  id      BIGSERIAL PRIMARY KEY,
  email   TEXT,
  accion  TEXT NOT NULL,      -- solicitud | entrada | rechazo | salida
  detalle TEXT,
  ip      TEXT,
  at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_auth_log_at ON auth_log (at DESC);

-- ---------------------------------------------------------------
-- Cobros: comisiones de Playtomic y venta de extras
-- Fuente: /api/v1/payments (endpoint asincrono, hay que activarlo)
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS payments (
  club_payment_id  TEXT PRIMARY KEY,
  payment_id       TEXT,
  refund_id        TEXT,
  status           TEXT,             -- PAID, REFUNDED...
  payment_date     TIMESTAMPTZ,
  service_date     TIMESTAMPTZ,
  metodo           TEXT,             -- ONSITE, APPLE_PAY, CREDIT_CARD...
  product_sku      TEXT,             -- CLUB_PRODUCT, USER_BOOKING_REGISTRATION...
  categoria        TEXT,
  sport_id         TEXT,
  -- Solo para articulos de tienda (extras)
  item_code        TEXT,
  item_name        TEXT,
  unidades         INTEGER,
  total            NUMERIC(10,2),    -- bruto que paga el cliente
  subtotal         NUMERIC(10,2),    -- base imponible
  taxes            NUMERIC(10,2),
  comision         NUMERIC(10,2),    -- comision de Playtomic
  comision_rate    NUMERIC(6,4),
  comision_iva     NUMERIC(10,2),
  neto_transferido NUMERIC(10,2),
  moneda           TEXT,
  raw              JSONB,
  synced_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_payments_fecha  ON payments (payment_date);
CREATE INDEX IF NOT EXISTS idx_payments_sku    ON payments (product_sku);
CREATE INDEX IF NOT EXISTS idx_payments_metodo ON payments (metodo);

-- Comisiones de Playtomic por mes. Solo los pagos que pasan por su
-- pasarela generan comision; lo cobrado en el club no.
DROP VIEW IF EXISTS monthly_commission;
CREATE VIEW monthly_commission AS
SELECT
  date_trunc('month', payment_date AT TIME ZONE 'Europe/Madrid')::date AS month,
  SUM(total)                                                   AS bruto,
  SUM(COALESCE(comision,0))                                    AS comision,
  SUM(COALESCE(comision_iva,0))                                AS comision_iva,
  SUM(total) - SUM(COALESCE(comision,0))                       AS neto_estimado,
  SUM(total) FILTER (WHERE comision > 0)                       AS bruto_con_comision,
  COUNT(*)::int                                                AS pagos,
  COUNT(*) FILTER (WHERE comision > 0)::int                    AS pagos_con_comision,
  ROUND(100.0 * SUM(COALESCE(comision,0)) / NULLIF(SUM(total),0), 2) AS pct_sobre_bruto
FROM payments
WHERE status = 'PAID'
GROUP BY 1;

-- Extras vendidos: solo articulos de tienda, agrupados por producto.
DROP VIEW IF EXISTS monthly_extras;
CREATE VIEW monthly_extras AS
SELECT
  date_trunc('month', payment_date AT TIME ZONE 'Europe/Madrid')::date AS month,
  item_code,
  item_name,
  SUM(COALESCE(unidades,1))::int AS unidades,
  SUM(total)                     AS euros,
  COUNT(*)::int                  AS ventas
FROM payments
WHERE status = 'PAID' AND item_name IS NOT NULL
GROUP BY 1,2,3;

-- ---------------------------------------------------------------
-- Vistas de los paneles de direccion (octubre 2026)
-- ---------------------------------------------------------------

-- Ingresos por tipo de reserva. Sale de bookings, no de payments, para
-- que el desglose sume exactamente lo mismo que monthly_revenue y la
-- tabla principal del panel no se contradiga consigo misma.
DROP VIEW IF EXISTS monthly_sales_mix;
CREATE VIEW monthly_sales_mix AS
SELECT
  date_trunc('month', start_at AT TIME ZONE 'Europe/Madrid')::date AS month,
  booking_type,
  COUNT(*)::int                      AS reservas,
  SUM(price_amount)                  AS euros,
  ROUND(SUM(duration_min)/60.0, 1)   AS horas
FROM bookings
WHERE NOT is_canceled
  AND payment_status IN ('PAID', 'PARTIAL_PAID', 'PENDING', 'UNPAID')
GROUP BY 1, 2;

-- Formas de pago. Playtomic marca como ONSITE todo lo cobrado en el club
-- sin distinguir efectivo de TPV, asi que el canal se queda en "club": no
-- hay dato para separar la caja y no se va a aparentar que lo hay.
DROP VIEW IF EXISTS monthly_payment_methods;
CREATE VIEW monthly_payment_methods AS
SELECT
  date_trunc('month', payment_date AT TIME ZONE 'Europe/Madrid')::date AS month,
  CASE
    WHEN metodo = 'ONSITE'          THEN 'club'
    WHEN metodo = 'MERCHANT_WALLET' THEN 'monedero'
    WHEN metodo IN ('APPLE_PAY', 'GOOGLE_PAY', 'CREDIT_CARD', 'QUICK_PAY') THEN 'online'
    ELSE 'otros'
  END         AS canal,
  metodo,
  COUNT(*)::int AS pagos,
  SUM(total)    AS euros
FROM payments
WHERE status = 'PAID'
GROUP BY 1, 2, 3;

-- Monedero: recargas y consumo son cosas distintas y no deben sumarse a
-- las ventas. La recarga es dinero a cuenta de reservas futuras; cuando
-- se gasta ya viene contado en la reserva correspondiente.
DROP VIEW IF EXISTS monthly_wallet;
CREATE VIEW monthly_wallet AS
SELECT
  date_trunc('month', payment_date AT TIME ZONE 'Europe/Madrid')::date AS month,
  SUM(total)   FILTER (WHERE product_sku = 'WALLET_RECHARGE')    AS recargado,
  COUNT(*)     FILTER (WHERE product_sku = 'WALLET_RECHARGE')::int AS n_recargas,
  SUM(total)   FILTER (WHERE metodo = 'MERCHANT_WALLET')         AS consumido,
  COUNT(*)     FILTER (WHERE metodo = 'MERCHANT_WALLET')::int    AS n_consumos
FROM payments
WHERE status = 'PAID'
GROUP BY 1;

-- Tienda: como se pagan los articulos, para el panel de TIENDA.
DROP VIEW IF EXISTS monthly_extras_payment;
CREATE VIEW monthly_extras_payment AS
SELECT
  date_trunc('month', payment_date AT TIME ZONE 'Europe/Madrid')::date AS month,
  metodo,
  SUM(COALESCE(unidades, 1))::int AS unidades,
  SUM(total)                      AS euros,
  COUNT(*)::int                   AS ventas
FROM payments
WHERE status = 'PAID' AND item_name IS NOT NULL
GROUP BY 1, 2;

-- ---------------------------------------------------------------
-- Zona de Compras (noviembre 2026)
-- Playtomic no expone inventario por API, pero si admite importar
-- stock por CSV. Registrando aqui las compras se cierra el circulo:
-- lo comprado menos lo vendido (que ya sincronizamos de payments)
-- da el stock vivo sin depender de que Playtomic lo publique.
-- ---------------------------------------------------------------

CREATE TABLE IF NOT EXISTS proveedores (
  id          BIGSERIAL PRIMARY KEY,
  nombre      TEXT NOT NULL,
  cif         TEXT,                  -- ODOO lo exigira
  email       TEXT,
  telefono    TEXT,
  direccion   TEXT,
  notas       TEXT,
  activo      BOOLEAN NOT NULL DEFAULT true,
  creado_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_prov_nombre ON proveedores (lower(nombre));

-- El codigo de Playtomic es el eje de todo: sin el no hay stock que
-- cuadre ni CSV que importar. Por eso es la clave primaria.
CREATE TABLE IF NOT EXISTS productos (
  product_code  TEXT PRIMARY KEY,         -- Product code de Playtomic
  nombre        TEXT NOT NULL,            -- Product name
  categoria     TEXT,                     -- Category
  subcategoria  TEXT,                     -- Subcategory
  pvp           NUMERIC(10,2),            -- Amount
  coste         NUMERIC(10,2),            -- Cost price
  iva           NUMERIC(4,3) DEFAULT 0.21,-- VAT rate, en fraccion
  stock_gestionado BOOLEAN NOT NULL DEFAULT true,  -- Stock managed
  acceso_rapido BOOLEAN NOT NULL DEFAULT false,    -- Is quick access
  stock_inicial INTEGER NOT NULL DEFAULT 0, -- recuento de partida
  -- Fecha del recuento. Sin ella el stock no significa nada: restaria
  -- todas las ventas historicas contra compras que empiezan hoy y daria
  -- negativos. Solo cuentan las ventas desde este dia.
  stock_desde   DATE,
  proveedor_id  BIGINT REFERENCES proveedores(id) ON DELETE SET NULL,
  activo        BOOLEAN NOT NULL DEFAULT true,
  creado_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- CREATE TABLE IF NOT EXISTS no toca una tabla que ya existe, asi que
-- las columnas añadidas despues necesitan su ALTER para que el esquema
-- se pueda reaplicar sobre una base ya creada.
ALTER TABLE productos ADD COLUMN IF NOT EXISTS stock_desde DATE;

CREATE TABLE IF NOT EXISTS compras (
  id            BIGSERIAL PRIMARY KEY,
  proveedor_id  BIGINT NOT NULL REFERENCES proveedores(id),
  fecha         DATE NOT NULL,
  num_factura   TEXT,
  base          NUMERIC(10,2),
  iva_importe   NUMERIC(10,2),
  total         NUMERIC(10,2),
  medio_pago    TEXT,        -- transferencia | tarjeta | efectivo | domiciliado
  -- Estado real del pago. Un correo suelto no basta: sin esto nadie
  -- sabe que esta pagado y el problema solo cambia de sitio.
  estado_pago   TEXT NOT NULL DEFAULT 'pendiente'
                CHECK (estado_pago IN ('pendiente','solicitado','pagado','conciliado')),
  solicitado_at TIMESTAMPTZ,
  pagado_at     TIMESTAMPTZ,
  doc_url       TEXT,        -- PDF en Vercel Blob
  doc_nombre    TEXT,
  exportado_at  TIMESTAMPTZ, -- cuando se genero el CSV para Playtomic
  creado_por    TEXT,
  creado_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_compras_fecha  ON compras (fecha DESC);
CREATE INDEX IF NOT EXISTS idx_compras_estado ON compras (estado_pago);

CREATE TABLE IF NOT EXISTS compra_lineas (
  id           BIGSERIAL PRIMARY KEY,
  compra_id    BIGINT NOT NULL REFERENCES compras(id) ON DELETE CASCADE,
  product_code TEXT NOT NULL REFERENCES productos(product_code),
  unidades     INTEGER NOT NULL CHECK (unidades <> 0),
  coste_unidad NUMERIC(10,2)
);
CREATE INDEX IF NOT EXISTS idx_lineas_compra ON compra_lineas (compra_id);
CREATE INDEX IF NOT EXISTS idx_lineas_prod   ON compra_lineas (product_code);

-- Stock vivo: recuento de partida mas lo comprado menos lo vendido.
-- Lo vendido sale de payments, que ya se sincroniza cada madrugada,
-- asi que esta vista se actualiza sola.
DROP VIEW IF EXISTS stock_actual;
CREATE VIEW stock_actual AS
SELECT
  p.product_code,
  p.nombre,
  p.categoria,
  p.stock_gestionado,
  p.stock_inicial,
  p.stock_desde,
  COALESCE(c.comprado, 0)::int AS comprado,
  COALESCE(v.vendido, 0)::int  AS vendido,
  -- Sin recuento de partida no hay stock que mostrar: NULL es "sin
  -- inventariar", que es honesto. Un cero seria una cifra inventada.
  CASE WHEN p.stock_desde IS NULL THEN NULL
       ELSE (p.stock_inicial + COALESCE(c.comprado,0) - COALESCE(v.vendido,0))::int
  END AS stock,
  c.ultima_compra,
  v.ultima_venta
FROM productos p
LEFT JOIN (
  SELECT l.product_code, SUM(l.unidades)::int comprado, MAX(co.fecha) ultima_compra
  FROM compra_lineas l JOIN compras co ON co.id = l.compra_id
  GROUP BY 1
) c ON c.product_code = p.product_code
LEFT JOIN (
  SELECT pa.item_code, SUM(COALESCE(pa.unidades,1))::int vendido,
         MAX(pa.payment_date)::date ultima_venta
  FROM payments pa
  JOIN productos pr ON pr.product_code = pa.item_code
  WHERE pa.status = 'PAID' AND pa.item_code IS NOT NULL
    AND pr.stock_desde IS NOT NULL
    AND (pa.payment_date AT TIME ZONE 'Europe/Madrid')::date >= pr.stock_desde
  GROUP BY 1
) v ON v.item_code = p.product_code
WHERE p.activo;

-- ---------------------------------------------------------------
-- Tesoreria: caja en efectivo (noviembre 2026)
-- Playtomic marca como ONSITE todo lo cobrado en el club sin separar
-- efectivo de datafono. Registrando aqui el efectivo contado, el TPV
-- sale por diferencia y el cuadro de pagos queda completo.
-- ---------------------------------------------------------------

CREATE TABLE IF NOT EXISTS caja_diaria (
  fecha          DATE PRIMARY KEY,
  efectivo       NUMERIC(10,2) NOT NULL CHECK (efectivo >= 0),
  nota           TEXT,
  registrado_por TEXT,
  registrado_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS caja_ingresos (
  id             BIGSERIAL PRIMARY KEY,
  fecha          DATE NOT NULL,                  -- fecha del ingreso bancario
  importe        NUMERIC(10,2) NOT NULL CHECK (importe >= 0),  -- lo realmente ingresado
  acumulado      NUMERIC(10,2) NOT NULL,         -- saldo en caja en ese momento
  -- Rara vez se ingresa el acumulado entero: se deja fondo de cambio.
  -- La diferencia se guarda explicada, no se cuadra a la fuerza.
  diferencia     NUMERIC(10,2) NOT NULL DEFAULT 0,
  explicacion    TEXT,
  desde          DATE,
  hasta          DATE,
  registrado_por TEXT,
  registrado_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_caja_ing_fecha ON caja_ingresos (fecha DESC);

-- Saldo vivo en caja: todo lo contado menos todo lo ingresado en banco.
-- No depende de periodos, asi que no se descuadra si un ingreso se
-- registra tarde o fuera de orden.
DROP VIEW IF EXISTS caja_saldo;
CREATE VIEW caja_saldo AS
SELECT
  COALESCE((SELECT SUM(efectivo) FROM caja_diaria), 0)   AS contado,
  COALESCE((SELECT SUM(importe)  FROM caja_ingresos), 0) AS ingresado,
  COALESCE((SELECT SUM(efectivo) FROM caja_diaria), 0)
    - COALESCE((SELECT SUM(importe) FROM caja_ingresos), 0) AS saldo,
  (SELECT MAX(fecha) FROM caja_ingresos) AS ultimo_ingreso,
  (SELECT MAX(fecha) FROM caja_diaria)   AS ultimo_conteo;
