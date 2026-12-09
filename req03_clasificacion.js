'use strict';
/**
 * REQ 3 - Clasificar los productos segun las piezas vendidas en el anio y
 *         guardar la clasificacion en la coleccion "productos".
 *
 * Tabla del enunciado (piezas solicitadas en el anio):
 *     0 - 100   -> Baja
 *   110 - 150   -> Media
 *   151 - 200   -> Alta
 *   mas de 200  -> Muy alta
 *
 * DECISION: la tabla del enunciado no cubre 101 a 109 (salta de 100 a 110).
 * Como las piezas son numeros enteros, aqui se toma de 101 a 150 como "Media",
 * para que todos los valores posibles tengan una clasificacion.
 *
 * La funcion clasificarProductos():
 *   1. Suma con aggregate() las piezas vendidas por producto en el anio.
 *   2. Revisa TODOS los productos (los que no se vendieron tienen 0 piezas -> Baja).
 *   3. Guarda en cada producto:  Clasificacion, PiezasVendidasAnio y AnioClasificacion.
 *
 * Ejecucion:  node req03_clasificacion.js
 */
const { conectarMongo, cerrarConexiones } = require('./conexion');

const ANIO_VENTAS = Number(process.env.ANIO_IMPORTACION) || new Date().getFullYear() - 1;

/** Regla de clasificacion: recibe las piezas vendidas y devuelve la clasificacion. */
function clasificarPorPiezas(piezas) {
  if (piezas <= 100) return 'Baja';
  if (piezas <= 150) return 'Media';   // incluye 101-109, que el enunciado no menciona
  if (piezas <= 200) return 'Alta';
  return 'Muy alta';
}

/** Devuelve un Map con IdProducto -> piezas vendidas en el anio. */
async function obtenerPiezasPorProducto(db, anio) {
  const desde = new Date(Date.UTC(anio, 0, 1));
  const hasta = new Date(Date.UTC(anio + 1, 0, 1));

  const grupos = await db.collection('ventas').aggregate([
    { $match: { Fecha: { $gte: desde, $lt: hasta } } },   // solo las ventas del anio
    { $unwind: '$Detalle' },                               // un documento por renglon de venta
    { $group: { _id: '$Detalle.IdProducto', Piezas: { $sum: '$Detalle.Cantidad' } } }
  ]).toArray();

  return new Map(grupos.map(g => [g._id, g.Piezas]));
}

/**
 * Funcion principal del REQ 3.
 * @param db   base de datos de MongoDB (ya conectada)
 * @param anio anio de las ventas a evaluar (por defecto: anio actual - 1)
 * @returns    arreglo con { Id, Producto, Piezas, Clasificacion } de cada producto
 */
async function clasificarProductos(db, anio = ANIO_VENTAS) {
  const piezasPorProducto = await obtenerPiezasPorProducto(db, anio);
  const productos = await db.collection('productos').find({}).toArray();
  const ahora = new Date();

  const resultado = [];
  const operaciones = [];

  for (const producto of productos) {
    const piezas = piezasPorProducto.get(producto._id) || 0;   // sin ventas = 0 piezas
    const clasificacion = clasificarPorPiezas(piezas);

    resultado.push({ Id: producto._id, Producto: producto.Nombre, Piezas: piezas, Clasificacion: clasificacion });
    operaciones.push({
      updateOne: {
        filter: { _id: producto._id },
        update: {
          $set: {
            Clasificacion: clasificacion,
            PiezasVendidasAnio: piezas,
            AnioClasificacion: anio,
            FechaClasificacion: ahora
          }
        }
      }
    });
  }

  if (operaciones.length > 0) {
    await db.collection('productos').bulkWrite(operaciones);
  }
  return resultado;
}

async function main() {
  try {
    console.log(`\n=== REQ 3 - Clasificacion de productos por ventas de ${ANIO_VENTAS} ===`);
    console.log('Reglas: 0-100 Baja | 101-150 Media (el enunciado dice 110-150; 101-109 se asignan a Media) | 151-200 Alta | mas de 200 Muy alta');
    const db = await conectarMongo();

    const resultado = await clasificarProductos(db);

    console.log('\nProductos clasificados (de mayor a menor venta):');
    const ordenado = [...resultado].sort((a, b) => b.Piezas - a.Piezas);
    console.table(ordenado.map(r => ({
      Id: r.Id,
      Producto: r.Producto,
      [`Piezas vendidas ${ANIO_VENTAS}`]: r.Piezas,
      Clasificacion: r.Clasificacion
    })));

    // Resumen: cuantos productos hay en cada clasificacion (consulta aggregate sobre lo guardado)
    const resumen = await db.collection('productos').aggregate([
      { $group: { _id: '$Clasificacion', Productos: { $sum: 1 } } },
      { $sort: { Productos: -1 } }
    ]).toArray();
    console.log('Productos por clasificacion:');
    console.table(resumen.map(r => ({ Clasificacion: r._id, Productos: r.Productos })));

    const ejemplo = await db.collection('productos').findOne({ Clasificacion: 'Muy alta' });
    console.log('Ejemplo de documento en "productos" despues de clasificar:');
    console.log(JSON.stringify(ejemplo, null, 2));
  } catch (error) {
    console.error('\n[ERROR] No se pudo clasificar los productos:', error.message);
    process.exitCode = 1;
  } finally {
    await cerrarConexiones();
  }
}

if (require.main === module) {
  main();
}

module.exports = { clasificarProductos, clasificarPorPiezas, obtenerPiezasPorProducto };
