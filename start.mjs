import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = mkdtempSync(join(tmpdir(), 'webmcp-demo-'));
const certificate = join(dir, 'loopback.pem');
const privateKey = join(dir, 'loopback-key.pem');
try {
  const openssl = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=WebMCP local demo',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
    '-out', certificate, '-keyout', privateKey,
  ]);
  if (openssl.status !== 0) throw new Error('OpenSSL with -addext is required.');

  const testing = process.argv.includes('--test');
  const app = fileURLToPath(new URL(testing ? './test/demo.test.mjs' : './demo.mjs', import.meta.url));
  const child = spawn(process.execPath, testing ? ['--test', app] : [app], {
    stdio: 'inherit',
    env: { ...process.env, NODE_EXTRA_CA_CERTS: certificate, DEMO_CERT: certificate, DEMO_KEY: privateKey },
  });
  const signals = ['SIGINT', 'SIGTERM'];
  for (const signal of signals) process.on(signal, () => child.kill(signal));
  process.exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : 1)));
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
