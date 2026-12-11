// Resets PostgreSQL app database to clean initial seed data: npm run seed
import { loadDb, resetWithSeed, close } from '../lib/db.js';
import { buildSeed } from '../lib/seedData.js';

await loadDb();
await resetWithSeed(buildSeed());
await close();
console.log('App PostgreSQL database reset to clean initial seed.');
process.exit(0);
