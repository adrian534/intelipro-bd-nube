'use strict';
/**
 * REQ 6 - Determinar el nivel de cada cliente: Basico, Frecuente, Preferente o VIP,
 *         con base en sus compras de un anio.
 *
 * CRITERIO (establecido por el equipo): se usan dos de los indicadores sugeridos,
 *   - Cantidad de compras en el anio
 *   - Importe acumulado en el anio
 * El cliente recibe el nivel mas alto en el que cumple LOS DOS minimos:
 *
 *   Nivel        Compras en el anio   Importe acumulado
 *   VIP               30 o mas         $150,000 o mas
 *   Preferente        20 o mas         $100,000 o mas
 *   Frecuente         10 o mas         $40,000 o mas
 *   Basico        (no cumple lo anterior, incluye a quien no compro)
 *
 * Ejemplo: un cliente con 31 compras pero solo $120,000 es Preferente (le falta importe para VIP).
 *
 * La funcion clasificarClientes():
 *   1. Suma con aggregate() las compras y el importe de cada cliente en el anio.
 *   2. Revisa TODOS los clientes (los que no compraron cuentan 0 compras -> Basico).
 *   3. Guarda en cada cliente: Nivel, ComprasAnio, ImporteAnio, UltimaCompra, AnioNivel y FechaNivel.
 *
 * Ejecucion:  node req06_nivel_cliente.js
 */
const { conectarMongo, cerrarConexiones } = require('./conexion');

const ANIO_VENTAS = Number(process.env.ANIO_IMPORTACION) || new Date().getFullYear() - 1;

// De mayor a menor nivel. Se asigna el primero cuyos DOS minimos se cumplen.
const UMBRALES = [
  { nivel: 'VIP', compras: 30, importe: 150000 },
  { nivel: 'Preferente', compras: 20, importe: 100000 },
  { nivel: 'Frecuente', compras: 10, importe: 40000 }
];
const ORDEN_NIVELES = ['VIP', 'Preferente', 'Frecuente', 'Básico'];

/** Regla de nivel: recibe compras e importe del anio y devuelve el nivel. */
function determinarNivel(compras, importe) {
  for (const umbral of UMBRALES) {
    if (compras >= umbral.compras && importe >= umbral.importe) return umbral.nivel;
  }
  return 'Básico';
}

/** Devuelve un Map con IdCliente -> { Compras, Importe, UltimaCompra } del anio. */
async function obtenerComprasPorCliente(db, anio) {
  const desde = new Date(Date.UTC(anio, 0, 1));
  const hasta = new Date(Date.UTC(anio + 1, 0, 1));

  const grupos = await db.collection('ventas').aggregate([
    { $match: { Fecha: { $gte: desde, $lt: hasta } } },   // solo las ventas del anio
    {
      $group: {
        _id: '$Cliente.IdCliente',
        Compras: { $sum: 1 },                              // cantidad de compras
        Importe: { $sum: '$MontoTotal' },                  // importe acumulado
        UltimaCompra: { $max: '$Fecha' }
      }
    }
  ]).toArray();

  return new Map(grupos.map(g => [g._id, g]));
}

/**
 * Funcion principal del REQ 6.
 * @param db   base de datos de MongoDB (ya conectada)
 * @param anio anio de las compras a evaluar (por defecto: anio actual - 1)
 * @returns    arreglo con { Id, Cliente, Compras, Importe, Nivel } de cada cliente
 */
async function clasificarClientes(db, anio = ANIO_VENTAS) {
  const comprasPorCliente = await obtenerComprasPorCliente(db, anio);
  const clientes = await db.collection('clientes').find({}).toArray();
  const ahora = new Date();

  const resultado = [];
  const operaciones = [];

  for (const cliente of clientes) {
    const datos = comprasPorCliente.get(cliente._id);
    const compras = datos ? datos.Compras : 0;
    const importe = datos ? Math.round(datos.Importe * 100) / 100 : 0;
    const nivel = determinarNivel(compras, importe);

    resultado.push({ Id: cliente._id, Cliente: cliente.Nombre, Compras: compras, Importe: importe, Nivel: nivel });
    operaciones.push({
      updateOne: {
        filter: { _id: cliente._id },
        update: {
          $set: {
            Nivel: nivel,
            ComprasAnio: compras,
            ImporteAnio: importe,
            UltimaCompra: datos ? datos.UltimaCompra : null,
            AnioNivel: anio,
            FechaNivel: ahora
          }
        }
      }
    });
  }

  if (operaciones.length > 0) {
    await db.collection('clientes').bulkWrite(operaciones);
  }
  return resultado;
}

async function main() {
  try {
    console.log(`\n=== REQ 6 - Nivel de cada cliente segun sus compras de ${ANIO_VENTAS} ===`);
    console.log('Criterio: el nivel mas alto en el que se cumplen LOS DOS minimos (compras e importe del anio)');
    console.table(UMBRALES.map(u => ({ Nivel: u.nivel, 'Compras minimas': u.compras, 'Importe minimo': u.importe })));
    const db = await conectarMongo();

    const resultado = await clasificarClientes(db);

    console.log('Clientes clasificados (de mayor a menor importe):');
    const ordenado = [...resultado].sort((a, b) => b.Importe - a.Importe);
    console.table(ordenado.map(r => ({
      Id: r.Id,
      Cliente: r.Cliente,
      [`Compras ${ANIO_VENTAS}`]: r.Compras,
      [`Importe ${ANIO_VENTAS}`]: r.Importe,
      Nivel: r.Nivel
    })));

    // Resumen: cuantos clientes hay en cada nivel (aggregate sobre lo guardado)
    const resumen = await db.collection('clientes').aggregate([
      { $group: { _id: '$Nivel', Clientes: { $sum: 1 }, ImporteTotal: { $sum: '$ImporteAnio' } } }
    ]).toArray();
    resumen.sort((a, b) => ORDEN_NIVELES.indexOf(a._id) - ORDEN_NIVELES.indexOf(b._id));
    console.log('Clientes por nivel:');
    console.table(resumen.map(r => ({ Nivel: r._id, Clientes: r.Clientes, 'Importe total': Math.round(r.ImporteTotal) })));

    const ejemplo = await db.collection('clientes').findOne({ Nivel: 'VIP' });
    console.log('Ejemplo de documento en "clientes" despues de clasificar:');
    console.log(JSON.stringify(ejemplo, null, 2));
  } catch (error) {
    console.error('\n[ERROR] No se pudo determinar el nivel de los clientes:', error.message);
    process.exitCode = 1;
  } finally {
    await cerrarConexiones();
  }
}

if (require.main === module) {
  main();
}

module.exports = { clasificarClientes, determinarNivel, obtenerComprasPorCliente, UMBRALES };
