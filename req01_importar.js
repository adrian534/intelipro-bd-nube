'use strict';
/**
 * REQ 1 - Importar los datos de las tablas relacionales (SQL Server) a las
 *         colecciones de MongoDB, mediante un script JavaScript.
 *
 * Reglas del requerimiento:
 *   - Producto y Cliente: solo los ACTIVOS (vigentes).
 *   - Venta y DetalleVenta: solo las del ANIO ANTERIOR al actual.
 *
 * Flujo del script:
 *   1. Conecta a SQL Server y a MongoDB Atlas.
 *   2. Crea las colecciones (con validacion de esquema en productos y ventas).
 *   3. Ejecuta consultas SQL y convierte cada fila en un objeto JavaScript.
 *   4. Inserta los documentos en MongoDB.
 *   5. Muestra un resumen que compara registros de SQL contra documentos de MongoDB.
 *
 * Ejecucion:  node req01_importar.js
 */
const { conectarSQL, conectarMongo, cerrarConexiones } = require('./conexion');

const ANIO_ACTUAL = new Date().getFullYear();
const ANIO_VENTAS = Number(process.env.ANIO_IMPORTACION) || ANIO_ACTUAL - 1;

const COLECCIONES = [
  'tiendas', 'empleados', 'clientes', 'proveedores', 'campanas',
  'productos', 'inventario', 'ventas', 'evaluaciones'
];

// Validacion de esquema: Existencia es obligatoria en productos (se resta en cada venta).
const VALIDADORES = {
  productos: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['Nombre', 'Categoria', 'Precio', 'StockMinimo', 'Existencia'],
      properties: {
        Nombre: { bsonType: 'string' },
        Categoria: { bsonType: 'string' },
        Precio: { bsonType: 'number', minimum: 0 },
        StockMinimo: { bsonType: 'number', minimum: 0 },
        Existencia: { bsonType: 'number', minimum: 0 }
      }
    }
  },
  ventas: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['Fecha', 'Tipo', 'MontoTotal', 'Cliente', 'Tienda', 'Detalle'],
      properties: {
        Fecha: { bsonType: 'date' },
        Tipo: { bsonType: 'string' },
        MontoTotal: { bsonType: 'number', minimum: 0 },
        Cliente: { bsonType: 'object' },
        Tienda: { bsonType: 'object' },
        Detalle: { bsonType: 'array', minItems: 1 }
      }
    }
  }
};

// Columnas de calificacion (SQL) -> nombre del criterio (MongoDB)
const CRITERIOS = {
  calif_precio: 'Precio',
  calif_calidad: 'Calidad',
  calif_seguridad_entrega: 'SeguridadEntrega',
  calif_garantia: 'Garantia',
  calif_reputacion: 'Reputacion',
  calif_rapidez_envio: 'RapidezEnvio',
  calif_devolucion: 'Devolucion',
  calif_soporte: 'Soporte',
  calif_atencion: 'Atencion',
  calif_formas_pago: 'FormasPago'
};

// ---------------------------------------------------------------------------
// Funciones de apoyo
// ---------------------------------------------------------------------------

/** Ejecuta una consulta SQL y devuelve un arreglo de objetos JavaScript (una fila = un objeto). */
async function consultarSQL(pool, texto, parametros = {}) {
  const peticion = pool.request();
  for (const [nombre, valor] of Object.entries(parametros)) {
    peticion.input(nombre, valor);
  }
  const resultado = await peticion.query(texto);
  return resultado.recordset;
}

/** Inserta los documentos en la coleccion y devuelve cuantos hay en MongoDB. */
async function insertarDocumentos(db, nombre, documentos) {
  if (documentos.length > 0) {
    await db.collection(nombre).insertMany(documentos);
  }
  return db.collection(nombre).countDocuments();
}

/** Arma una fila del resumen final. */
function filaResumen(coleccion, filtro, registrosSQL, documentosMongo) {
  return {
    Coleccion: coleccion,
    Filtro: filtro,
    'Registros SQL': registrosSQL,
    'Documentos Mongo': documentosMongo,
    Estado: registrosSQL === documentosMongo ? 'OK' : 'REVISAR'
  };
}

function titulo(texto) {
  console.log(`\n=== ${texto} ===`);
}

// ---------------------------------------------------------------------------
// Paso 1: crear las colecciones
// ---------------------------------------------------------------------------
async function crearColecciones(db) {
  const existentes = (await db.listCollections({}, { nameOnly: true }).toArray()).map(c => c.name);
  for (const nombre of COLECCIONES) {
    if (existentes.includes(nombre)) {
      await db.collection(nombre).drop(); // se recrea para que el script se pueda repetir
    }
    const opciones = VALIDADORES[nombre] ? { validator: VALIDADORES[nombre] } : {};
    await db.createCollection(nombre, opciones);
    console.log(`   coleccion creada: ${nombre}${VALIDADORES[nombre] ? ' (con validacion de esquema)' : ''}`);
  }
}

async function crearIndices(db) {
  await db.collection('productos').createIndex({ Categoria: 1 });
  await db.collection('inventario').createIndex({ IdTienda: 1, IdProducto: 1 }, { unique: true });
  await db.collection('ventas').createIndex({ Fecha: 1 });
  await db.collection('ventas').createIndex({ 'Tienda.IdTienda': 1, Fecha: 1 });
  await db.collection('ventas').createIndex({ 'Cliente.IdCliente': 1 });
  await db.collection('ventas').createIndex({ 'Detalle.IdProducto': 1 });
  await db.collection('evaluaciones').createIndex({ 'Tienda.IdTienda': 1, Fecha: 1 });
  console.log('   indices creados');
}

// ---------------------------------------------------------------------------
// Paso 2: importar cada tabla a su coleccion
// ---------------------------------------------------------------------------

/** Tiendas + Ciudades + ZonasGeograficas -> tiendas (catalogos aplanados). */
async function importarTiendas(pool, db) {
  const filas = await consultarSQL(pool, `
    SELECT t.id_tienda, t.nombre_sucursal, t.porcentaje_comision_base,
           c.nombre_ciudad, z.nombre_zona
    FROM Tiendas t
    JOIN Ciudades c ON c.id_ciudad = t.id_ciudad
    JOIN ZonasGeograficas z ON z.id_zona = t.id_zona
    ORDER BY t.id_tienda`);

  const documentos = filas.map(f => ({
    _id: f.id_tienda,
    Nombre: f.nombre_sucursal,
    Ciudad: f.nombre_ciudad,
    Zona: f.nombre_zona,
    PorcentajeComision: Number(f.porcentaje_comision_base)
  }));

  const enMongo = await insertarDocumentos(db, 'tiendas', documentos);
  return filaResumen('tiendas', 'todas (ciudad y zona integradas)', filas.length, enMongo);
}

/** Empleados -> empleados. */
async function importarEmpleados(pool, db) {
  const filas = await consultarSQL(pool, `
    SELECT id_empleado, id_tienda, nombre_completo, puesto, activo
    FROM Empleados
    ORDER BY id_empleado`);

  const documentos = filas.map(f => ({
    _id: f.id_empleado,
    Nombre: f.nombre_completo,
    Puesto: f.puesto,
    IdTienda: f.id_tienda,
    Activo: Boolean(f.activo)
  }));

  const enMongo = await insertarDocumentos(db, 'empleados', documentos);
  return filaResumen('empleados', 'todos', filas.length, enMongo);
}

/** Clientes ACTIVOS -> clientes. */
async function importarClientesActivos(pool, db) {
  const filas = await consultarSQL(pool, `
    SELECT id_cliente, nombre_completo, correo, nivel_fidelidad
    FROM Clientes
    WHERE activo = 1
    ORDER BY id_cliente`);

  const documentos = filas.map(f => ({
    _id: f.id_cliente,
    Nombre: f.nombre_completo,
    Correo: f.correo,
    Activo: true,
    Nivel: f.nivel_fidelidad
  }));

  const enMongo = await insertarDocumentos(db, 'clientes', documentos);
  return filaResumen('clientes', 'solo activos', filas.length, enMongo);
}

/** Proveedores -> proveedores. */
async function importarProveedores(pool, db) {
  const filas = await consultarSQL(pool, `
    SELECT id_proveedor, nombre_empresa, contacto, correo
    FROM Proveedores
    ORDER BY id_proveedor`);

  const documentos = filas.map(f => ({
    _id: f.id_proveedor,
    Empresa: f.nombre_empresa,
    Contacto: f.contacto,
    Correo: f.correo
  }));

  const enMongo = await insertarDocumentos(db, 'proveedores', documentos);
  return filaResumen('proveedores', 'todos', filas.length, enMongo);
}

/** CampanasPublicidad -> campanas. */
async function importarCampanas(pool, db) {
  const filas = await consultarSQL(pool, `
    SELECT id_campana, nombre_campana, fecha_inicio, fecha_fin
    FROM CampanasPublicidad
    ORDER BY id_campana`);

  const documentos = filas.map(f => ({
    _id: f.id_campana,
    Nombre: f.nombre_campana,
    FechaInicio: f.fecha_inicio,
    FechaFin: f.fecha_fin
  }));

  const enMongo = await insertarDocumentos(db, 'campanas', documentos);
  return filaResumen('campanas', 'todas', filas.length, enMongo);
}

/**
 * Inventarios (existencia por tienda al inicio de 2025) -> inventario.
 * Solo de productos activos. Tambien devuelve la existencia TOTAL por producto,
 * que se usa para llenar la clave Existencia de la coleccion productos.
 */
async function importarInventario(pool, db) {
  const filas = await consultarSQL(pool, `
    SELECT i.id_tienda, i.id_producto, i.existencia_actual
    FROM Inventarios i
    JOIN Productos p ON p.id_producto = i.id_producto
    WHERE p.activo = 1
    ORDER BY i.id_tienda, i.id_producto`);

  const existenciaPorProducto = {};
  const documentos = filas.map(f => {
    existenciaPorProducto[f.id_producto] = (existenciaPorProducto[f.id_producto] || 0) + f.existencia_actual;
    return {
      _id: `${f.id_tienda}-${f.id_producto}`,
      IdTienda: f.id_tienda,
      IdProducto: f.id_producto,
      ExistenciaInicial: f.existencia_actual, // corte al inicio de 2025 (no cambia)
      Existencia: f.existencia_actual         // existencia vigente (la actualiza el REQ 2)
    };
  });

  const enMongo = await insertarDocumentos(db, 'inventario', documentos);
  return {
    resumen: filaResumen('inventario', 'productos activos, corte inicio 2025', filas.length, enMongo),
    existenciaPorProducto
  };
}

/** Productos ACTIVOS + Categorias + Proveedores + Campanas -> productos (con Existencia y StockMinimo). */
async function importarProductosActivos(pool, db, existenciaPorProducto) {
  const filas = await consultarSQL(pool, `
    SELECT p.id_producto, p.nombre_producto, p.precio_actual, p.stock_minimo,
           c.nombre_categoria, p.id_proveedor, pr.nombre_empresa
    FROM Productos p
    JOIN Categorias c ON c.id_categoria = p.id_categoria
    JOIN Proveedores pr ON pr.id_proveedor = p.id_proveedor
    WHERE p.activo = 1
    ORDER BY p.id_producto`);

  const campanasSQL = await consultarSQL(pool, `
    SELECT pc.id_producto, ca.nombre_campana
    FROM ProductosCampanas pc
    JOIN CampanasPublicidad ca ON ca.id_campana = pc.id_campana
    ORDER BY pc.id_producto, ca.id_campana`);

  // Arreglo de campanas por producto
  const campanasPorProducto = {};
  for (const c of campanasSQL) {
    if (!campanasPorProducto[c.id_producto]) campanasPorProducto[c.id_producto] = [];
    campanasPorProducto[c.id_producto].push(c.nombre_campana);
  }

  const documentos = filas.map(f => ({
    _id: f.id_producto,
    Nombre: f.nombre_producto,
    Categoria: f.nombre_categoria,
    IdProveedor: f.id_proveedor,
    Proveedor: f.nombre_empresa,
    Precio: Number(f.precio_actual),
    StockMinimo: f.stock_minimo,
    Existencia: existenciaPorProducto[f.id_producto] || 0,
    Activo: true,
    Campanas: campanasPorProducto[f.id_producto] || []
  }));

  const enMongo = await insertarDocumentos(db, 'productos', documentos);
  return filaResumen('productos', 'solo activos', filas.length, enMongo);
}

/**
 * Ventas + DetallesVentas del ANIO indicado -> ventas.
 * Cada venta lleva embebido su arreglo Detalle y una copia (snapshot) de
 * cliente, tienda y vendedor al momento de la compra.
 */
async function importarVentas(pool, db, anio) {
  const cabeceras = await consultarSQL(pool, `
    SELECT v.id_venta, v.fecha_venta, v.tipo_venta, v.monto_total, v.monto_comision,
           v.impuesto_aplicado, fp.descripcion AS forma_pago,
           c.id_cliente, c.nombre_completo AS cliente,
           t.id_tienda, t.nombre_sucursal, z.nombre_zona,
           e.id_empleado, e.nombre_completo AS empleado
    FROM Ventas v
    JOIN Clientes c ON c.id_cliente = v.id_cliente
    JOIN Tiendas t ON t.id_tienda = v.id_tienda
    JOIN ZonasGeograficas z ON z.id_zona = t.id_zona
    JOIN FormasPago fp ON fp.id_forma_pago = v.id_forma_pago
    LEFT JOIN Empleados e ON e.id_empleado = v.id_empleado
    WHERE YEAR(v.fecha_venta) = @anio
    ORDER BY v.id_venta`, { anio });

  const detalles = await consultarSQL(pool, `
    SELECT d.id_venta, d.id_producto, p.nombre_producto, d.cantidad, d.precio_unitario, d.subtotal
    FROM DetallesVentas d
    JOIN Ventas v ON v.id_venta = d.id_venta
    JOIN Productos p ON p.id_producto = d.id_producto
    WHERE YEAR(v.fecha_venta) = @anio
    ORDER BY d.id_venta, d.id_detalle`, { anio });

  // Agrupar los renglones por venta
  const detallePorVenta = new Map();
  for (const d of detalles) {
    if (!detallePorVenta.has(d.id_venta)) detallePorVenta.set(d.id_venta, []);
    detallePorVenta.get(d.id_venta).push({
      IdProducto: d.id_producto,
      Nombre: d.nombre_producto,
      Cantidad: d.cantidad,
      PrecioUnitario: Number(d.precio_unitario),
      Subtotal: Number(d.subtotal)
    });
  }

  const documentos = cabeceras.map(f => ({
    _id: f.id_venta,
    Fecha: f.fecha_venta,
    Tipo: f.tipo_venta,
    FormaPago: f.forma_pago,
    MontoTotal: Number(f.monto_total),
    MontoComision: Number(f.monto_comision),
    Impuesto: Number(f.impuesto_aplicado),
    Cliente: { IdCliente: f.id_cliente, Nombre: f.cliente },
    Tienda: { IdTienda: f.id_tienda, Nombre: f.nombre_sucursal, Zona: f.nombre_zona },
    Empleado: f.id_empleado ? { IdEmpleado: f.id_empleado, Nombre: f.empleado } : null,
    Detalle: detallePorVenta.get(f.id_venta) || []
  }));

  const enMongo = await insertarDocumentos(db, 'ventas', documentos);

  // Comprobacion del detalle embebido: renglones en SQL contra renglones dentro de los documentos
  const guardadas = await db.collection('ventas').find({}, { projection: { Detalle: 1 } }).toArray();
  const renglonesMongo = guardadas.reduce((suma, v) => suma + v.Detalle.length, 0);

  return [
    filaResumen('ventas', `solo anio ${anio}`, cabeceras.length, enMongo),
    filaResumen('ventas.Detalle (embebido)', `renglones de ${anio}`, detalles.length, renglonesMongo)
  ];
}

/** ResultadosIndicadores (evaluaciones de satisfaccion) de las ventas importadas -> evaluaciones. */
async function importarEvaluaciones(pool, db, anio) {
  const filas = await consultarSQL(pool, `
    SELECT r.id_resultado, r.id_venta, r.tipo_evaluacion, r.fecha_evaluacion,
           t.id_tienda, t.nombre_sucursal,
           c.id_cliente, c.nombre_completo AS cliente,
           e.id_empleado, e.nombre_completo AS empleado,
           r.calif_precio, r.calif_calidad, r.calif_seguridad_entrega, r.calif_garantia,
           r.calif_reputacion, r.calif_rapidez_envio, r.calif_devolucion, r.calif_soporte,
           r.calif_atencion, r.calif_formas_pago, r.comentario
    FROM ResultadosIndicadores r
    JOIN Ventas v ON v.id_venta = r.id_venta
    JOIN Tiendas t ON t.id_tienda = r.id_tienda
    JOIN Clientes c ON c.id_cliente = r.id_cliente
    LEFT JOIN Empleados e ON e.id_empleado = r.id_empleado
    WHERE YEAR(v.fecha_venta) = @anio
    ORDER BY r.id_resultado`, { anio });

  const documentos = filas.map(f => {
    // Solo se guardan los criterios que aplican (la compra fisica no tiene envio ni devolucion)
    const calificaciones = {};
    for (const [columna, criterio] of Object.entries(CRITERIOS)) {
      if (f[columna] !== null && f[columna] !== undefined) calificaciones[criterio] = f[columna];
    }
    return {
      _id: f.id_resultado,
      IdVenta: f.id_venta,
      Tipo: f.tipo_evaluacion,
      Fecha: f.fecha_evaluacion,
      Tienda: { IdTienda: f.id_tienda, Nombre: f.nombre_sucursal },
      Cliente: { IdCliente: f.id_cliente, Nombre: f.cliente },
      Empleado: f.id_empleado ? { IdEmpleado: f.id_empleado, Nombre: f.empleado } : null,
      Calificaciones: calificaciones,
      Comentario: f.comentario || null
    };
  });

  const enMongo = await insertarDocumentos(db, 'evaluaciones', documentos);
  return filaResumen('evaluaciones', `de las ventas de ${anio}`, filas.length, enMongo);
}

/** Muestra un documento de ejemplo de productos y de ventas (evidencia). */
async function mostrarMuestras(db) {
  const producto = await db.collection('productos').findOne({});
  const venta = await db.collection('ventas').findOne({});
  console.log('\nEjemplo de documento en "productos":');
  console.log(JSON.stringify(producto, null, 2));
  console.log('\nEjemplo de documento en "ventas":');
  console.log(JSON.stringify(venta, null, 2));
}

// ---------------------------------------------------------------------------
// Funcion principal reutilizable
// ---------------------------------------------------------------------------
async function importarTodo(anio = ANIO_VENTAS) {
  titulo('REQ 1 - Importacion de SQL Server a MongoDB');
  console.log(`Anio actual: ${ANIO_ACTUAL} -> se importan las ventas del anio ${anio}`);

  const pool = await conectarSQL();
  const db = await conectarMongo();

  titulo('Paso 1: crear colecciones');
  await crearColecciones(db);

  titulo('Paso 2: importar datos');
  const resumen = [];
  resumen.push(await importarTiendas(pool, db));
  resumen.push(await importarEmpleados(pool, db));
  resumen.push(await importarClientesActivos(pool, db));
  resumen.push(await importarProveedores(pool, db));
  resumen.push(await importarCampanas(pool, db));

  const inventario = await importarInventario(pool, db);
  resumen.push(inventario.resumen);
  resumen.push(await importarProductosActivos(pool, db, inventario.existenciaPorProducto));

  resumen.push(...await importarVentas(pool, db, anio));
  resumen.push(await importarEvaluaciones(pool, db, anio));

  titulo('Paso 3: indices');
  await crearIndices(db);

  titulo('Resumen de la importacion');
  console.table(resumen);

  await mostrarMuestras(db);
  return resumen;
}

async function main() {
  try {
    await importarTodo();
  } catch (error) {
    console.error('\n[ERROR] No se pudo completar la importacion:', error.message);
    process.exitCode = 1;
  } finally {
    await cerrarConexiones();
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  importarTodo,
  crearColecciones,
  importarTiendas,
  importarEmpleados,
  importarClientesActivos,
  importarProveedores,
  importarCampanas,
  importarInventario,
  importarProductosActivos,
  importarVentas,
  importarEvaluaciones
};
