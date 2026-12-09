'use strict';
/**
 * conexion.js
 * Conexiones reutilizables para todo el proyecto InteliPro:
 *   - SQL Server (origen de datos relacional)
 *   - MongoDB Atlas (destino no relacional)
 *
 * Los datos de conexion se leen del archivo .env (ver env.ejemplo).
 */
require('dotenv').config();
const sql = require('mssql');
const { MongoClient } = require('mongodb');

let poolSQL = null;
let clienteMongo = null;

function requerido(nombre) {
  const valor = process.env[nombre];
  if (!valor) {
    throw new Error(`Falta la variable ${nombre} en el archivo .env (revisa env.ejemplo).`);
  }
  return valor;
}

/** Conecta a SQL Server y devuelve el pool de conexiones (se reutiliza si ya existe). */
async function conectarSQL() {
  if (poolSQL) return poolSQL;

  const config = {
    server: process.env.SQL_SERVER || 'localhost',
    port: Number(process.env.SQL_PORT) || 1433,
    database: process.env.SQL_DATABASE || 'InteliPro_SQL',
    user: requerido('SQL_USER'),
    password: requerido('SQL_PASSWORD'),
    options: {
      encrypt: true,                // SQL Server 2025 exige conexion cifrada
      trustServerCertificate: true  // certificado local de desarrollo
    }
  };

  try {
    poolSQL = await new sql.ConnectionPool(config).connect();
  } catch (error) {
    throw new Error(
      `No se pudo conectar a SQL Server (${config.server}:${config.port}, base ${config.database}): ` +
      `${error.message}\n` +
      '  Revisa: modo de autenticacion mixto, TCP/IP habilitado y usuario/contrasena del .env.'
    );
  }
  console.log(`[OK] Conectado a SQL Server (${config.server}, base ${config.database})`);
  return poolSQL;
}

/** Conecta a MongoDB Atlas y devuelve la base de datos (se reutiliza si ya existe). */
async function conectarMongo() {
  const nombreBD = process.env.MONGO_DB || 'InteliPro_DB';
  if (clienteMongo) return clienteMongo.db(nombreBD);

  const cliente = new MongoClient(requerido('MONGO_URI'));
  try {
    await cliente.connect();
  } catch (error) {
    throw new Error(
      `No se pudo conectar a MongoDB: ${error.message}\n` +
      '  Revisa: la cadena MONGO_URI y que tu IP este permitida en Atlas > Network Access.'
    );
  }
  clienteMongo = cliente;
  console.log(`[OK] Conectado a MongoDB (base ${nombreBD})`);
  return clienteMongo.db(nombreBD);
}

/** Cierra las conexiones abiertas (llamar al terminar cada proceso). */
async function cerrarConexiones() {
  if (poolSQL) {
    await poolSQL.close();
    poolSQL = null;
  }
  if (clienteMongo) {
    await clienteMongo.close();
    clienteMongo = null;
  }
}

module.exports = { conectarSQL, conectarMongo, cerrarConexiones };
