import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import forge from 'node-forge';
import https from 'node:https';
import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';

/**
 * Saída pelo Brasil (30/12): relay.mjs (Alemanha) → saida.mjs (computador no Brasil) → SEF.
 * O servidor falso pede o certificado por renegociação, como a SEF, e só atende quem chega
 * pelo computador do Brasil (conferido pela porta de origem da conexão).
 */
function certificado(cn: string, emissor?: { cert: forge.pki.Certificate; chave: forge.pki.rsa.PrivateKey }) {
  const chaves = forge.pki.rsa.generateKeyPair(1024);
  const c = forge.pki.createCertificate();
  c.publicKey = chaves.publicKey;
  c.serialNumber = String(Math.floor(Math.random() * 1e9));
  c.validity.notBefore = new Date(Date.now() - 86400000);
  c.validity.notAfter = new Date(Date.now() + 86400000);
  c.setSubject([{ name: 'commonName', value: cn }]);
  c.setIssuer(emissor ? emissor.cert.subject.attributes : [{ name: 'commonName', value: cn }]);
  if (cn === 'localhost') c.setExtensions([{ name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }] }]);
  if (!emissor) c.setExtensions([{ name: 'basicConstraints', cA: true }]);
  c.sign(emissor ? emissor.chave : chaves.privateKey, forge.md.sha256.create());
  return { pem: forge.pki.certificateToPem(c), chavePem: forge.pki.privateKeyToPem(chaves.privateKey), cert: c, chave: chaves.privateKey };
}

const TOKEN = 'token-de-teste-do-intermediario-1234567890';
const TOKEN_SAIDA = 'token-de-teste-da-saida-pelo-brasil-0987654321';
const ac = certificado('AC TESTE');
const srv = certificado('localhost', ac);
const cli = certificado('ISA TESTE:12345678909', ac);
let iis: https.Server;
let portaIis = 0;
let porta = 0;
let dir = '';
let relay: ChildProcess;
let saida: ChildProcess | null = null;
/** Bytes que passaram pelo fio entre a saída e a "SEF". */
let fio: net.Server;
let noFio = '';
let ligacoes = 0;

const dormir = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const chamar = (caminho: string, init: RequestInit = {}) =>
  fetch(`http://127.0.0.1:${porta}${caminho}`, { ...init, headers: { authorization: `Bearer ${TOKEN}`, ...(init.headers as any) } });

async function ligarSaida(token = TOKEN_SAIDA, destino = `127.0.0.1:${(fio.address() as AddressInfo).port}`) {
  writeFileSync(join(dir, 'token.txt'), `\uFEFF${token}\r\n`);
  const p = spawn(process.execPath, ['relay/saida.mjs'], {
    env: { ...process.env, SAIDA_PONTE: `http://127.0.0.1:${porta}/saida`, SAIDA_DESTINO: destino, SAIDA_TOKEN_FILE: join(dir, 'token.txt'), SAIDA_LOG: '', SAIDA_TENTAR_MS: '200' },
    stdio: 'pipe',
  });
  let texto = '';
  p.stdout!.on('data', (d) => (texto += d));
  for (let i = 0; i < 50 && !/ligado no|recusou/.test(texto); i++) await dormir(100);
  await dormir(200);
  return { p, texto: () => texto };
}
async function desligar(p: ChildProcess | null) {
  if (!p || p.exitCode !== null) return;
  const fim = new Promise((ok) => p.once('exit', ok));
  p.kill('SIGKILL');
  await fim;
  await dormir(200);
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'saida-'));
  writeFileSync(join(dir, 'ca.pem'), ac.pem);
  iis = https.createServer({ key: srv.chavePem, cert: srv.pem, ca: ac.pem, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' }, (req, res) => {
    const sock = req.socket as import('node:tls').TLSSocket;
    const seguir = (f: () => void) => (sock.getPeerCertificate()?.subject ? f() : sock.renegotiate({ requestCert: true, rejectUnauthorized: false }, f));
    seguir(() => {
      const c = sock.getPeerCertificate();
      let tam = 0;
      req.on('data', (d) => (tam += d.length));
      req.on('end', () => {
        if (!c?.subject) { res.writeHead(403); res.end('sem certificado'); return; }
        res.writeHead(200, { 'content-type': 'text/xml' });
        res.end(req.method === 'POST' ? `<ok cn="${c.subject.CN}" tam="${tam}">${'NOTA'.repeat(500_000)}</ok>` : `<wsdl cn="${c.subject.CN}"/>`);
      });
    });
  });
  await new Promise<void>((ok) => iis.listen(0, '127.0.0.1', ok));
  portaIis = (iis.address() as AddressInfo).port;
  fio = net.createServer((a) => {
    ligacoes++;
    const b = net.connect(portaIis, '127.0.0.1');
    a.on('data', (d) => (noFio += d.toString('latin1')));
    a.pipe(b); b.pipe(a);
    a.on('error', () => b.destroy()); b.on('error', () => a.destroy());
    a.on('close', () => b.destroy()); b.on('close', () => a.destroy());
  });
  await new Promise<void>((ok) => fio.listen(0, '127.0.0.1', ok));
  porta = 40000 + Math.floor(Math.random() * 20000);
  relay = spawn(process.execPath, ['relay/relay.mjs'], {
    env: {
      ...process.env, PORT: String(porta), RELAY_TOKEN: TOKEN, RELAY_CHAVE: 'ab'.repeat(32), RELAY_DIR: dir, RELAY_SAIDA_TOKEN: TOKEN_SAIDA,
      // Porta 1: se o intermediário tentasse ir direto, daria conexão recusada.
      RELAY_DESTINO: 'https://localhost:1/ws/distribuicao/nfedownloadV2.asmx', NODE_EXTRA_CA_CERTS: join(dir, 'ca.pem'),
    },
    stdio: 'pipe',
  });
  await new Promise<void>((ok) => relay.stdout!.on('data', (d) => { if (String(d).includes('ouvindo')) ok(); }));
  expect((await chamar('/certificados/isa', { method: 'POST', body: JSON.stringify({ cert: cli.pem, key: cli.chavePem }) })).status).toBe(200);
}, 30000);

afterAll(async () => { await desligar(saida); relay?.kill(); fio?.close(); iis?.close(); });

describe('saída pelo Brasil', () => {
  it('sem o computador ligado: 503 com o motivo, sem tentar ir direto', async () => {
    const r = await chamar('/sef/isa?WSDL');
    expect(r.status).toBe(503);
    expect(((await r.json()) as any).erro).toContain('saída pelo Brasil está desligada');
  });

  it('token errado não liga', async () => {
    const e = await ligarSaida('token-errado-token-errado-token-errado-12345');
    expect(e.texto()).toContain('recusou a ligação: 401');
    await desligar(e.p);
    // O token do sistema também não serve para ligar a saída.
    const f = await ligarSaida(TOKEN);
    expect(f.texto()).toContain('recusou a ligação: 401');
    await desligar(f.p);
    expect((await chamar('/sef/isa?WSDL')).status).toBe(503);
  });

  it('com o computador ligado: certificado por renegociação, GET e POST grande, várias vezes', async () => {
    saida = (await ligarSaida()).p;
    const w = await chamar('/sef/isa?WSDL');
    expect(await w.text()).toBe('<wsdl cn="ISA TESTE:12345678909"/>');
    for (let i = 0; i < 4; i++) {
      const corpo = 'x'.repeat(300_000);
      const t = await (await chamar('/sef/isa', { method: 'POST', body: corpo })).text();
      expect(t).toContain('cn="ISA TESTE:12345678909" tam="300000"');
      expect(t.length).toBeGreaterThan(2_000_000);
    }
    expect(ligacoes).toBe(1); // reaproveita a mesma conexão, como antes
  }, 30000);

  it('no computador do Brasil só passa TLS: nada legível', () => {
    expect(noFio.length).toBeGreaterThan(1_000_000);
    expect(noFio).not.toMatch(/PRIVATE KEY|nfedownloadV2|xxxxxxxxxx|POST \//);
  });

  it('o computador cai e volta: falha com motivo e retoma sozinho', async () => {
    await desligar(saida);
    const t0 = Date.now();
    const r = await chamar('/sef/isa?WSDL');
    expect([502, 503]).toContain(r.status);
    expect((await chamar('/sef/isa?WSDL')).status).toBe(503);
    expect(Date.now() - t0).toBeLessThan(2000);
    saida = (await ligarSaida()).p;
    const t1 = Date.now();
    expect((await chamar('/sef/isa?WSDL')).status).toBe(200);
    expect(Date.now() - t1).toBeLessThan(2000);
  }, 30000);

  it('SEF fora do ar: diz o motivo e as vagas se repõem', async () => {
    await desligar(saida);
    const e = await ligarSaida(TOKEN_SAIDA, '127.0.0.1:1');
    saida = e.p;
    const r = await chamar('/sef/isa?WSDL');
    expect(r.status).toBe(503);
    expect(((await r.json()) as any).erro).toContain('ECONNREFUSED');
    await dormir(500);
    expect((await chamar('/sef/isa?WSDL')).status).toBe(503);
  }, 30000);

  it('o certificado da SEF é conferido: um servidor falso no meio não passa', async () => {
    await desligar(saida);
    const falso = certificado('localhost');
    const mau = https.createServer({ key: falso.chavePem, cert: falso.pem }, (_q, s) => s.end('falso'));
    await new Promise<void>((ok) => mau.listen(0, '127.0.0.1', ok));
    saida = (await ligarSaida(TOKEN_SAIDA, `127.0.0.1:${(mau.address() as AddressInfo).port}`)).p;
    const r = await chamar('/sef/isa?WSDL');
    expect(r.status).toBe(502);
    mau.close();
  }, 30000);
});
