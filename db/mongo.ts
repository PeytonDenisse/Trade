import { MongoClient, type Db } from "mongodb";
import {log} from '../lib/logger';

export type DbEnv = { MONGODB_URI?: string; MONGODB_DB?: string; MONGO?: Db };

// Workers cannot reuse a socket opened by another request, so each request opens
// and closes its own client. `MONGO` lets tests pass an already connected database.
export async function withDb<T>(env: DbEnv, fn: (db: Db) => Promise<T>): Promise<T> {
  if (env.MONGO) return fn(env.MONGO);
  if (!env.MONGODB_URI) throw new Error("MONGODB_URI no está configurado. Copia .env.example a .env.");
  const client = new MongoClient(env.MONGODB_URI, { serverSelectionTimeoutMS: 10000, maxPoolSize: 1 });
  try {
    const start=performance.now();
    log.debug('conexión a base de datos iniciada');
    await client.connect();
    log.debug('conexión a base de datos establecida',{duracion_ms:Math.round((performance.now()-start)*100)/100});
    return await fn(client.db(env.MONGODB_DB || "trade"));
  } finally {
    await client.close();
    log.debug('conexión a base de datos cerrada');
  }
}
