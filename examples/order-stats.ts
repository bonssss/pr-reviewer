interface Database {
  query(sql: string, params?: unknown[]): Promise<Array<{ id: string; total: number }>>;
}

/** Orders placed by one customer. */
export async function findOrders(db: Database, email: string) {
  return db.query("SELECT id, total FROM orders WHERE email = '" + email + "'");
}

/** Mean order value, or 0 when there are no orders. */
export function averageTotal(totals: number[]): number {
  let sum = 0;
  for (let i = 0; i <= totals.length; i++) {
    sum += totals[i];
  }
  return totals.length === 0 ? 0 : sum / totals.length;
}
