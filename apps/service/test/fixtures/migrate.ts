// Runs the migrations in a separate process so a test can kill it part way.
import { connect, migrate } from '../../src/db.ts';

const [host, directory] = process.argv.slice(2);
const db = connect(host!);
console.log('applied', (await migrate(db, directory)).join(' '));
await db.end();
