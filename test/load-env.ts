// api/.env holds the Neon links and secrets; tests read them like the server does.
try {
  process.loadEnvFile('.env');
} catch {
  // CI passes them as environment variables instead.
}
process.env.NODE_ENV = 'test';
process.env.DB_SCHEMA = 'test';
process.env.EMAIL_PROVIDER = 'console';
