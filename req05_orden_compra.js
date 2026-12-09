'use strict';
/**
 * REQ 5 - Registrar las ordenes de compra a proveedores.
 *
 * Usa la informacion de dos requerimientos anteriores:
 *   - REQ 4: ultima revision de stock -> productos con estatus distinto de "OK"
 *            ("Reordenar, por Agotarse" o "Producto Agotado").
 *   - REQ 3: clasificacion de venta del producto (Baja, Media, Alta, Muy alta).
 *
 * Como se calcula la cantidad a solicitar:
 *   NivelObjetivo = StockMinimo x Factor (segun la clasificacion de venta)
 *   Cantidad      = NivelObjetivo - Existencia
 *
 *   Clasificacion   Factor
 *   Baja              2     (se vende poco: no conviene acumular)
 *   Media             3
 *   Alta              4
 *   Muy alta          5     (se vende mucho: se mantiene mas colchon)
 *
 * Se genera UNA orden por proveedor, con todos sus productos en el arreglo Detalle.
 * Cada orden tiene un estatus: "Pendiente" (no se ha atendido) o "Atendida".
 *
 * No se vuelve a pedir un producto que ya tiene una orden pendiente o que ya se
 * incluyo en una orden de la misma revision (evita ordenes duplicadas).
 *
 * Ejecucion:
 *   node req05_orden_compra.js            -> genera las ordenes de la ultima revision
 *   node req05_orden_compra.js atender 1  -> marca la orden 1 como "Atendida"
 */
const { conectarMongo, cerrarConexiones } = require('./conexion');
const { obtenerUltimaRevision, usuarioDelProceso, COLECCION: COLECCION_REVISIONES } = require('./req04_revision_stock');

const COLECCION = 'ordenes_compra';

const FACTOR_POR_CLASIFICACION = { Baja: 2, Media: 3, Alta: 4, 'Muy alta': 5 };

/** Calcula el nivel objetivo y la cantidad a pedir para un producto. */
function calcularCantidad(existencia, stockMinimo, clasificacion) {
  const factor = FACTOR_POR_CLASIFICACION[clasificacion];
  const nivelObjetivo = stockMinimo * factor;
  return { factor, nivelObjetivo, cantidad: Math.max(0, nivelObjetivo - existencia) };
}

/** Crea la coleccion de ordenes (con sus indices) si todavia no existe. */
async function asegurarColeccion(db) {
  const existentes = await db.listCollections({ name: COLECCION }, { nameOnly: true }).toArray();
  if (existentes.length === 0) {
    await db.createCollection(COLECCION);
    await db.collection(COLECCION).createIndex({ Estatus: 1 });
    await db.collection(COLECCION).createIndex({ 'Proveedor.IdProveedor': 1 });
  }
}

/**
 * Funcion principal del REQ 5: genera las ordenes de compra de la ultima revision de stock.
 * @returns { idRevision, ordenes, omitidos }
 */
async function generarOrdenesCompra(db, usuario = usuarioDelProceso()) {
  // 1. Ultima revision de stock (REQ 4)
  const idRevision = await obtenerUltimaRevision(db);
  if (idRevision === 0) {
    throw new Error('Todavia no hay revisiones de stock. Ejecuta primero el REQ 4 (node req04_revision_stock.js).');
  }
  const porPedir = await db.collection(COLECCION_REVISIONES)
    .find({ IdRevision: idRevision, Estatus: { $ne: 'OK' } }).toArray();

  await asegurarColeccion(db);
  if (porPedir.length === 0) {
    return { idRevision, ordenes: [], omitidos: [] };
  }

  // 2. Clasificacion y proveedor de cada producto (REQ 3 y datos importados)
  const ids = porPedir.map(f => f.IdProducto);
  const productos = await db.collection('productos').find({ _id: { $in: ids } }).toArray();
  const productoPorId = new Map(productos.map(p => [p._id, p]));

  // 3. Productos que ya estan pedidos (orden pendiente, o ya incluidos en esta revision)
  const previas = await db.collection(COLECCION)
    .find({ $or: [{ Estatus: 'Pendiente' }, { IdRevision: idRevision }] }).toArray();
  const yaPedidos = new Set();
  for (const orden of previas) {
    for (const renglon of orden.Detalle) yaPedidos.add(renglon.IdProducto);
  }

  // 4. Armar los renglones y agruparlos por proveedor
  const porProveedor = new Map();
  const omitidos = [];
  for (const fila of porPedir) {
    const producto = productoPorId.get(fila.IdProducto);
    if (!producto || !producto.Clasificacion) {
      throw new Error(`El producto ${fila.IdProducto} no tiene Clasificacion. Ejecuta primero el REQ 3 (node req03_clasificacion.js).`);
    }
    if (yaPedidos.has(fila.IdProducto)) {
      omitidos.push({ IdProducto: fila.IdProducto, Producto: fila.Producto });
      continue;
    }
    const { factor, nivelObjetivo, cantidad } = calcularCantidad(fila.Existencia, fila.StockMinimo, producto.Clasificacion);
    if (cantidad <= 0) continue;

    if (!porProveedor.has(producto.IdProveedor)) {
      porProveedor.set(producto.IdProveedor, { Proveedor: { IdProveedor: producto.IdProveedor, Empresa: producto.Proveedor }, Detalle: [] });
    }
    porProveedor.get(producto.IdProveedor).Detalle.push({
      IdProducto: fila.IdProducto,
      Nombre: fila.Producto,
      Clasificacion: producto.Clasificacion,
      EstatusRevision: fila.Estatus,
      Existencia: fila.Existencia,
      StockMinimo: fila.StockMinimo,
      Factor: factor,
      NivelObjetivo: nivelObjetivo,
      CantidadSolicitada: cantidad
    });
  }

  // 5. Crear las ordenes (numero consecutivo, estatus Pendiente)
  const maximo = await db.collection(COLECCION).aggregate([
    { $group: { _id: null, ultimo: { $max: '$_id' } } }
  ]).toArray();
  let siguiente = (maximo.length > 0 ? maximo[0].ultimo : 0) + 1;

  const fecha = new Date();
  const ordenes = [];
  for (const { Proveedor, Detalle } of porProveedor.values()) {
    ordenes.push({
      _id: siguiente++,
      Fecha: fecha,
      Usuario: usuario,
      IdRevision: idRevision,
      Proveedor,
      Estatus: 'Pendiente',
      FechaAtencion: null,
      Detalle,
      TotalPiezas: Detalle.reduce((suma, r) => suma + r.CantidadSolicitada, 0)
    });
  }
  if (ordenes.length > 0) {
    await db.collection(COLECCION).insertMany(ordenes);
  }
  return { idRevision, ordenes, omitidos };
}

/** Marca una orden como "Atendida". Devuelve false si no existe o ya estaba atendida. */
async function marcarOrdenAtendida(db, idOrden, usuario = usuarioDelProceso()) {
  await asegurarColeccion(db);
  const resultado = await db.collection(COLECCION).updateOne(
    { _id: idOrden, Estatus: 'Pendiente' },
    { $set: { Estatus: 'Atendida', FechaAtencion: new Date(), UsuarioAtencion: usuario } }
  );
  return resultado.matchedCount === 1;
}

/** Muestra todas las ordenes guardadas con su estatus. */
async function mostrarOrdenes(db) {
  const ordenes = await db.collection(COLECCION).find({}).toArray();
  ordenes.sort((a, b) => a._id - b._id);
  console.log('Ordenes de compra guardadas:');
  console.table(ordenes.map(o => ({
    Orden: o._id,
    Fecha: o.Fecha.toISOString().slice(0, 10),
    Proveedor: o.Proveedor.Empresa,
    Productos: o.Detalle.length,
    'Piezas a solicitar': o.TotalPiezas,
    Estatus: o.Estatus
  })));
}

async function main() {
  try {
    const [accion, argumento] = process.argv.slice(2);
    const db = await conectarMongo();

    if (accion === 'atender') {
      const idOrden = Number(argumento);
      console.log(`\n=== REQ 5 - Marcar la orden ${idOrden} como atendida ===`);
      const ok = await marcarOrdenAtendida(db, idOrden);
      console.log(ok ? `Orden ${idOrden} marcada como "Atendida".` : `No se pudo: la orden ${idOrden} no existe o ya estaba atendida.`);
      await mostrarOrdenes(db);
      return;
    }

    console.log('\n=== REQ 5 - Ordenes de compra a proveedores ===');
    const { idRevision, ordenes, omitidos } = await generarOrdenesCompra(db);
    console.log(`Revision de stock utilizada: #${idRevision}`);

    if (ordenes.length === 0) {
      console.log('No se generaron ordenes nuevas.');
    } else {
      console.log(`\nOrdenes generadas: ${ordenes.length}`);
      console.table(ordenes.flatMap(o => o.Detalle.map(r => ({
        Orden: o._id,
        Proveedor: o.Proveedor.Empresa,
        Producto: r.Nombre,
        Clasificacion: r.Clasificacion,
        'Estatus revision': r.EstatusRevision,
        Existencia: r.Existencia,
        'Stock minimo': r.StockMinimo,
        Factor: r.Factor,
        'Nivel objetivo': r.NivelObjetivo,
        'Cantidad a pedir': r.CantidadSolicitada
      }))));
    }
    if (omitidos.length > 0) {
      console.log('Productos omitidos porque ya tienen una orden pendiente o ya se pidieron en esta revision:');
      console.table(omitidos);
    }

    await mostrarOrdenes(db);

    if (ordenes.length > 0) {
      console.log('Ejemplo de documento en "ordenes_compra":');
      console.log(JSON.stringify(ordenes[0], null, 2));
    }
  } catch (error) {
    console.error('\n[ERROR] No se pudo procesar la orden de compra:', error.message);
    process.exitCode = 1;
  } finally {
    await cerrarConexiones();
  }
}

if (require.main === module) {
  main();
}

module.exports = { generarOrdenesCompra, marcarOrdenAtendida, calcularCantidad, FACTOR_POR_CLASIFICACION, COLECCION };
