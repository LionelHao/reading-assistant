import { randomUUID } from 'node:crypto';
import { reflectionService, type ReflectionPublisher } from './application/reflection-service.ts';
import { reflectionDatabase } from './infrastructure/reflection-database.ts';

export function createReflectionStore(database: string, publisher?: ReflectionPublisher) {
  const db = reflectionDatabase(database);
  try {
    return reflectionService(db, randomUUID, publisher);
  } catch (error) {
    db.close();
    throw error;
  }
}
