// Test bootstrap: gives every test process a throwaway data dir and dummy credentials,
// so modules that read appConfig at import time never touch the real home directory.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.LARK_CONNECTOR_HOME ??= fs.mkdtempSync(path.join(os.tmpdir(), 'lark-connector-test-'));
process.env.LARK_APP_ID ??= 'cli_test_app_id';
process.env.LARK_APP_SECRET ??= 'test_app_secret';
