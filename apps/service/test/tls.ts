// Throwaway certificates for hosted-mode tests, made with openssl at test time. Nothing is kept:
// each test writes them into its own temporary directory and deletes it afterwards.
import { execFileSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type Certificates = {
  /** The authority's certificate in PEM, and its file. */
  ca: string;
  caFile: string;
  /** A server certificate for 127.0.0.1 and localhost signed by that authority. */
  cert: string;
  key: string;
  certFile: string;
  keyFile: string;
};

const run = (args: string[]) => execFileSync('openssl', args, { stdio: 'pipe' });

export function makeCertificates(directory: string, name = 'test'): Certificates {
  const file = (suffix: string) => join(directory, `${name}-${suffix}`);
  const curve = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];
  run([
    'req',
    '-x509',
    ...curve,
    '-keyout',
    file('ca.key'),
    '-out',
    file('ca.pem'),
    '-days',
    '2',
    '-subj',
    '/CN=Synthetic test authority',
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-addext',
    'keyUsage=critical,keyCertSign,cRLSign',
  ]);
  run([
    'req',
    ...curve,
    '-keyout',
    file('server.key'),
    '-out',
    file('server.csr'),
    '-subj',
    '/CN=localhost',
  ]);
  writeFileSync(
    file('ext.cnf'),
    'subjectAltName=IP:127.0.0.1,DNS:localhost\nextendedKeyUsage=serverAuth\n',
  );
  run([
    'x509',
    '-req',
    '-in',
    file('server.csr'),
    '-CA',
    file('ca.pem'),
    '-CAkey',
    file('ca.key'),
    '-CAcreateserial',
    '-out',
    file('server.pem'),
    '-days',
    '2',
    '-extfile',
    file('ext.cnf'),
  ]);
  // PostgreSQL refuses a key that others can read.
  chmodSync(file('server.key'), 0o600);
  return {
    ca: readFileSync(file('ca.pem'), 'utf8'),
    caFile: file('ca.pem'),
    cert: readFileSync(file('server.pem'), 'utf8'),
    key: readFileSync(file('server.key'), 'utf8'),
    certFile: file('server.pem'),
    keyFile: file('server.key'),
  };
}
