const { Pool } = require('pg');

const dbUrl = process.env.DATABASE_URL || '';
const isLocalDockerDb =
  dbUrl.includes('@postgres:') ||
  dbUrl.includes('@localhost:') ||
  dbUrl.includes('@127.0.0.1:') ||
  dbUrl.includes('sslmode=disable');

const useSsl =
  process.env.DB_SSL === 'true' ||
  (process.env.NODE_ENV === 'production' && process.env.DB_SSL !== 'false' && !isLocalDockerDb);

const pool = new Pool({
  connectionString: dbUrl,
  ssl: useSsl ? { rejectUnauthorized: false } : false,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 2000,
});

pool.on('error', (err) => {
  console.error('Unexpected PostgreSQL client error:', err);
  process.exit(-1);
});

// Shorthand helpers used throughout the app
const query = (text, params) => pool.query(text, params);
const getClient = () => pool.connect();

module.exports = { query, getClient, pool };