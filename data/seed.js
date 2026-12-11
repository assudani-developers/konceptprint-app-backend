import fs from 'fs';
import { DB_FILE, loadDb } from '../lib/db.js';

if (fs.existsSync(DB_FILE)) fs.unlinkSync(DB_FILE);
loadDb();
console.log('Seeded app-backend database cleanly.');
