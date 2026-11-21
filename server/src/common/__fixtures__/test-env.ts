// Import first in tests whose code reaches ../config: fills the required variables with harmless values.
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

for (const k of ['DATABASE_URL', 'ADMIN_USERNAME', 'ADMIN_PASSWORD', 'SESSION_SECRET', 'WAHA_URL', 'WAHA_API_KEY', 'WEBHOOK_SECRET']) process.env[k] ??= 'test';
process.env.DATA_DIR ??= mkdtempSync(join(tmpdir(), 'gcm-test-'));
