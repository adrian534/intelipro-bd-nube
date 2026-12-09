'use strict';
/**
 * REQ 7 - Evaluacion de la tienda por parte del cliente.
 *
 * Se guarda en la coleccion "evaluaciones" (la misma donde el REQ 1 importo las
 * evaluaciones historicas). Cada evaluacion guarda:
 *   - la tienda que se evalua, el cliente que evalua y la fecha de la evaluacion
 *   - la calificacion (ponderacion de 1 a 5) de cada criterio
 *   - el vendedor evaluado (solo compras fisicas) y el proceso de compra en linea (solo compras en linea)
 *
 * La evaluacion siempre esta ligada a una venta: de la venta se toman la tienda,
 * el cliente, el vendedor y el tipo (Fisica / En linea), asi no se capturan mal.
 *
 * Criterios:
 *   Compra fisica (tienda y vendedor): Precio, Calidad, Garantia, Reputacion, Soporte, Atencion, FormasPago
 *   Compra en linea: los anteriores + proceso de compra en linea: SeguridadEntrega, RapidezEnvio, Devolucion
 *
 * Reglas: calificaciones enteras de 1 a 5, todos los criterios del tipo de compra son
 * obligatorios, y cada venta solo se puede evaluar una vez.
 *
 * Ejecucion:  node req07_evaluacion_tienda.js
 *             (hace una demostracion: registra una evaluacion fisica y una en linea,
 *              prueba las validaciones y muestra promedios)
 */
const { conectarMongo, cerrarConexiones } = require('./conexion');

const COLECCION = 'evaluaciones';

const CRITERIOS_TIENDA_Y_VENDEDOR = ['Precio', 'Calidad', 'Garantia', 'Reputacion', 'Soporte', 'Atencion', 'FormasPago'];
const CRITERIOS_COMPRA_EN_LINEA = ['SeguridadEntrega', 'RapidezEnvio', 'Devolucion'];
const CALIFICACION_MINIMA = 1;
const CALIFICACION_MAXIMA = 5;

/** Criterios que aplican segun el tipo de venta. */
function criteriosDelTipo(tipo) {
  return tipo === 'En línea'
    ? [...CRITERIOS_TIENDA_Y_VENDEDOR, ...CRITERIOS_COMPRA_EN_LINEA]
    : CRITERIOS_TIENDA_Y_VENDEDOR;
}

/** Valida las calificaciones; lanza un error claro si algo no cumple. */
function validarCalificaciones(tipo, calificaciones) {
  if (!calificaciones || typeof calificaciones !== 'object') {
    throw new Error('Debes enviar las calificaciones como un objeto { Criterio: valor }.');
  }
  const requeridos = criteriosDelTipo(tipo);

  for (const criterio of requeridos) {
    if (calificaciones[criterio] === undefined) {
      throw new Error(`Falta el criterio "${criterio}".`);
    }
  }
  for (const [criterio, valor] of Object.entries(calificaciones)) {
    if (!requeridos.includes(criterio)) {
      throw new Error(`El criterio "${criterio}" no aplica para una compra de tipo "${tipo}".`);
    }
    if (!Number.isInteger(valor) || valor < CALIFICACION_MINIMA || valor > CALIFICACION_MAXIMA) {
      throw new Error(`"${criterio}" debe ser un entero de ${CALIFICACION_MINIMA} a ${CALIFICACION_MAXIMA} (se recibio: ${valor}).`);
    }
  }
}

/**
 * Funcion principal del REQ 7: registra la evaluacion de una venta.
 * @param db   base de datos de MongoDB (ya conectada)
 * @param datos { idVenta, calificaciones, comentario }
 * @returns    el documento de evaluacion guardado
 */
async function registrarEvaluacion(db, { idVenta, calificaciones, comentario = null }) {
  // 1. La venta debe existir; de ahi salen tienda, cliente, vendedor y tipo
  const venta = await db.collection('ventas').findOne({ _id: idVenta });
  if (!venta) {
    throw new Error(`La venta ${idVenta} no existe.`);
  }

  // 2. Una sola evaluacion por venta
  const previa = await db.collection(COLECCION).findOne({ IdVenta: idVenta });
  if (previa) {
    throw new Error(`La venta ${idVenta} ya fue evaluada (evaluacion ${previa._id}).`);
  }

  // 3. Validar las calificaciones segun el tipo de compra
  validarCalificaciones(venta.Tipo, calificaciones);
  const ordenadas = {};
  for (const criterio of criteriosDelTipo(venta.Tipo)) {
    ordenadas[criterio] = calificaciones[criterio];
  }

  // 4. Numero consecutivo de la evaluacion
  const maximo = await db.collection(COLECCION).aggregate([
    { $group: { _id: null, ultimo: { $max: '$_id' } } }
  ]).toArray();
  const idEvaluacion = (maximo.length > 0 ? maximo[0].ultimo : 0) + 1;

  // 5. Guardar
  const evaluacion = {
    _id: idEvaluacion,
    IdVenta: venta._id,
    Tipo: venta.Tipo,
    Fecha: new Date(),
    Tienda: { IdTienda: venta.Tienda.IdTienda, Nombre: venta.Tienda.Nombre },
    Cliente: venta.Cliente,
    Empleado: venta.Empleado,            // vendedor evaluado (null en compras en linea)
    Calificaciones: ordenadas,
    Comentario: comentario
  };
  await db.collection(COLECCION).insertOne(evaluacion);
  return evaluacion;
}

/** Busca dos ventas fisicas y una en linea que todavia no tienen evaluacion (la segunda fisica sirve para las pruebas de validacion). */
async function buscarVentasSinEvaluar(db) {
  const evaluadas = await db.collection(COLECCION).find({}, { projection: { IdVenta: 1 } }).toArray();
  const ids = evaluadas.map(e => e.IdVenta);
  const ventas = await db.collection('ventas').find({ _id: { $nin: ids } }).toArray();
  ventas.sort((a, b) => a._id - b._id);
  const fisicas = ventas.filter(v => v.Tipo === 'Física');
  return {
    fisica: fisicas[0],
    fisicaPrueba: fisicas[1],
    enLinea: ventas.find(v => v.Tipo === 'En línea')
  };
}

const prom = valor => (typeof valor === 'number' ? Number(valor.toFixed(2)) : '-');

async function main() {
  try {
    console.log('\n=== REQ 7 - Evaluacion de la tienda por el cliente ===');
    const db = await conectarMongo();
    await db.collection(COLECCION).createIndex({ IdVenta: 1 }, { unique: true });   // una evaluacion por venta

    const { fisica, fisicaPrueba, enLinea } = await buscarVentasSinEvaluar(db);
    if (!fisica || !fisicaPrueba || !enLinea) {
      throw new Error('No hay ventas sin evaluar para la demostracion.');
    }

    // --- Demostracion 1: compra fisica (tienda + vendedor) ---
    console.log(`\n1) Evaluacion de la venta fisica ${fisica._id} (vendedor: ${fisica.Empleado.Nombre})`);
    const evalFisica = await registrarEvaluacion(db, {
      idVenta: fisica._id,
      calificaciones: { Precio: 5, Calidad: 4, Garantia: 4, Reputacion: 5, Soporte: 4, Atencion: 5, FormasPago: 5 },
      comentario: 'Excelente atencion del vendedor'
    });
    console.log(`   Guardada: evaluacion ${evalFisica._id} | tienda ${evalFisica.Tienda.Nombre} | cliente ${evalFisica.Cliente.Nombre}`);

    // --- Demostracion 2: compra en linea (incluye el proceso de compra en linea) ---
    console.log(`\n2) Evaluacion de la venta en linea ${enLinea._id}`);
    const evalLinea = await registrarEvaluacion(db, {
      idVenta: enLinea._id,
      calificaciones: {
        Precio: 4, Calidad: 5, Garantia: 4, Reputacion: 4, Soporte: 3, Atencion: 4, FormasPago: 5,
        SeguridadEntrega: 4, RapidezEnvio: 3, Devolucion: 4
      },
      comentario: 'El envio tardo un poco mas de lo esperado'
    });
    console.log(`   Guardada: evaluacion ${evalLinea._id} | tienda ${evalLinea.Tienda.Nombre} | cliente ${evalLinea.Cliente.Nombre}`);

    // --- Demostracion 3: validaciones ---
    console.log('\n3) Pruebas de validacion (deben rechazarse):');
    const pruebas = [
      ['Calificacion fuera de rango (Precio = 7)', { idVenta: fisicaPrueba._id, calificaciones: { Precio: 7, Calidad: 4, Garantia: 4, Reputacion: 5, Soporte: 4, Atencion: 5, FormasPago: 5 } }],
      ['Venta ya evaluada', { idVenta: evalFisica.IdVenta, calificaciones: evalFisica.Calificaciones }],
      ['Criterio de envio en una compra fisica', { idVenta: fisicaPrueba._id, calificaciones: { ...evalFisica.Calificaciones, RapidezEnvio: 4 } }],
      ['Venta que no existe', { idVenta: 999999, calificaciones: evalFisica.Calificaciones }]
    ];
    for (const [nombre, datos] of pruebas) {
      try {
        await registrarEvaluacion(db, datos);
        console.log(`   [FALLO] ${nombre}: se acepto y no debia`);
      } catch (error) {
        console.log(`   [RECHAZADA] ${nombre} -> ${error.message}`);
      }
    }

    // --- Promedios con aggregate ---
    const porTipo = await db.collection(COLECCION).aggregate([
      {
        $group: {
          _id: '$Tipo',
          Evaluaciones: { $sum: 1 },
          Precio: { $avg: '$Calificaciones.Precio' },
          Calidad: { $avg: '$Calificaciones.Calidad' },
          Atencion: { $avg: '$Calificaciones.Atencion' },
          SeguridadEntrega: { $avg: '$Calificaciones.SeguridadEntrega' },
          RapidezEnvio: { $avg: '$Calificaciones.RapidezEnvio' },
          Devolucion: { $avg: '$Calificaciones.Devolucion' }
        }
      }
    ]).toArray();
    console.log('\nPromedio de calificaciones por tipo de compra:');
    console.table(porTipo.map(r => ({
      Tipo: r._id, Evaluaciones: r.Evaluaciones, Precio: prom(r.Precio), Calidad: prom(r.Calidad), Atencion: prom(r.Atencion),
      'Seguridad entrega': prom(r.SeguridadEntrega), 'Rapidez envio': prom(r.RapidezEnvio), Devolucion: prom(r.Devolucion)
    })));

    const porTienda = await db.collection(COLECCION).aggregate([
      {
        $group: {
          _id: '$Tienda.Nombre',
          Evaluaciones: { $sum: 1 },
          Precio: { $avg: '$Calificaciones.Precio' },
          Calidad: { $avg: '$Calificaciones.Calidad' },
          Atencion: { $avg: '$Calificaciones.Atencion' }
        }
      },
      { $sort: { Evaluaciones: -1 } }
    ]).toArray();
    console.log('Promedio de calificaciones por tienda:');
    console.table(porTienda.map(r => ({
      Tienda: r._id, Evaluaciones: r.Evaluaciones, Precio: prom(r.Precio), Calidad: prom(r.Calidad), Atencion: prom(r.Atencion)
    })));

    console.log('Ejemplo de documento en "evaluaciones" (compra en linea):');
    console.log(JSON.stringify(evalLinea, null, 2));
  } catch (error) {
    console.error('\n[ERROR] No se pudo registrar la evaluacion:', error.message);
    process.exitCode = 1;
  } finally {
    await cerrarConexiones();
  }
}

if (require.main === module) {
  main();
}

module.exports = { registrarEvaluacion, validarCalificaciones, criteriosDelTipo, buscarVentasSinEvaluar };
