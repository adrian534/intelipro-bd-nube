'use strict';
/**
 * REQ 9 - Deteccion de productos SIN MOVIMIENTO en un periodo.
 *
 * Un producto "sin movimiento" es el que no se vendio ni una pieza durante el periodo.
 * El informe muestra, para cada uno:
 *   - el producto, su categoria y el proveedor que lo suministra
 *   - su existencia actual
 *   - las campanas de publicidad donde se promueve (y cuales caen dentro del periodo)
 *
 * El informe se muestra en pantalla y tambien se guarda en la coleccion
 * "informes_sin_movimiento" (un documento por informe: periodo, fecha, usuario y productos).
 *
 * Ejecucion:
 *   node req09_sin_movimiento.js                           -> 3 periodos de demostracion
 *   node req09_sin_movimiento.js 2025-07-01 2025-09-30     -> el periodo que indiques (AAAA-MM-DD)
 */
const { conectarMongo, cerrarConexiones } = require('./conexion');
const { usuarioDelProceso } = require('./req04_revision_stock');
const { crearPeriodo } = require('./req08_estadisticas');

const COLECCION = 'informes_sin_movimiento';
const ANIO_VENTAS = Number(process.env.ANIO_IMPORTACION) || new Date().getFullYear() - 1;

/** Crea la coleccion de informes (con su indice) si todavia no existe. */
async function asegurarColeccion(db) {
  const existentes = await db.listCollections({ name: COLECCION }, { nameOnly: true }).toArray();
  if (existentes.length === 0) {
    await db.createCollection(COLECCION);
    await db.collection(COLECCION).createIndex({ FechaGeneracion: -1 });
  }
}

/** Una campana cae dentro del periodo si sus fechas se traslapan con las del periodo. */
function campanaEnPeriodo(campana, periodo) {
  return campana.FechaInicio < periodo.hastaExclusivo && campana.FechaFin >= periodo.desde;
}

/**
 * Funcion principal del REQ 9.
 * @param db      base de datos de MongoDB (ya conectada)
 * @param periodo creado con crearPeriodo()
 * @param usuario usuario que ejecuta el proceso
 * @returns       el informe (tambien guardado en "informes_sin_movimiento")
 */
async function detectarProductosSinMovimiento(db, periodo, usuario = usuarioDelProceso()) {
  await asegurarColeccion(db);

  // 1. Productos que SI se vendieron en el periodo
  const vendidos = await db.collection('ventas').aggregate([
    { $match: { Fecha: { $gte: periodo.desde, $lt: periodo.hastaExclusivo } } },
    { $unwind: '$Detalle' },
    { $group: { _id: '$Detalle.IdProducto', Piezas: { $sum: '$Detalle.Cantidad' } } }
  ]).toArray();
  const idsVendidos = new Set(vendidos.map(v => v._id));

  // 2. Productos que NO aparecen entre los vendidos, con su informacion
  const productos = await db.collection('productos').find({}).toArray();
  const campanas = await db.collection('campanas').find({}).toArray();
  const campanaPorNombre = new Map(campanas.map(c => [c.Nombre, c]));

  const sinMovimiento = productos
    .filter(p => !idsVendidos.has(p._id))
    .sort((a, b) => a._id - b._id)
    .map(p => ({
      IdProducto: p._id,
      Producto: p.Nombre,
      Categoria: p.Categoria,
      Proveedor: { IdProveedor: p.IdProveedor, Empresa: p.Proveedor },
      Existencia: p.Existencia,
      Campanas: (p.Campanas || []).map(nombre => {
        const campana = campanaPorNombre.get(nombre);
        return {
          Nombre: nombre,
          FechaInicio: campana ? campana.FechaInicio : null,
          FechaFin: campana ? campana.FechaFin : null,
          EnElPeriodo: campana ? campanaEnPeriodo(campana, periodo) : false
        };
      })
    }));

  // 3. Guardar el informe (numero consecutivo)
  const maximo = await db.collection(COLECCION).aggregate([
    { $group: { _id: null, ultimo: { $max: '$_id' } } }
  ]).toArray();
  const informe = {
    _id: (maximo.length > 0 ? maximo[0].ultimo : 0) + 1,
    Periodo: { Etiqueta: periodo.etiqueta, Desde: periodo.desde, Hasta: periodo.hasta },
    FechaGeneracion: new Date(),
    Usuario: usuario,
    ProductosRevisados: productos.length,
    ProductosSinMovimiento: sinMovimiento.length,
    Productos: sinMovimiento
  };
  await db.collection(COLECCION).insertOne(informe);
  return informe;
}

const dia = fecha => fecha.toISOString().slice(0, 10);

function mostrarInforme(informe) {
  console.log(`\nInforme #${informe._id} - Periodo: ${informe.Periodo.Etiqueta} (${dia(informe.Periodo.Desde)} a ${dia(informe.Periodo.Hasta)})`);
  console.log(`Generado: ${informe.FechaGeneracion.toISOString()} por ${informe.Usuario}`);
  console.log(`Productos revisados: ${informe.ProductosRevisados} | Sin movimiento: ${informe.ProductosSinMovimiento}`);

  if (informe.Productos.length === 0) {
    console.log('Todos los productos tuvieron ventas en este periodo.');
    return;
  }
  console.table(informe.Productos.map(p => ({
    Id: p.IdProducto,
    Producto: p.Producto,
    Categoria: p.Categoria,
    Proveedor: p.Proveedor.Empresa,
    Existencia: p.Existencia,
    'Campanas donde se promueve': p.Campanas.map(c => c.Nombre).join(', ') || '-',
    'Campanas dentro del periodo': p.Campanas.filter(c => c.EnElPeriodo).map(c => c.Nombre).join(', ') || '-'
  })));
}

async function main() {
  try {
    const [desdeArg, hastaArg] = process.argv.slice(2);
    console.log('\n=== REQ 9 - Deteccion de productos sin movimiento ===');
    const db = await conectarMongo();

    const periodos = desdeArg && hastaArg
      ? [crearPeriodo(`${desdeArg} a ${hastaArg}`, desdeArg, hastaArg)]
      : [
          crearPeriodo(`Anio ${ANIO_VENTAS}`, `${ANIO_VENTAS}-01-01`, `${ANIO_VENTAS}-12-31`),
          crearPeriodo(`Segundo semestre ${ANIO_VENTAS}`, `${ANIO_VENTAS}-07-01`, `${ANIO_VENTAS}-12-31`),
          crearPeriodo(`Septiembre ${ANIO_VENTAS}`, `${ANIO_VENTAS}-09-01`, `${ANIO_VENTAS}-09-30`)
        ];

    for (const periodo of periodos) {
      const informe = await detectarProductosSinMovimiento(db, periodo);
      mostrarInforme(informe);
    }

    const ultimo = await db.collection(COLECCION).find({}).toArray();
    ultimo.sort((a, b) => b._id - a._id);
    console.log('\nEjemplo de documento en "informes_sin_movimiento" (el ultimo informe):');
    console.log(JSON.stringify(ultimo[0], null, 2));
  } catch (error) {
    console.error('\n[ERROR] No se pudo generar el informe:', error.message);
    process.exitCode = 1;
  } finally {
    await cerrarConexiones();
  }
}

if (require.main === module) {
  main();
}

module.exports = { detectarProductosSinMovimiento, campanaEnPeriodo, COLECCION };
