'use strict';
/**
 * REQ 8 - Generar informacion estadistica por tienda y guardarla en una coleccion,
 *         cada cierto periodo.
 *
 * Por cada tienda y periodo se guarda UN documento en "estadisticas_tienda" con:
 *   - Monto de venta global, cantidad de ventas y promedio de venta
 *   - Comision a pagar a los vendedores (porcentaje segun la zona de la tienda),
 *     total de la tienda y detalle por vendedor
 *   - Impuesto (4.3 %) total de la tienda y de cada venta
 *   - Producto mas vendido y producto menos vendido
 *   - Monto de ventas por categoria
 *
 * Notas del calculo:
 *   - Comision: solo ventas FISICAS (las ventas en linea no tienen vendedor).
 *     Comision del vendedor = monto vendido x % de comision de la zona de la tienda.
 *   - Producto menos vendido: se toma entre los productos que SI se vendieron en esa tienda
 *     en el periodo (los que no se vendieron los detecta el REQ 9). Si hay empate se elige
 *     el de menor IdProducto y se indica cuantos empataron en "Empates".
 *
 * El periodo se recibe como parametro (anual, trimestral, mensual o fechas libres), por
 * eso la funcion se puede ejecutar "cada cierto periodo". Volver a generar el mismo
 * periodo reemplaza sus documentos (no se duplican).
 *
 * Ejecucion:  node req08_estadisticas.js
 */
const { conectarMongo, cerrarConexiones } = require('./conexion');
const { usuarioDelProceso } = require('./req04_revision_stock');

const COLECCION = 'estadisticas_tienda';
const TASA_IMPUESTO = 0.043;   // 4.3 %
const ANIO_VENTAS = Number(process.env.ANIO_IMPORTACION) || new Date().getFullYear() - 1;

const redondear = n => Math.round(n * 100) / 100;
const MS_DIA = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Periodos
// ---------------------------------------------------------------------------

/** Crea un periodo a partir de dos fechas "AAAA-MM-DD" (ambas incluidas). */
function crearPeriodo(etiqueta, desdeISO, hastaISO) {
  const patron = /^\d{4}-\d{2}-\d{2}$/;
  if (!patron.test(desdeISO) || !patron.test(hastaISO)) {
    throw new Error('Las fechas deben tener el formato AAAA-MM-DD (por ejemplo 2025-07-01).');
  }
  const desde = new Date(`${desdeISO}T00:00:00Z`);
  const hasta = new Date(`${hastaISO}T00:00:00Z`);
  if (Number.isNaN(desde.getTime()) || Number.isNaN(hasta.getTime())) {
    throw new Error('Alguna de las fechas no es valida.');
  }
  if (desde > hasta) {
    throw new Error('La fecha inicial no puede ser mayor que la final.');
  }
  return { etiqueta, desde, hasta, hastaExclusivo: new Date(hasta.getTime() + MS_DIA) };
}

function periodoAnual(anio) {
  return crearPeriodo(`${anio}`, `${anio}-01-01`, `${anio}-12-31`);
}

function periodoTrimestral(anio, trimestre) {
  const mesInicio = (trimestre - 1) * 3 + 1;
  const mesFin = mesInicio + 2;
  const ultimoDia = new Date(Date.UTC(anio, mesFin, 0)).getUTCDate();
  const mm = n => String(n).padStart(2, '0');
  return crearPeriodo(`${anio}-T${trimestre}`, `${anio}-${mm(mesInicio)}-01`, `${anio}-${mm(mesFin)}-${ultimoDia}`);
}

// ---------------------------------------------------------------------------
// Funcion principal
// ---------------------------------------------------------------------------

/** Crea la coleccion de estadisticas (con su indice) si todavia no existe. */
async function asegurarColeccion(db) {
  const existentes = await db.listCollections({ name: COLECCION }, { nameOnly: true }).toArray();
  if (existentes.length === 0) {
    await db.createCollection(COLECCION);
    await db.collection(COLECCION).createIndex({ 'Periodo.Etiqueta': 1, 'Tienda.IdTienda': 1 });
  }
}

/** Elige el producto mas (o menos) vendido de una lista { IdProducto, Producto, Piezas }. */
function elegirExtremo(renglones, masVendido) {
  if (renglones.length === 0) return null;
  const ordenados = [...renglones].sort((a, b) =>
    masVendido ? b.Piezas - a.Piezas || a.IdProducto - b.IdProducto : a.Piezas - b.Piezas || a.IdProducto - b.IdProducto);
  const elegido = ordenados[0];
  const empates = renglones.filter(r => r.Piezas === elegido.Piezas).length - 1;
  return { IdProducto: elegido.IdProducto, Nombre: elegido.Producto, Piezas: elegido.Piezas, Empates: empates };
}

/**
 * Genera y guarda las estadisticas de todas las tiendas para un periodo.
 * @param db      base de datos de MongoDB (ya conectada)
 * @param periodo creado con crearPeriodo(), periodoAnual() o periodoTrimestral()
 * @param usuario usuario que ejecuta el proceso
 * @returns       { periodo, documentos }
 */
async function generarEstadisticas(db, periodo, usuario = usuarioDelProceso()) {
  await asegurarColeccion(db);
  const filtroFecha = { $gte: periodo.desde, $lt: periodo.hastaExclusivo };

  const tiendas = await db.collection('tiendas').find({}).toArray();
  tiendas.sort((a, b) => a._id - b._id);
  const productos = await db.collection('productos').find({}).toArray();
  const categoriaPorProducto = new Map(productos.map(p => [p._id, p.Categoria]));

  // A) Por tienda: cantidad de ventas, monto global, promedio y lista de ventas (para el impuesto por venta)
  const porTienda = await db.collection('ventas').aggregate([
    { $match: { Fecha: filtroFecha } },
    {
      $group: {
        _id: '$Tienda.IdTienda',
        CantidadVentas: { $sum: 1 },
        MontoGlobal: { $sum: '$MontoTotal' },
        PromedioVenta: { $avg: '$MontoTotal' },
        Ventas: { $push: { IdVenta: '$_id', Monto: '$MontoTotal' } }
      }
    }
  ]).toArray();

  // B) Por tienda y vendedor: solo ventas fisicas (base de la comision)
  const porVendedor = await db.collection('ventas').aggregate([
    { $match: { Fecha: filtroFecha, Tipo: 'Física' } },
    {
      $group: {
        _id: { IdTienda: '$Tienda.IdTienda', IdEmpleado: '$Empleado.IdEmpleado' },
        Vendedor: { $first: '$Empleado.Nombre' },
        Ventas: { $sum: 1 },
        Monto: { $sum: '$MontoTotal' }
      }
    }
  ]).toArray();

  // C) Por tienda y producto: piezas y monto (para mas/menos vendido y ventas por categoria)
  const porProducto = await db.collection('ventas').aggregate([
    { $match: { Fecha: filtroFecha } },
    { $unwind: '$Detalle' },
    {
      $group: {
        _id: { IdTienda: '$Tienda.IdTienda', IdProducto: '$Detalle.IdProducto' },
        Producto: { $first: '$Detalle.Nombre' },
        Piezas: { $sum: '$Detalle.Cantidad' },
        Monto: { $sum: '$Detalle.Subtotal' }
      }
    }
  ]).toArray();

  const mapaTienda = new Map(porTienda.map(g => [g._id, g]));
  const ahora = new Date();
  const documentos = [];

  for (const tienda of tiendas) {
    const resumen = mapaTienda.get(tienda._id);

    // Comision por vendedor (porcentaje de la zona de la tienda)
    const vendedores = porVendedor
      .filter(v => v._id.IdTienda === tienda._id)
      .map(v => ({
        IdEmpleado: v._id.IdEmpleado,
        Nombre: v.Vendedor,
        Ventas: v.Ventas,
        MontoVendido: redondear(v.Monto),
        Comision: redondear(v.Monto * tienda.PorcentajeComision / 100)
      }))
      .sort((a, b) => b.Comision - a.Comision);

    // Impuesto de cada venta y total de la tienda
    const impuestoPorVenta = (resumen ? resumen.Ventas : [])
      .map(v => ({ IdVenta: v.IdVenta, Monto: redondear(v.Monto), Impuesto: redondear(v.Monto * TASA_IMPUESTO) }))
      .sort((a, b) => a.IdVenta - b.IdVenta);

    // Productos de la tienda y ventas por categoria
    const renglones = porProducto
      .filter(p => p._id.IdTienda === tienda._id)
      .map(p => ({ IdProducto: p._id.IdProducto, Producto: p.Producto, Piezas: p.Piezas, Monto: p.Monto }));

    const montoPorCategoria = new Map();
    for (const r of renglones) {
      const categoria = categoriaPorProducto.get(r.IdProducto) || 'Sin categoria';
      montoPorCategoria.set(categoria, (montoPorCategoria.get(categoria) || 0) + r.Monto);
    }

    documentos.push({
      _id: `${periodo.etiqueta}-T${tienda._id}`,
      Periodo: { Etiqueta: periodo.etiqueta, Desde: periodo.desde, Hasta: periodo.hasta },
      FechaGeneracion: ahora,
      Usuario: usuario,
      Tienda: { IdTienda: tienda._id, Nombre: tienda.Nombre, Zona: tienda.Zona, PorcentajeComision: tienda.PorcentajeComision },
      CantidadVentas: resumen ? resumen.CantidadVentas : 0,
      MontoVentaGlobal: resumen ? redondear(resumen.MontoGlobal) : 0,
      PromedioVenta: resumen ? redondear(resumen.PromedioVenta) : 0,
      Comision: {
        Porcentaje: tienda.PorcentajeComision,
        Total: redondear(vendedores.reduce((s, v) => s + v.Comision, 0)),
        PorVendedor: vendedores
      },
      Impuesto: {
        Porcentaje: TASA_IMPUESTO * 100,
        Total: redondear(impuestoPorVenta.reduce((s, v) => s + v.Impuesto, 0)),
        PorVenta: impuestoPorVenta
      },
      ProductoMasVendido: elegirExtremo(renglones, true),
      ProductoMenosVendido: elegirExtremo(renglones, false),
      VentasPorCategoria: [...montoPorCategoria.entries()]
        .map(([Categoria, Monto]) => ({ Categoria, Monto: redondear(Monto) }))
        .sort((a, b) => b.Monto - a.Monto)
    });
  }

  // Guardar (si el periodo ya existia, se reemplaza)
  await db.collection(COLECCION).bulkWrite(documentos.map(d => ({
    replaceOne: { filter: { _id: d._id }, replacement: d, upsert: true }
  })));
  return { periodo, documentos };
}

// ---------------------------------------------------------------------------
// Presentacion de resultados
// ---------------------------------------------------------------------------
const corto = (texto, n) => (texto && texto.length > n ? texto.slice(0, n - 1) + '.' : texto);

function mostrarEstadisticas(documentos) {
  console.log('\n1) Resumen por tienda:');
  console.table(documentos.map(d => ({
    Tienda: d.Tienda.Nombre.replace('Sucursal ', ''),
    Zona: d.Tienda.Zona,
    Ventas: d.CantidadVentas,
    'Monto global': d.MontoVentaGlobal,
    Promedio: d.PromedioVenta,
    '% comision': d.Comision.Porcentaje,
    Comision: d.Comision.Total,
    'Impuesto 4.3%': d.Impuesto.Total
  })));

  console.log('2) Producto mas y menos vendido por tienda:');
  console.table(documentos.map(d => ({
    Tienda: d.Tienda.Nombre.replace('Sucursal ', ''),
    'Mas vendido': d.ProductoMasVendido ? `${corto(d.ProductoMasVendido.Nombre, 24)} (${d.ProductoMasVendido.Piezas})` : '-',
    'Menos vendido': d.ProductoMenosVendido ? `${corto(d.ProductoMenosVendido.Nombre, 24)} (${d.ProductoMenosVendido.Piezas})` : '-',
    'Empates en el menos vendido': d.ProductoMenosVendido ? d.ProductoMenosVendido.Empates : 0
  })));

  console.log('3) Comision a pagar a cada vendedor, por tienda:');
  console.table(documentos.flatMap(d => d.Comision.PorVendedor.map(v => ({
    Tienda: d.Tienda.Nombre.replace('Sucursal ', ''),
    Vendedor: v.Nombre,
    Ventas: v.Ventas,
    'Monto vendido': v.MontoVendido,
    [`Comision (${d.Comision.Porcentaje}%)`]: v.Comision
  }))));

  console.log('4) Monto de ventas por categoria y por tienda:');
  const categorias = [...new Set(documentos.flatMap(d => d.VentasPorCategoria.map(c => c.Categoria)))].sort();
  console.table(documentos.map(d => {
    const fila = { Tienda: d.Tienda.Nombre.replace('Sucursal ', '') };
    for (const categoria of categorias) {
      const dato = d.VentasPorCategoria.find(c => c.Categoria === categoria);
      fila[categoria] = dato ? dato.Monto : 0;
    }
    return fila;
  }));

  const primera = documentos[0];
  console.log(`5) Impuesto (4.3%) por venta - primeras 5 ventas de ${primera.Tienda.Nombre} (de ${primera.Impuesto.PorVenta.length}):`);
  console.table(primera.Impuesto.PorVenta.slice(0, 5));
}

async function main() {
  try {
    console.log(`\n=== REQ 8 - Estadisticas por tienda (${ANIO_VENTAS}) ===`);
    const db = await conectarMongo();

    // El periodo anual y los 4 trimestres: la misma funcion, distinto periodo
    const periodos = [periodoAnual(ANIO_VENTAS), ...[1, 2, 3, 4].map(t => periodoTrimestral(ANIO_VENTAS, t))];
    const generados = [];
    for (const periodo of periodos) {
      generados.push(await generarEstadisticas(db, periodo));
    }

    console.log(`\nDetalle del periodo ${generados[0].periodo.etiqueta}:`);
    mostrarEstadisticas(generados[0].documentos);

    // Periodos guardados (aggregate sobre la coleccion)
    const guardados = await db.collection(COLECCION).aggregate([
      {
        $group: {
          _id: '$Periodo.Etiqueta',
          Tiendas: { $sum: 1 },
          Ventas: { $sum: '$CantidadVentas' },
          MontoGlobal: { $sum: '$MontoVentaGlobal' },
          Comisiones: { $sum: '$Comision.Total' },
          Impuesto: { $sum: '$Impuesto.Total' }
        }
      },
      { $sort: { _id: 1 } }
    ]).toArray();
    console.log('Periodos guardados en "estadisticas_tienda":');
    console.table(guardados.map(g => ({
      Periodo: g._id, Tiendas: g.Tiendas, Ventas: g.Ventas,
      'Monto global': redondear(g.MontoGlobal), Comisiones: redondear(g.Comisiones), Impuesto: redondear(g.Impuesto)
    })));

    const anual = guardados.find(g => g._id === `${ANIO_VENTAS}`);
    const suma = guardados.filter(g => g._id !== `${ANIO_VENTAS}`).reduce((s, g) => s + g.MontoGlobal, 0);
    console.log(`Verificacion: suma de los 4 trimestres = ${redondear(suma)} | anual = ${redondear(anual.MontoGlobal)} -> ${Math.abs(suma - anual.MontoGlobal) < 0.5 ? 'CUADRA' : 'NO CUADRA, REVISAR'}`);

    // Ejemplo de documento (con el impuesto por venta recortado para que se lea)
    const ejemplo = JSON.parse(JSON.stringify(generados[0].documentos[0]));
    const totalVentas = ejemplo.Impuesto.PorVenta.length;
    ejemplo.Impuesto.PorVenta = ejemplo.Impuesto.PorVenta.slice(0, 2);
    ejemplo.Comision.PorVendedor = ejemplo.Comision.PorVendedor.slice(0, 2);
    console.log(`\nEjemplo de documento en "estadisticas_tienda" (se muestran 2 de ${totalVentas} ventas y 2 vendedores):`);
    console.log(JSON.stringify(ejemplo, null, 2));
  } catch (error) {
    console.error('\n[ERROR] No se pudieron generar las estadisticas:', error.message);
    process.exitCode = 1;
  } finally {
    await cerrarConexiones();
  }
}

if (require.main === module) {
  main();
}

module.exports = { generarEstadisticas, crearPeriodo, periodoAnual, periodoTrimestral, TASA_IMPUESTO, COLECCION };
