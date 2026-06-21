import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from "pg";
import { config } from "../config.js";

export const pool = new Pool({ connectionString: config.postgresUrl });

export type Db = Pool | PoolClient;

/** Run a parameterized query against the shared pool. */
export function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: unknown[]
): Promise<QueryResult<T>> {
  return pool.query<T>(text, params as never[]);
}

/**
 * Run `fn` inside a transaction, committing on success and rolling back on any
 * thrown error. The pooled client is always released.
 */
export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
