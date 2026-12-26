import { createConnection, type RowDataPacket } from 'mysql2/promise'

export const testingMySQL = process.env.E2E_MYSQL === '1'

function config() {
  if (!testingMySQL || process.env.E2E_REUSE_SERVER === 'true')
    throw Error('An isolated MySQL test server is required')
  const database = process.env.E2E_MYSQL_DATABASE ?? 'shenren_test_e2e'
  const user = process.env.E2E_MYSQL_USER ?? 'root'
  const port = Number(process.env.E2E_MYSQL_PORT ?? 3306)
  const password = process.env.E2E_MYSQL_PASSWORD
  if (
    !/^[a-z][a-z0-9]*_test_[a-z0-9_]+$/i.test(database) ||
    !password ||
    !user ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw Error('Use a dedicated loopback MySQL test schema, valid port and E2E_MYSQL credentials')
  }
  return { host: '127.0.0.1', database, user, password, port, timezone: 'Z' }
}

export function testConnection() {
  return createConnection(config())
}

export async function emptyTestUrl() {
  const db = await testConnection()
  try {
    const [rows] = await db.query<RowDataPacket[]>(
      'SELECT COUNT(*) AS total FROM information_schema.tables WHERE table_schema=DATABASE()',
    )
    if (Number(rows[0]?.total) !== 0)
      throw Error('Refusing to run E2E on a nonempty MySQL database')
  } finally {
    await db.end()
  }
  const { host, database, user, password, port } = config()
  return `mysql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${database}`
}
