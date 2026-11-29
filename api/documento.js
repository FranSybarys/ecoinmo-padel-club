// Subida y lectura de los documentos de compra (PDF, imagen) en Vercel
// Blob, con acceso privado: son facturas, no material publico.
//
// Si el store no esta vinculado todavia (sin BLOB_READ_WRITE_TOKEN), la
// subida responde 503 con un mensaje claro y la compra se puede guardar
// igualmente sin documento. Asi el modulo funciona antes de tener el
// almacenamiento y no hay que tocar codigo cuando se conecte.
import { put, get } from '@vercel/blob';

export const config = { api: { bodyParser: { sizeLimit: '15mb' } } };

const TIPOS = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];

export default async function handler(req, res) {
  const token = process.env.BLOB_READ_WRITE_TOKEN;

  try {
    if (req.method === 'GET') {
      const url = req.query?.url;
      if (!url) return res.status(400).json({ error: 'falta url' });
      if (!token) return res.status(503).json({ error: 'almacenamiento no configurado' });
      // get() exige declarar el access y devuelve { stream, blob }, no un
      // cuerpo suelto: el tipo y el tamaño viven en blob, no en la raiz.
      const r = await get(url, { access: 'private', token });
      if (!r || !r.stream) return res.status(404).json({ error: 'documento no encontrado' });
      res.setHeader('Content-Type', r.blob.contentType || 'application/octet-stream');
      res.setHeader('Content-Disposition', 'inline');
      // El fichero se sirve desde aqui y no por URL publica: asi queda
      // detras de la misma sesion que el resto del panel.
      const buf = Buffer.from(await new Response(r.stream).arrayBuffer());
      return res.status(200).send(buf);
    }

    if (req.method === 'POST') {
      if (!token) {
        return res.status(503).json({
          error: 'almacenamiento no configurado',
          detalle: 'Falta BLOB_READ_WRITE_TOKEN. La compra se puede guardar sin documento.',
        });
      }
      const { nombre, tipo, datos } = req.body ?? {};
      if (!nombre || !datos) return res.status(400).json({ error: 'falta el fichero' });
      if (tipo && !TIPOS.includes(tipo)) {
        return res.status(400).json({ error: 'solo PDF o imagen' });
      }
      const buf = Buffer.from(datos, 'base64');
      if (buf.length > 15 * 1024 * 1024) {
        return res.status(400).json({ error: 'el fichero supera 15 MB' });
      }
      // Prefijo por fecha para que el store quede ordenado por periodo.
      const hoy = new Date().toISOString().slice(0, 7);
      const limpio = nombre.replace(/[^\w.\-]+/g, '_').slice(-80);
      const blob = await put(`compras/${hoy}/${Date.now()}-${limpio}`, buf, {
        access: 'private', contentType: tipo || 'application/pdf', token,
      });
      return res.status(200).json({ url: blob.url, nombre });
    }

    return res.status(405).json({ error: 'método no permitido' });
  } catch (err) {
    console.error('documento falló:', err);
    return res.status(500).json({ error: String(err.message) });
  }
}
