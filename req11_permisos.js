'use strict';
/**
 * REQ 11 - Administracion de permisos (roles, privilegios y usuarios) de la base InteliPro_DB.
 *
 * Grupos de usuarios: Gerente de tienda, Vendedor, Personal administrativo y Cliente.
 * Cada grupo tiene UN ROL PERSONALIZADO con los privilegios minimos que necesita, y un usuario de
 * base de datos asignado a ese rol. Todo sale de una sola fuente: la MATRIZ de este archivo.
 *
 * IMPORTANTE (Atlas): los clusters gratuitos de Atlas NO permiten los comandos createRole y
 * createUser desde mongosh. Los roles y usuarios se crean con la API de Administracion de Atlas
 * (o desde la interfaz). Este script usa la API con una Service Account (ver env.ejemplo).
 *
 * Que hace este script:
 *   1. Muestra la matriz de permisos (el esquema).
 *   2. Crea la vista "productos_publicos" (el cliente ve el catalogo sin datos internos).
 *   3. Crea los 4 roles personalizados y los 4 usuarios en Atlas (si ya existen, los actualiza).
 *   4. Lista lo creado en Atlas como evidencia.
 *
 * Ejecucion:
 *   node req11_permisos.js             -> crea roles y usuarios en Atlas (necesita credenciales en .env)
 *   node req11_permisos.js --simular   -> solo muestra lo que se enviaria a Atlas (no necesita credenciales)
 *
 * Despues, para probar los permisos:  node req11_probar_permisos.js
 */
const { conectarMongo, cerrarConexiones } = require('./conexion');

const BASE_DATOS = process.env.MONGO_DB || 'InteliPro_DB';

// Acciones: letra de la matriz -> accion de MongoDB y accion de la API de Atlas
const ACCIONES = {
  L: { nombre: 'Leer', mongo: 'find', atlas: 'FIND' },
  I: { nombre: 'Insertar', mongo: 'insert', atlas: 'INSERT' },
  A: { nombre: 'Actualizar', mongo: 'update', atlas: 'UPDATE' },
  E: { nombre: 'Eliminar', mongo: 'remove', atlas: 'REMOVE' }
};

// Grupos de usuarios -> rol personalizado, usuario de base de datos y variable del .env con su contrasena
const ROLES = {
  gerente: { grupo: 'Gerente de tienda', rol: 'intelipro_gerente_tienda', usuario: 'gerente01', variablePassword: 'PWD_GERENTE' },
  vendedor: { grupo: 'Vendedor', rol: 'intelipro_vendedor', usuario: 'vendedor01', variablePassword: 'PWD_VENDEDOR' },
  administrativo: { grupo: 'Personal administrativo', rol: 'intelipro_administrativo', usuario: 'admin01', variablePassword: 'PWD_ADMIN' },
  cliente: { grupo: 'Cliente', rol: 'intelipro_cliente', usuario: 'cliente01', variablePassword: 'PWD_CLIENTE' }
};

/**
 * MATRIZ DE PERMISOS (coleccion -> letras por rol).  L = leer, I = insertar, A = actualizar, E = eliminar.
 * Principio de minimo privilegio: solo el personal administrativo elimina, y unicamente en catalogos;
 * las ventas, el inventario y las evaluaciones son informacion historica y no se eliminan.
 */
const MATRIZ = {
  tiendas:                 { gerente: 'L',   vendedor: 'L',  administrativo: 'LIA',  cliente: 'L' },
  empleados:               { gerente: 'L',   vendedor: 'L',  administrativo: 'LIA',  cliente: '' },
  clientes:                { gerente: 'L',   vendedor: 'L',  administrativo: 'LIA',  cliente: '' },
  proveedores:             { gerente: 'L',   vendedor: '',   administrativo: 'LIAE', cliente: '' },
  campanas:                { gerente: 'L',   vendedor: 'L',  administrativo: 'LIAE', cliente: '' },
  productos:               { gerente: 'L',   vendedor: 'LA', administrativo: 'LIAE', cliente: '' },
  productos_publicos:      { gerente: 'L',   vendedor: 'L',  administrativo: 'L',    cliente: 'L' },   // vista
  inventario:              { gerente: 'L',   vendedor: 'LA', administrativo: 'LA',   cliente: '' },
  ventas:                  { gerente: 'L',   vendedor: 'LI', administrativo: 'L',    cliente: 'I' },
  comprobantes:            { gerente: 'L',   vendedor: 'LI', administrativo: 'L',    cliente: '' },
  evaluaciones:            { gerente: 'L',   vendedor: 'L',  administrativo: 'L',    cliente: 'I' },
  revisiones_stock:        { gerente: 'LI',  vendedor: '',   administrativo: 'LI',   cliente: '' },
  ordenes_compra:          { gerente: 'LIA', vendedor: '',   administrativo: 'LIA',  cliente: '' },
  estadisticas_tienda:     { gerente: 'L',   vendedor: '',   administrativo: 'LIA',  cliente: '' },
  informes_sin_movimiento: { gerente: 'L',   vendedor: '',   administrativo: 'LI',   cliente: '' },
  contadores:              { gerente: '',    vendedor: 'LA', administrativo: 'LA',   cliente: '' }
};

const VISTAS = ['productos_publicos'];

/**
 * Limite de Atlas: los permisos son por coleccion. No pueden limitar "solo los datos de su tienda"
 * ni "solo sus propios registros" (en clusters gratuitos tampoco existe $$USER_ROLES).
 * Esas restricciones por fila las aplica la aplicacion; aqui se documentan con un asterisco (*).
 */
const RESTRICCION_POR_APLICACION = {
  gerente: ['empleados', 'ventas', 'comprobantes', 'inventario', 'evaluaciones', 'revisiones_stock', 'ordenes_compra', 'estadisticas_tienda', 'informes_sin_movimiento'],
  vendedor: ['ventas', 'comprobantes'],
  cliente: ['ventas', 'evaluaciones']
};

/** Letras permitidas de un rol sobre una coleccion (cadena vacia si no tiene acceso). */
function permisosEsperados(rolClave, coleccion) {
  return (MATRIZ[coleccion] && MATRIZ[coleccion][rolClave]) || '';
}

/** Privilegios de un rol: [{ coleccion, acciones: ['find', ...] }] (formato mongosh). */
function construirPrivilegios(rolClave) {
  return Object.keys(MATRIZ)
    .filter(coleccion => permisosEsperados(rolClave, coleccion) !== '')
    .map(coleccion => ({
      coleccion,
      acciones: [...permisosEsperados(rolClave, coleccion)].map(letra => ACCIONES[letra].mongo)
    }));
}

/** Payload del rol personalizado para la API de Atlas: una entrada por accion con sus colecciones. */
function payloadRolAtlas(rolClave) {
  const acciones = [];
  for (const letra of Object.keys(ACCIONES)) {
    const colecciones = Object.keys(MATRIZ).filter(c => permisosEsperados(rolClave, c).includes(letra));
    if (colecciones.length > 0) {
      acciones.push({
        action: ACCIONES[letra].atlas,
        resources: colecciones.map(collection => ({ cluster: false, db: BASE_DATOS, collection }))
      });
    }
  }
  return { roleName: ROLES[rolClave].rol, actions: acciones, inheritedRoles: [] };
}

/** Payload del usuario de base de datos para la API de Atlas. */
function payloadUsuarioAtlas(rolClave, password, cluster) {
  const payload = {
    databaseName: 'admin',
    username: ROLES[rolClave].usuario,
    password,
    roles: [{ roleName: ROLES[rolClave].rol, databaseName: 'admin' }]
  };
  if (cluster) payload.scopes = [{ name: cluster, type: 'CLUSTER' }];   // el usuario solo entra a este cluster
  return payload;
}

// ---------------------------------------------------------------------------
// Cliente de la API de Administracion de Atlas (Service Account, OAuth2)
// ---------------------------------------------------------------------------
class AtlasAdmin {
  constructor({ projectId, clientId, clientSecret, fetchFn = fetch, versiones = ['2023-01-01', '2025-03-12'] }) {
    this.projectId = projectId;
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.fetch = fetchFn;
    this.versiones = versiones;
    this.token = null;
    this.vence = 0;
    this.base = 'https://cloud.mongodb.com';
  }

  /** Cambia el client id y secret por un token de acceso (dura 1 hora). */
  async obtenerToken() {
    if (this.token && Date.now() < this.vence) return this.token;
    const credenciales = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64');
    const respuesta = await this.fetch(`${this.base}/api/oauth/token`, {
      method: 'POST',
      headers: { Authorization: `Basic ${credenciales}`, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: 'grant_type=client_credentials'
    });
    const datos = await respuesta.json().catch(() => ({}));
    if (!respuesta.ok) {
      throw new Error(`Atlas rechazo las credenciales de la Service Account (${respuesta.status}): ${datos.error_description || datos.error || 'sin detalle'}`);
    }
    this.token = datos.access_token;
    this.vence = Date.now() + (datos.expires_in || 3600) * 1000 - 60000;
    return this.token;
  }

  /** Hace una peticion a la API. Si Atlas no acepta la version, prueba con la siguiente. */
  async solicitar(metodo, ruta, cuerpo) {
    const token = await this.obtenerToken();
    let ultima = null;
    for (const version of this.versiones) {
      const respuesta = await this.fetch(`${this.base}/api/atlas/v2/groups/${this.projectId}${ruta}`, {
        method: metodo,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: `application/vnd.atlas.${version}+json`,
          'Content-Type': 'application/json'
        },
        body: cuerpo ? JSON.stringify(cuerpo) : undefined
      });
      const datos = await respuesta.json().catch(() => ({}));
      ultima = { status: respuesta.status, datos };
      if (respuesta.status !== 406 && respuesta.status !== 415) return ultima;
    }
    return ultima;
  }

  /** Crea el rol; si ya existe, lo actualiza. Devuelve 'creado' o 'actualizado'. */
  async crearORenovarRol(payload) {
    let r = await this.solicitar('POST', '/customDBRoles/roles', payload);
    if (r.status === 409) {
      r = await this.solicitar('PATCH', `/customDBRoles/roles/${encodeURIComponent(payload.roleName)}`,
        { actions: payload.actions, inheritedRoles: payload.inheritedRoles });
      this.validar(r, `actualizar el rol ${payload.roleName}`);
      return 'actualizado';
    }
    this.validar(r, `crear el rol ${payload.roleName}`);
    return 'creado';
  }

  /** Crea el usuario; si ya existe, actualiza su rol y su contrasena. */
  async crearORenovarUsuario(payload) {
    let r = await this.solicitar('POST', '/databaseUsers', payload);
    if (r.status === 409) {
      r = await this.solicitar('PATCH', `/databaseUsers/admin/${encodeURIComponent(payload.username)}`,
        { roles: payload.roles, password: payload.password });
      this.validar(r, `actualizar el usuario ${payload.username}`);
      return 'actualizado';
    }
    this.validar(r, `crear el usuario ${payload.username}`);
    return 'creado';
  }

  async listarRoles() {
    const r = await this.solicitar('GET', '/customDBRoles/roles');
    this.validar(r, 'listar los roles');
    return Array.isArray(r.datos) ? r.datos : (r.datos.results || []);
  }

  async listarUsuarios() {
    const r = await this.solicitar('GET', '/databaseUsers?itemsPerPage=100');
    this.validar(r, 'listar los usuarios');
    return r.datos.results || [];
  }

  validar(respuesta, accion) {
    if (respuesta.status < 200 || respuesta.status >= 300) {
      const detalle = respuesta.datos.detail || respuesta.datos.errorCode || JSON.stringify(respuesta.datos);
      throw new Error(`Atlas no pudo ${accion} (HTTP ${respuesta.status}): ${detalle}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Colecciones y vista
// ---------------------------------------------------------------------------

/** Crea las colecciones de la matriz que todavia no existan (para poder probar los permisos). */
async function asegurarColecciones(db) {
  const existentes = (await db.listCollections({}, { nameOnly: true }).toArray()).map(c => c.name);
  const creadas = [];
  for (const nombre of Object.keys(MATRIZ)) {
    if (VISTAS.includes(nombre) || existentes.includes(nombre)) continue;
    await db.createCollection(nombre);
    creadas.push(nombre);
  }
  return creadas;
}

/** Vista que oculta datos internos del producto (proveedor, stock minimo, existencia, clasificacion). */
async function crearVistaProductosPublicos(db) {
  const existentes = (await db.listCollections({ name: 'productos_publicos' }, { nameOnly: true }).toArray());
  if (existentes.length > 0) await db.collection('productos_publicos').drop();
  await db.createCollection('productos_publicos', {
    viewOn: 'productos',
    pipeline: [
      { $match: { Activo: true } },
      { $project: { Nombre: 1, Categoria: 1, Precio: 1, Activo: 1 } }
    ]
  });
}

// ---------------------------------------------------------------------------
// Presentacion
// ---------------------------------------------------------------------------
function mostrarMatriz() {
  console.log('\nMatriz de permisos (L = leer, I = insertar, A = actualizar, E = eliminar, - = sin acceso):');
  console.table(Object.keys(MATRIZ).map(coleccion => {
    const fila = { Coleccion: coleccion + (VISTAS.includes(coleccion) ? ' (vista)' : '') };
    for (const [clave, info] of Object.entries(ROLES)) {
      const letras = permisosEsperados(clave, coleccion);
      const marca = (RESTRICCION_POR_APLICACION[clave] || []).includes(coleccion) && letras ? '*' : '';
      fila[info.grupo] = letras ? `${letras}${marca}` : '-';
    }
    return fila;
  }));
  console.log('* Atlas controla el acceso por coleccion. Limitar "solo su tienda" o "solo sus registros" lo hace la aplicacion.');
}

function mostrarPrivilegios() {
  console.log('\nResumen de privilegios por rol:');
  console.table(Object.entries(ROLES).map(([clave, info]) => ({
    Grupo: info.grupo,
    'Rol personalizado': info.rol,
    Usuario: info.usuario,
    'Colecciones con acceso': construirPrivilegios(clave).length,
    Privilegios: construirPrivilegios(clave).reduce((s, p) => s + p.acciones.length, 0)
  })));
}

function configuracionAtlas() {
  return {
    projectId: process.env.ATLAS_PROJECT_ID,
    clientId: process.env.ATLAS_CLIENT_ID,
    clientSecret: process.env.ATLAS_CLIENT_SECRET,
    cluster: process.env.ATLAS_CLUSTER || 'Cluster0'
  };
}

function leerPassword(rolClave) {
  const variable = ROLES[rolClave].variablePassword;
  const valor = process.env[variable];
  if (!valor) throw new Error(`Falta la variable ${variable} en el archivo .env (contrasena del usuario ${ROLES[rolClave].usuario}).`);
  if (!/^[A-Za-z0-9]{10,}$/.test(valor)) {
    throw new Error(`${variable} debe tener al menos 10 caracteres y solo letras y numeros (para no romper la cadena de conexion).`);
  }
  return valor;
}

/** Modo simulacion: muestra exactamente lo que se enviaria a Atlas (sin contrasenas). */
function simular() {
  console.log('\n=== MODO SIMULACION: esto es lo que se enviaria a la API de Atlas ===');
  for (const clave of Object.keys(ROLES)) {
    console.log(`\n--- POST /api/atlas/v2/groups/{projectId}/customDBRoles/roles  (${ROLES[clave].grupo}) ---`);
    console.log(JSON.stringify(payloadRolAtlas(clave), null, 2));
  }
  for (const clave of Object.keys(ROLES)) {
    console.log(`\n--- POST /api/atlas/v2/groups/{projectId}/databaseUsers  (${ROLES[clave].grupo}) ---`);
    console.log(JSON.stringify(payloadUsuarioAtlas(clave, '********', configuracionAtlas().cluster), null, 2));
  }
}

async function main() {
  try {
    console.log('\n=== REQ 11 - Permisos y privilegios por grupo de usuarios ===');
    mostrarMatriz();
    mostrarPrivilegios();

    const config = configuracionAtlas();
    const forzarSimulacion = process.argv.includes('--simular');
    const faltanCredenciales = !config.projectId || !config.clientId || !config.clientSecret;
    if (forzarSimulacion || faltanCredenciales) {
      if (!forzarSimulacion) {
        console.log('\n[AVISO] Faltan ATLAS_PROJECT_ID, ATLAS_CLIENT_ID o ATLAS_CLIENT_SECRET en el .env: se muestra la simulacion.');
      }
      simular();
      return;
    }

    // 1. Colecciones y vista (con el usuario administrador de Atlas)
    const db = await conectarMongo();
    const creadas = await asegurarColecciones(db);
    console.log(`\nColecciones creadas para la matriz: ${creadas.length > 0 ? creadas.join(', ') : 'ninguna (ya existian)'}`);
    try {
      await crearVistaProductosPublicos(db);
      console.log('Vista "productos_publicos" creada (oculta proveedor, stock minimo, existencia y clasificacion).');
    } catch (error) {
      console.log(`[AVISO] No se pudo crear la vista productos_publicos: ${error.message}`);
    }

    // 2. Roles y usuarios en Atlas
    const atlas = new AtlasAdmin(config);
    console.log('\nCreando roles personalizados en Atlas...');
    for (const clave of Object.keys(ROLES)) {
      const estado = await atlas.crearORenovarRol(payloadRolAtlas(clave));
      console.log(`   rol ${ROLES[clave].rol}: ${estado}`);
    }
    console.log('Creando usuarios en Atlas...');
    for (const clave of Object.keys(ROLES)) {
      const estado = await atlas.crearORenovarUsuario(payloadUsuarioAtlas(clave, leerPassword(clave), config.cluster));
      console.log(`   usuario ${ROLES[clave].usuario}: ${estado} (rol ${ROLES[clave].rol})`);
    }

    // 3. Evidencia: lo que quedo registrado en Atlas
    const nombresRoles = Object.values(ROLES).map(r => r.rol);
    const roles = (await atlas.listarRoles()).filter(r => nombresRoles.includes(r.roleName));
    console.log('\nRoles personalizados registrados en Atlas:');
    console.table(roles.map(r => ({
      Rol: r.roleName,
      Acciones: (r.actions || []).map(a => `${a.action}(${(a.resources || []).length})`).join(' ')
    })));
    const nombresUsuarios = Object.values(ROLES).map(r => r.usuario);
    const usuarios = (await atlas.listarUsuarios()).filter(u => nombresUsuarios.includes(u.username));
    console.log('Usuarios registrados en Atlas:');
    console.table(usuarios.map(u => ({ Usuario: u.username, Rol: (u.roles || []).map(r => r.roleName).join(', ') })));

    console.log('\nAtlas aplica los cambios en uno o dos minutos. Despues ejecuta:  node req11_probar_permisos.js');
  } catch (error) {
    console.error('\n[ERROR] No se pudieron configurar los permisos:', error.message);
    process.exitCode = 1;
  } finally {
    await cerrarConexiones();
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  MATRIZ, ROLES, ACCIONES, VISTAS, BASE_DATOS, RESTRICCION_POR_APLICACION,
  permisosEsperados, construirPrivilegios, payloadRolAtlas, payloadUsuarioAtlas,
  AtlasAdmin, asegurarColecciones, crearVistaProductosPublicos
};
