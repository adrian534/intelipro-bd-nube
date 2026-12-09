'use strict';
/**
 * REQ 4 - Revisar la existencia de los productos contra el stock minimo.
 *
 * Reglas del enunciado:
 *   - existencia mayor al stock minimo      -> "OK"
 *   - existencia menor o igual al stock     -> "Reordenar, por Agotarse"
 *   - existencia igual a 0                  -> "Producto Agotado"
 *
 * Por cada producto se guarda: producto, estatus, diferencia (existencia - stock),
 * la fecha en que se hizo el proceso y el usuario que lo ejecuto.
 * El resultado se guarda en una coleccion distinta a productos: "revisiones_stock".
 *
 * Cada ejecucion genera una revision nueva (IdRevision 1, 2, 3...) y las anteriores
 * se conservan, para controlar cada cuando se ejecuta el proceso.
 *
 * Ejecucion:  node req04_revision_stock.js
 *             (opcional) usuario distinto:  $env:USUARIO_PROCESO="gerente01"; node req04_revision_stock.js
 */
const os = require('os');
const { conectarMongo, cerrarConexiones } = require('./conexion');

const COLECCION = 'revisiones_stock';

/** Usuario que ejecuta el proceso: el definido en USUARIO_PROCESO o, si no, el usuario de Windows. */
function usuarioDelProceso() {
  return process.env.USUARIO_PROCESO || os.userInfo().username;
}

/** Regla de estatus. Se revisa primero el 0, porque 0 tambien es menor o igual al stock. */
function determinarEstatus(existencia, stockMinimo) {
  if (existencia === 0) return 'Producto Agotado';
  if (existencia <= stockMinimo) return 'Reordenar, por Agotarse';
  return 'OK';
}

/** Crea la coleccion de revisiones (con sus indices) si todavia no existe. */
async function asegurarColeccion(db) {
  const existentes = await db.listCollections({ name: COLECCION }, { nameOnly: true }).toArray();
  if (existentes.length === 0) {
    await db.createCollection(COLECCION);
    await db.collection(COLECCION).createIndex({ IdRevision: 1, IdProducto: 1 });
    await db.collection(COLECCION).createIndex({ Fecha: -1 });
  }
}

/** Devuelve el numero de la ultima revision (0 si todavia no hay ninguna). Usa $max. */
async function obtenerUltimaRevision(db) {
  await asegurarColeccion(db);
  const resultado = await db.collection(COLECCION).aggregate([
    { $group: { _id: null, ultima: { $max: '$IdRevision' } } }
  ]).toArray();
  return resultado.length > 0 ? resultado[0].ultima : 0;
}

/**
 * Funcion principal del REQ 4.
 * @param db      base de datos de MongoDB (ya conectada)
 * @param usuario usuario que ejecuta el proceso (por defecto, el usuario de Windows)
 * @returns       { idRevision, fecha, usuario, filas }
 */
async function revisarStock(db, usuario = usuarioDelProceso()) {
  const idRevision = (await obtenerUltimaRevision(db)) + 1;
  const fecha = new Date();

  const productos = await db.collection('productos').find({}).toArray();
  productos.sort((a, b) => a._id - b._id);

  const filas = productos.map(p => ({
    _id: `${idRevision}-${p._id}`,
    IdRevision: idRevision,
    Fecha: fecha,
    Usuario: usuario,
    IdProducto: p._id,
    Producto: p.Nombre,
    Existencia: p.Existencia,
    StockMinimo: p.StockMinimo,
    Diferencia: p.Existencia - p.StockMinimo,
    Estatus: determinarEstatus(p.Existencia, p.StockMinimo)
  }));

  if (filas.length > 0) {
    await db.collection(COLECCION).insertMany(filas);
  }
  return { idRevision, fecha, usuario, filas };
}

async function main() {
  try {
    console.log('\n=== REQ 4 - Revision de existencia contra stock minimo ===');
    const db = await conectarMongo();

    const revision = await revisarStock(db);

    console.log(`\nRevision #${revision.idRevision}`);
    console.log(`Fecha:   ${revision.fecha.toISOString()}`);
    console.log(`Usuario: ${revision.usuario}`);

    console.log('\nProductos revisados (primero los de menor diferencia):');
    const ordenadas = [...revision.filas].sort((a, b) => a.Diferencia - b.Diferencia);
    console.table(ordenadas.map(f => ({
      Id: f.IdProducto,
      Producto: f.Producto,
      Existencia: f.Existencia,
      'Stock minimo': f.StockMinimo,
      Diferencia: f.Diferencia,
      Estatus: f.Estatus
    })));

    // Resumen con aggregate: cuantos productos hay en cada estatus en esta revision
    const resumen = await db.collection(COLECCION).aggregate([
      { $match: { IdRevision: revision.idRevision } },
      { $group: { _id: '$Estatus', Productos: { $sum: 1 } } },
      { $sort: { Productos: -1 } }
    ]).toArray();
    console.log('Resumen de la revision:');
    console.table(resumen.map(r => ({ Estatus: r._id, Productos: r.Productos })));

    const revisiones = await db.collection(COLECCION).aggregate([
      { $group: { _id: '$IdRevision', Fecha: { $max: '$Fecha' }, Usuario: { $first: '$Usuario' }, Productos: { $sum: 1 } } },
      { $sort: { _id: 1 } }
    ]).toArray();
    console.log('Historial de revisiones guardadas:');
    console.table(revisiones.map(r => ({ Revision: r._id, Fecha: r.Fecha.toISOString(), Usuario: r.Usuario, Productos: r.Productos })));

    const ejemplo = await db.collection(COLECCION).findOne({ IdRevision: revision.idRevision, Estatus: 'Producto Agotado' });
    console.log('Ejemplo de documento en "revisiones_stock":');
    console.log(JSON.stringify(ejemplo, null, 2));
  } catch (error) {
    console.error('\n[ERROR] No se pudo revisar el stock:', error.message);
    process.exitCode = 1;
  } finally {
    await cerrarConexiones();
  }
}

if (require.main === module) {
  main();
}

module.exports = { revisarStock, determinarEstatus, obtenerUltimaRevision, usuarioDelProceso, COLECCION };
