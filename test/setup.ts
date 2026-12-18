// Test bootstrap: gives every test process a throwaway data dir and dummy credentials,
// so modules that read appConfig at import time never touch the real home directory.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Nothing of a running connector is inherited. Tests are also run from inside a connector turn, whose
// environment names the live data directory and carries the live settings: with that directory the tests
// would clear real task files and rewrite real state, and with those settings they would not test the defaults.
for (const name of Object.keys(process.env)) {
  if (name.startsWith('LARK_')) delete process.env[name];
}
process.env.LARK_CONNECTOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-connector-test-'));
process.env.LARK_APP_ID = 'cli_test_app_id';
process.env.LARK_APP_SECRET = 'test_app_secret';
