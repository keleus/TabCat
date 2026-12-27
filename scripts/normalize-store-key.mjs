import { createPrivateKey } from 'node:crypto';

// Only called inside the submit step, with stdout captured by the shell.
try {
  const raw = process.env.CHROME_SERVICE_ACCOUNT_PRIVATE_KEY.trim();
  const value = raw.startsWith('"') || raw.startsWith('{') ? JSON.parse(raw) : raw;
  const pem = typeof value === 'string' ? value : value.private_key;
  const key = createPrivateKey(pem.replaceAll('\\n', '\n').replaceAll('\r', '').trim());
  if (key.asymmetricKeyType !== 'rsa') throw new Error();
  process.stdout.write(key.export({ type: 'pkcs8', format: 'pem' }));
} catch {
  console.error('::error::Invalid CHROME_SERVICE_ACCOUNT_PRIVATE_KEY. Use the complete private_key from the service account JSON, including both PEM headers.');
  process.exitCode = 1;
}
