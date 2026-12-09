'use strict';
/**
 * REQ 2 - Actualizar el inventario con las ventas de 2025.
 *
 * Punto de partida: la coleccion "inventario" guarda, por tienda y producto, la
 * existencia al INICIO de 2025 (campo ExistenciaInicial, que nunca cambia).
 *
 * La funcion actualizarInventario():
 *   1. Suma con aggregate() las piezas vendidas en el anio, por tienda y producto.
 *   2. Calcula:  Existencia = ExistenciaInicial - PiezasVendidas   (en cada documento de inventario).
 *   3. Actualiza la clave Existencia de cada producto con la suma de todas las tiendas.
 *   4. Muestra un reporte (antes / vendidas / despues) como evidencia.
 *
 * Como siempre parte de ExistenciaInicial, se puede ejecutar varias veces y
 * el resultado es el mismo (no descuenta dos veces).
 *
 * Ejecucion:  node req02_inventario.js
 */
const { conectarMongo, cerrarConexiones } = require('./conexion');

const ANIO_VENTAS = Number(process.env.ANIO_IMPORTACION) || new Date().getFullYear() - 1;

/**
 * Pipeline de agregacion: piezas vendidas por tienda y producto en un anio.
 *   $match  -> solo las ventas del anio
 *   $unwind -> un documento por cada renglon del arreglo Detalle
 *   $group  -> suma de Cantidad por (tienda, producto)
 */
function pipelineVentasPorTiendaProducto(anio) {
  const desde = new Date(Date.UTC(anio, 0, 1));
  const hasta = new Date(Date.UTC(anio + 1, 0, 1));
  return [
    { $match: { Fecha: { $gte: desde, $lt: hasta } } },
    { $unwind: '$Detalle' },
    {
      $group: {
        _id: { IdTienda: '$Tienda.IdTienda', IdProducto: '$Detalle.IdProducto' },
        PiezasVendidas: { $sum: '$Detalle.Cantidad' }
      }
    }
  ];
}

/** Devuelve un Map con clave "IdTienda-IdProducto" -> piezas vendidas en el anio. */
async function obtenerVentasPorTiendaProducto(db, anio) {
  const grupos = await db.collection('ventas').aggregate(pipelineVentasPorTiendaProducto(anio)).toArray();
  const mapa = new Map();
  for (const g of grupos) {
    mapa.set(`${g._id.IdTienda}-${g._id.IdProducto}`, g.PiezasVendidas);
  }
  return mapa;
}

/**
 * Funcion principal del REQ 2.
 * @param db   base de datos de MongoDB (ya conectada)
 * @param anio anio de las ventas que se aplican al inventario (por defecto: anio actual - 1)
 */
async function actualizarInventario(db, anio = ANIO_VENTAS) {
  // 1. Ventas del anio agrupadas por tienda y producto
  const vendidas = await obtenerVentasPorTiendaProducto(db, anio);

  // 2. Recalcular la existencia de cada documento de inventario
  const inventario = await db.collection('inventario').find({}).toArray();
  const idsInventario = new Set(inventario.map(i => i._id));
  const ahora = new Date();
  const operaciones = [];
  const anomalias = [];

  for (const item of inventario) {
    const piezas = vendidas.get(item._id) || 0;
    const nueva = item.ExistenciaInicial - piezas;

    if (nueva < 0) {
      // No se permite existencia negativa: se reporta y no se modifica ese registro
      anomalias.push({ Inventario: item._id, ExistenciaInicial: item.ExistenciaInicial, PiezasVendidas: piezas });
      continue;
    }
    operaciones.push({
      updateOne: {
        filter: { _id: item._id },
        update: { $set: { Existencia: nueva, PiezasVendidas: piezas, AnioAplicado: anio, FechaActualizacion: ahora } }
      }
    });
  }
  if (operaciones.length > 0) {
    await db.collection('inventario').bulkWrite(operaciones);
  }

  // Ventas de productos que no tienen registro de inventario (por ejemplo, productos descontinuados)
  const ventasSinInventario = [...vendidas.keys()].filter(clave => !idsInventario.has(clave));

  // 3. Existencia total por producto = suma de las existencias de todas las tiendas
  const totales = await db.collection('inventario').aggregate([
    {
      $group: {
        _id: '$IdProducto',
        ExistenciaInicial: { $sum: '$ExistenciaInicial' },
        PiezasVendidas: { $sum: '$PiezasVendidas' },
        Existencia: { $sum: '$Existencia' }
      }
    },
    { $sort: { _id: 1 } }
  ]).toArray();

  const operacionesProductos = totales.map(t => ({
    updateOne: { filter: { _id: t._id }, update: { $set: { Existencia: t.Existencia } } }
  }));
  if (operacionesProductos.length > 0) {
    await db.collection('productos').bulkWrite(operacionesProductos);
  }

  return {
    anio,
    registrosInventario: inventario.length,
    registrosActualizados: operaciones.length,
    piezasVendidas: totales.reduce((s, t) => s + t.PiezasVendidas, 0),
    totales,
    anomalias,
    ventasSinInventario
  };
}

/** Muestra el reporte de evidencia: existencia al inicio, ventas y existencia actual por producto. */
async function mostrarReporte(db, resultado) {
  const productos = await db.collection('productos').find({}).toArray();
  const porId = new Map(productos.map(p => [p._id, p]));

  const filas = resultado.totales.map(t => {
    const p = porId.get(t._id) || {};
    return {
      Id: t._id,
      Producto: p.Nombre,
      [`Existencia inicio ${resultado.anio}`]: t.ExistenciaInicial,
      [`Vendidas ${resultado.anio}`]: t.PiezasVendidas,
      'Existencia actual': p.Existencia,
      'Stock minimo': p.StockMinimo
    };
  });
  console.table(filas);

  const inicial = resultado.totales.reduce((s, t) => s + t.ExistenciaInicial, 0);
  const final = productos.reduce((s, p) => s + p.Existencia, 0);
  const cuadra = inicial - resultado.piezasVendidas === final;
  console.log(`Totales: inicio ${inicial} - vendidas ${resultado.piezasVendidas} = ${inicial - resultado.piezasVendidas}`);
  console.log(`Suma de Existencia en productos: ${final}  ->  ${cuadra ? 'CUADRA' : 'NO CUADRA, REVISAR'}`);
}

async function main() {
  try {
    console.log(`\n=== REQ 2 - Actualizar inventario con las ventas de ${ANIO_VENTAS} ===`);
    const db = await conectarMongo();

    const resultado = await actualizarInventario(db);

    console.log(`\nRegistros de inventario revisados: ${resultado.registrosInventario}`);
    console.log(`Registros actualizados:            ${resultado.registrosActualizados}`);
    if (resultado.anomalias.length > 0) {
      console.log('\n[ADVERTENCIA] Registros con existencia negativa (no se modificaron):');
      console.table(resultado.anomalias);
    }
    if (resultado.ventasSinInventario.length > 0) {
      console.log(`\n[ADVERTENCIA] Ventas sin registro de inventario: ${resultado.ventasSinInventario.join(', ')}`);
    }

    console.log('\nExistencia por producto (suma de todas las tiendas):');
    await mostrarReporte(db, resultado);

    const ejemplo = await db.collection('inventario').findOne({ PiezasVendidas: { $gt: 0 } });
    console.log('\nEjemplo de documento en "inventario" despues de la actualizacion:');
    console.log(JSON.stringify(ejemplo, null, 2));
  } catch (error) {
    console.error('\n[ERROR] No se pudo actualizar el inventario:', error.message);
    process.exitCode = 1;
  } finally {
    await cerrarConexiones();
  }
}

if (require.main === module) {
  main();
}

module.exports = { actualizarInventario, obtenerVentasPorTiendaProducto, pipelineVentasPorTiendaProducto };
