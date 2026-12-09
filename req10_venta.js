'use strict';
/**
 * REQ 10 - Proceso de venta y emision de comprobante.
 *
 * La funcion registrarVenta() la puede usar un CLIENTE EN LINEA o un VENDEDOR FISICO.
 * En ambos casos recibe un arreglo de productos solicitados: [{ idProducto, cantidad }, ...]
 *
 * El proceso, dentro de UNA transaccion (si algo falla, no se guarda nada):
 *   1. Descuenta la existencia de la tienda (coleccion inventario) con un update condicional:
 *      solo descuenta si la existencia alcanza ($gte). Asi nunca queda existencia negativa.
 *   2. Descuenta la existencia total del producto (clave Existencia en productos).
 *   3. Obtiene el numero consecutivo de la venta (coleccion contadores).
 *   4. Registra la venta con su detalle (coleccion ventas, mismo formato que las importadas).
 *   5. Emite el comprobante (coleccion comprobantes) y lo imprime.
 *
 * Reglas:
 *   - Venta FISICA: requiere el vendedor (activo, de la misma tienda). Comision = monto x % de la zona.
 *   - Venta EN LINEA: no lleva vendedor ni comision.
 *   - Impuesto aplicado = monto total x 4.3 % (igual que en las ventas importadas).
 *
 * Ejecucion:  node req10_venta.js    (hace una demostracion con ventas de ejemplo)
 */
const { conectarMongo, cerrarConexiones } = require('./conexion');
const { usuarioDelProceso } = require('./req04_revision_stock');
const { TASA_IMPUESTO } = require('./req08_estadisticas');

const FORMAS_PAGO = {
  'Física': ['Efectivo', 'Tarjeta de Crédito', 'Tarjeta de Débito'],
  'En línea': ['Tarjeta de Crédito', 'Tarjeta de Débito', 'Transferencia', 'PayPal']
};
const redondear = n => Math.round(n * 100) / 100;

/** Error de regla de negocio (datos invalidos, sin existencia, etc.). */
class ErrorVenta extends Error {}

/**
 * Valida y normaliza la solicitud. Une los productos repetidos sumando su cantidad.
 * solicitud = { tipo, idCliente, idTienda, idEmpleado, formaPago, productos: [{ idProducto, cantidad }] }
 */
function validarSolicitud(solicitud) {
  const s = solicitud || {};
  if (s.tipo !== 'Física' && s.tipo !== 'En línea') {
    throw new ErrorVenta('El tipo de venta debe ser "Física" o "En línea".');
  }
  if (!Number.isInteger(s.idCliente)) throw new ErrorVenta('Falta el cliente (idCliente).');
  if (!Number.isInteger(s.idTienda)) throw new ErrorVenta('Falta la tienda (idTienda).');
  if (s.tipo === 'Física' && !Number.isInteger(s.idEmpleado)) {
    throw new ErrorVenta('Una venta física requiere el vendedor (idEmpleado).');
  }
  if (s.tipo === 'En línea' && s.idEmpleado !== undefined && s.idEmpleado !== null) {
    throw new ErrorVenta('Una venta en línea no lleva vendedor.');
  }
  if (!FORMAS_PAGO[s.tipo].includes(s.formaPago)) {
    throw new ErrorVenta(`Forma de pago no válida para una venta ${s.tipo}. Opciones: ${FORMAS_PAGO[s.tipo].join(', ')}.`);
  }
  if (!Array.isArray(s.productos) || s.productos.length === 0) {
    throw new ErrorVenta('Debes enviar al menos un producto en el arreglo "productos".');
  }

  const cantidades = new Map();
  for (const p of s.productos) {
    if (!p || !Number.isInteger(p.idProducto)) throw new ErrorVenta('Cada producto debe traer su idProducto.');
    if (!Number.isInteger(p.cantidad) || p.cantidad <= 0) {
      throw new ErrorVenta(`La cantidad del producto ${p.idProducto} debe ser un entero mayor que 0.`);
    }
    cantidades.set(p.idProducto, (cantidades.get(p.idProducto) || 0) + p.cantidad);
  }
  return {
    tipo: s.tipo,
    idCliente: s.idCliente,
    idTienda: s.idTienda,
    idEmpleado: s.tipo === 'Física' ? s.idEmpleado : null,
    formaPago: s.formaPago,
    productos: [...cantidades.entries()].map(([idProducto, cantidad]) => ({ idProducto, cantidad }))
  };
}

/** Crea las colecciones comprobantes y contadores si todavia no existen (fuera de la transaccion). */
async function asegurarColecciones(db) {
  const existentes = (await db.listCollections({}, { nameOnly: true }).toArray()).map(c => c.name);
  for (const nombre of ['comprobantes', 'contadores']) {
    if (!existentes.includes(nombre)) await db.createCollection(nombre);
  }
}

/** Siguiente numero de venta: consecutivo despues de la ultima venta registrada. */
async function siguienteNumeroVenta(db, session) {
  const contadores = db.collection('contadores');
  const existente = await contadores.findOne({ _id: 'ventas' }, { session });
  if (!existente) {
    const maximo = await db.collection('ventas').aggregate(
      [{ $group: { _id: null, ultimo: { $max: '$_id' } } }], { session }).toArray();
    await contadores.insertOne({ _id: 'ventas', Valor: maximo.length > 0 ? maximo[0].ultimo : 0 }, { session });
  }
  const actualizado = await contadores.findOneAndUpdate(
    { _id: 'ventas' }, { $inc: { Valor: 1 } }, { returnDocument: 'after', session });
  return actualizado.Valor;
}

/**
 * Funcion principal del REQ 10.
 * @param db        base de datos de MongoDB (ya conectada)
 * @param solicitud { tipo, idCliente, idTienda, idEmpleado, formaPago, productos: [{ idProducto, cantidad }] }
 * @returns         { venta, comprobante }
 */
async function registrarVenta(db, solicitud, usuario = usuarioDelProceso()) {
  const s = validarSolicitud(solicitud);
  await asegurarColecciones(db);

  // --- Lecturas y validaciones (fuera de la transaccion) ---
  const cliente = await db.collection('clientes').findOne({ _id: s.idCliente });
  if (!cliente || !cliente.Activo) throw new ErrorVenta(`El cliente ${s.idCliente} no existe o no está activo.`);

  const tienda = await db.collection('tiendas').findOne({ _id: s.idTienda });
  if (!tienda) throw new ErrorVenta(`La tienda ${s.idTienda} no existe.`);

  let empleado = null;
  if (s.tipo === 'Física') {
    empleado = await db.collection('empleados').findOne({ _id: s.idEmpleado });
    if (!empleado || !empleado.Activo || empleado.Puesto !== 'Vendedor') {
      throw new ErrorVenta(`El empleado ${s.idEmpleado} no es un vendedor activo.`);
    }
    if (empleado.IdTienda !== s.idTienda) {
      throw new ErrorVenta(`El vendedor ${empleado.Nombre} no pertenece a la tienda ${tienda.Nombre}.`);
    }
  }

  const productos = await db.collection('productos').find({ _id: { $in: s.productos.map(p => p.idProducto) } }).toArray();
  const productoPorId = new Map(productos.map(p => [p._id, p]));
  const detalle = s.productos.map(p => {
    const producto = productoPorId.get(p.idProducto);
    if (!producto || !producto.Activo) throw new ErrorVenta(`El producto ${p.idProducto} no existe o no está activo.`);
    return {
      IdProducto: producto._id,
      Nombre: producto.Nombre,
      Cantidad: p.cantidad,
      PrecioUnitario: producto.Precio,
      Subtotal: redondear(p.cantidad * producto.Precio)
    };
  });

  const montoTotal = redondear(detalle.reduce((suma, r) => suma + r.Subtotal, 0));
  const montoComision = s.tipo === 'Física' ? redondear(montoTotal * tienda.PorcentajeComision / 100) : 0;
  const impuesto = redondear(montoTotal * TASA_IMPUESTO);

  // --- Transaccion: todo se guarda o no se guarda nada ---
  let resultado = null;
  const session = db.client.startSession();
  try {
    await session.withTransaction(async () => {
      // 1 y 2. Descontar existencia (tienda y total del producto)
      for (const renglon of detalle) {
        const enTienda = await db.collection('inventario').updateOne(
          { _id: `${s.idTienda}-${renglon.IdProducto}`, Existencia: { $gte: renglon.Cantidad } },
          { $inc: { Existencia: -renglon.Cantidad } },
          { session });
        if (enTienda.matchedCount === 0) {
          throw new ErrorVenta(`Existencia insuficiente de "${renglon.Nombre}" en ${tienda.Nombre} (se solicitaron ${renglon.Cantidad}).`);
        }
        await db.collection('productos').updateOne(
          { _id: renglon.IdProducto }, { $inc: { Existencia: -renglon.Cantidad } }, { session });
      }

      // 3. Numero consecutivo y fecha
      const idVenta = await siguienteNumeroVenta(db, session);
      const fecha = new Date();

      // 4. Venta con su detalle
      const venta = {
        _id: idVenta,
        Fecha: fecha,
        Tipo: s.tipo,
        FormaPago: s.formaPago,
        MontoTotal: montoTotal,
        MontoComision: montoComision,
        Impuesto: impuesto,
        Cliente: { IdCliente: cliente._id, Nombre: cliente.Nombre },
        Tienda: { IdTienda: tienda._id, Nombre: tienda.Nombre, Zona: tienda.Zona },
        Empleado: empleado ? { IdEmpleado: empleado._id, Nombre: empleado.Nombre } : null,
        Detalle: detalle
      };
      await db.collection('ventas').insertOne(venta, { session });

      // 5. Comprobante
      const comprobante = {
        _id: idVenta,
        Folio: `INT-${fecha.getUTCFullYear()}-${String(idVenta).padStart(6, '0')}`,
        IdVenta: idVenta,
        FechaEmision: fecha,
        Tipo: s.tipo,
        FormaPago: s.formaPago,
        Cliente: { IdCliente: cliente._id, Nombre: cliente.Nombre, Correo: cliente.Correo },
        Tienda: { IdTienda: tienda._id, Nombre: tienda.Nombre, Zona: tienda.Zona },
        Vendedor: empleado ? { IdEmpleado: empleado._id, Nombre: empleado.Nombre } : null,
        Detalle: detalle,
        TotalPiezas: detalle.reduce((suma, r) => suma + r.Cantidad, 0),
        MontoTotal: montoTotal,
        Impuesto: { Porcentaje: TASA_IMPUESTO * 100, Monto: impuesto },
        Usuario: usuario
      };
      await db.collection('comprobantes').insertOne(comprobante, { session });

      resultado = { venta, comprobante };
    });
  } finally {
    await session.endSession();
  }
  return resultado;
}

// ---------------------------------------------------------------------------
// Presentacion
// ---------------------------------------------------------------------------
const dinero = n => n.toLocaleString('es-MX', { style: 'currency', currency: 'MXN' });

/** Imprime el comprobante como ticket de texto. */
function imprimirComprobante(c) {
  const linea = '='.repeat(64);
  const guiones = '-'.repeat(64);
  console.log(`\n${linea}`);
  console.log('                  COMERCIALIZADORA INTELIPRO');
  console.log('                    COMPROBANTE DE VENTA');
  console.log(linea);
  console.log(`Folio: ${c.Folio}          Venta No. ${c.IdVenta}`);
  console.log(`Fecha: ${c.FechaEmision.toISOString().replace('T', ' ').slice(0, 16)} (UTC)`);
  console.log(`Tienda: ${c.Tienda.Nombre} (${c.Tienda.Zona})`);
  console.log(`Tipo de venta: ${c.Tipo}${c.Vendedor ? `     Vendedor: ${c.Vendedor.Nombre}` : ''}`);
  console.log(`Cliente: ${c.Cliente.Nombre}`);
  console.log(`Forma de pago: ${c.FormaPago}`);
  console.log(guiones);
  console.log('Cant  Producto                                P.Unit     Subtotal');
  console.log(guiones);
  for (const r of c.Detalle) {
    console.log(`${String(r.Cantidad).padEnd(5)} ${r.Nombre.slice(0, 36).padEnd(37)} ${dinero(r.PrecioUnitario).padStart(10)} ${dinero(r.Subtotal).padStart(12)}`);
  }
  console.log(guiones);
  console.log(`Piezas: ${c.TotalPiezas}`);
  console.log(`Monto total:                     ${dinero(c.MontoTotal).padStart(16)}`);
  console.log(`Impuesto aplicado (${c.Impuesto.Porcentaje} %):      ${dinero(c.Impuesto.Monto).padStart(16)}`);
  console.log(`${linea}\n`);
}

/** Existencia (tienda y total) de unos productos, para mostrar el antes y el despues. */
async function leerExistencias(db, idTienda, ids) {
  const resultado = {};
  for (const id of ids) {
    const enTienda = await db.collection('inventario').findOne({ _id: `${idTienda}-${id}` });
    const producto = await db.collection('productos').findOne({ _id: id });
    resultado[id] = { Producto: producto.Nombre, 'Existencia tienda': enTienda.Existencia, 'Existencia total': producto.Existencia };
  }
  return resultado;
}

/** Elige productos con existencia suficiente en una tienda para que la demostracion no falle. */
async function elegirProductosConExistencia(db, idTienda, cuantos, minimo) {
  const filas = await db.collection('inventario').find({ IdTienda: idTienda, Existencia: { $gte: minimo } }).toArray();
  filas.sort((a, b) => b.Existencia - a.Existencia || a.IdProducto - b.IdProducto);
  return filas.slice(0, cuantos).map(f => f.IdProducto);
}

function mostrarAntesDespues(titulo, antes, despues) {
  console.log(titulo);
  console.table(Object.keys(antes).map(id => ({
    Id: Number(id),
    Producto: antes[id].Producto,
    'Tienda antes': antes[id]['Existencia tienda'],
    'Tienda despues': despues[id]['Existencia tienda'],
    'Total antes': antes[id]['Existencia total'],
    'Total despues': despues[id]['Existencia total']
  })));
}

async function main() {
  try {
    console.log('\n=== REQ 10 - Proceso de venta y emision de comprobante ===');
    const db = await conectarMongo();

    // ---------- Venta fisica ----------
    const idTiendaF = 1;
    const vendedor = (await db.collection('empleados').find({ IdTienda: idTiendaF, Puesto: 'Vendedor', Activo: true }).toArray())[0];
    const idsF = await elegirProductosConExistencia(db, idTiendaF, 3, 5);
    const solicitudF = {
      tipo: 'Física', idCliente: 1, idTienda: idTiendaF, idEmpleado: vendedor._id, formaPago: 'Efectivo',
      productos: [{ idProducto: idsF[0], cantidad: 2 }, { idProducto: idsF[1], cantidad: 1 }, { idProducto: idsF[2], cantidad: 3 }]
    };
    console.log('\n1) Venta FISICA solicitada por el vendedor', vendedor.Nombre);
    console.log('   Arreglo de productos solicitados:', JSON.stringify(solicitudF.productos));
    const antesF = await leerExistencias(db, idTiendaF, idsF);
    const ventaF = await registrarVenta(db, solicitudF);
    const despuesF = await leerExistencias(db, idTiendaF, idsF);
    mostrarAntesDespues('   Existencia antes y despues de la venta:', antesF, despuesF);
    imprimirComprobante(ventaF.comprobante);

    // ---------- Venta en linea ----------
    const idTiendaL = 4;
    const idsL = await elegirProductosConExistencia(db, idTiendaL, 2, 4);
    const solicitudL = {
      tipo: 'En línea', idCliente: 8, idTienda: idTiendaL, formaPago: 'PayPal',
      productos: [{ idProducto: idsL[0], cantidad: 1 }, { idProducto: idsL[1], cantidad: 2 }]
    };
    console.log('2) Venta EN LINEA solicitada por el cliente 8');
    console.log('   Arreglo de productos solicitados:', JSON.stringify(solicitudL.productos));
    const antesL = await leerExistencias(db, idTiendaL, idsL);
    const ventaL = await registrarVenta(db, solicitudL);
    const despuesL = await leerExistencias(db, idTiendaL, idsL);
    mostrarAntesDespues('   Existencia antes y despues de la venta:', antesL, despuesL);
    imprimirComprobante(ventaL.comprobante);

    // ---------- Venta rechazada: la transaccion no deja nada a medias ----------
    console.log('3) Venta RECHAZADA: el primer producto si alcanza, el segundo no (la transaccion se deshace)');
    const idsR = await elegirProductosConExistencia(db, idTiendaL, 1, 2);
    const antesR = await leerExistencias(db, idTiendaL, idsR);
    const ventasAntes = await db.collection('ventas').countDocuments();
    try {
      await registrarVenta(db, {
        tipo: 'En línea', idCliente: 8, idTienda: idTiendaL, formaPago: 'PayPal',
        productos: [{ idProducto: idsR[0], cantidad: 1 }, { idProducto: idsL[1], cantidad: 99999 }]
      });
      console.log('   [FALLO] se acepto una venta sin existencia suficiente');
    } catch (error) {
      console.log(`   [RECHAZADA] ${error.message}`);
    }
    const despuesR = await leerExistencias(db, idTiendaL, idsR);
    const ventasDespues = await db.collection('ventas').countDocuments();
    console.log(`   Existencia del primer producto: antes ${antesR[idsR[0]]['Existencia tienda']} / despues ${despuesR[idsR[0]]['Existencia tienda']} -> ${antesR[idsR[0]]['Existencia tienda'] === despuesR[idsR[0]]['Existencia tienda'] ? 'sin cambios' : 'REVISAR'}`);
    console.log(`   Ventas registradas: antes ${ventasAntes} / despues ${ventasDespues} -> ${ventasAntes === ventasDespues ? 'sin cambios' : 'REVISAR'}`);

    // ---------- Validaciones ----------
    console.log('\n4) Pruebas de validacion (deben rechazarse):');
    const base = { tipo: 'Física', idCliente: 1, idTienda: idTiendaF, idEmpleado: vendedor._id, formaPago: 'Efectivo', productos: [{ idProducto: idsF[0], cantidad: 1 }] };
    const pruebas = [
      ['Venta fisica sin vendedor', { ...base, idEmpleado: undefined }],
      ['Venta en linea con vendedor', { ...base, tipo: 'En línea', formaPago: 'PayPal' }],
      ['Forma de pago no valida para el tipo (PayPal en venta fisica)', { ...base, formaPago: 'PayPal' }],
      ['Arreglo de productos vacio', { ...base, productos: [] }],
      ['Cantidad cero', { ...base, productos: [{ idProducto: idsF[0], cantidad: 0 }] }],
      ['Cliente que no existe', { ...base, idCliente: 99999 }],
      ['Producto que no existe', { ...base, productos: [{ idProducto: 99999, cantidad: 1 }] }],
      ['Vendedor de otra tienda', { ...base, idTienda: 2 }]
    ];
    for (const [nombre, solicitud] of pruebas) {
      try {
        await registrarVenta(db, solicitud);
        console.log(`   [FALLO] ${nombre}: se acepto y no debia`);
      } catch (error) {
        console.log(`   [RECHAZADA] ${nombre} -> ${error.message}`);
      }
    }

    // ---------- Resumen ----------
    const contador = await db.collection('contadores').findOne({ _id: 'ventas' });
    console.log(`\nUltimo numero de venta (coleccion contadores): ${contador.Valor}`);
    console.log(`Ventas registradas: ${await db.collection('ventas').countDocuments()} | Comprobantes emitidos: ${await db.collection('comprobantes').countDocuments()}`);
    const ultimaVenta = await db.collection('ventas').findOne({ _id: ventaL.venta._id });
    console.log('\nDocumento de la venta en linea en "ventas":');
    console.log(JSON.stringify(ultimaVenta, null, 2));
  } catch (error) {
    console.error('\n[ERROR] No se pudo registrar la venta:', error.message);
    process.exitCode = 1;
  } finally {
    await cerrarConexiones();
  }
}

if (require.main === module) {
  main();
}

module.exports = { registrarVenta, validarSolicitud, imprimirComprobante, ErrorVenta, FORMAS_PAGO };
