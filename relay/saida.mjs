// Saída pelo Brasil da busca na SEF/SC (30/12/2026). Roda num servidor pequeno (ou computador) no Brasil.
//
// Desde 18/12/2026 a SEF/SC recusa acesso de IP de fora do Brasil, e o intermediário
// (relay.mjs) fica na Alemanha. Este programa se liga no intermediário e espera; quando
// chega "ligar", abre uma conexão com a SEF e repassa os bytes nos dois sentidos.
//
// - O destino é FIXO: só a SEF. Não serve para acessar mais nada.
// - Quem se conecta é ele: não abre porta no roteador nem recebe conexão de fora.
// - O que passa é TLS entre o intermediário e a SEF: aqui não há certificado nem nota legível.
// - Sem dependências: só o Node (20 ou mais novo).
//
// Token: arquivo token.txt ao lado deste programa (ou SAIDA_TOKEN_FILE).

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PASTA = path.dirname(fileURLToPath(import.meta.url));
const PONTE = new URL(process.env.SAIDA_PONTE || 'https://sef-alfa.planeelabia.com/saida');
const [HOST, PORTA] = (process.env.SAIDA_DESTINO || 'satnfe.sef.sc.gov.br:443').split(':');
const ESPERANDO = 3;
const SEM_SINAL_MS = 65_000;
const TENTAR_DE_NOVO_MS = Number(process.env.SAIDA_TENTAR_MS || 10_000);
const LOG = process.env.SAIDA_LOG ?? path.join(PASTA, 'saida.log');

function log(texto) {
  const linha = `${new Date().toLocaleString('sv')} ${texto}`;
  console.log(linha);
  if (!LOG) return;
  try {
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > 1_000_000) fs.renameSync(LOG, `${LOG}.antigo`);
    fs.appendFileSync(LOG, linha + '\n');
  } catch { /* sem disco para o log: segue */ }
}

let token = '';
try { token = fs.readFileSync(process.env.SAIDA_TOKEN_FILE || path.join(PASTA, 'token.txt'), 'utf8').replace(/^\uFEFF/, '').trim(); } catch { /* avisa abaixo */ }
if (token.length < 32) { log('token.txt ausente ou curto (mínimo 32 caracteres)'); process.exit(1); }

let ultimoEstado = '';
function estado(texto) {
  if (texto !== ultimoEstado) { ultimoEstado = texto; log(texto); }
}

/** Mantém uma vaga: liga no intermediário, espera ser usada, e então repõe. */
function vaga() {
  let reposta = false;
  const repor = (ms) => { if (!reposta) { reposta = true; setTimeout(vaga, ms); } };
  const req = (PONTE.protocol === 'http:' ? http : https).request(PONTE, {
    agent: false, headers: { connection: 'Upgrade', upgrade: 'sef-saida', authorization: `Bearer ${token}` }, timeout: 20_000,
  });
  req.on('timeout', () => req.destroy(new Error('sem resposta em 20 s')));
  req.on('error', (e) => { estado(`sem ligação com o intermediário: ${e.code || e.message}`); repor(TENTAR_DE_NOVO_MS); });
  req.on('response', (r) => { r.resume(); estado(`o intermediário recusou a ligação: ${r.statusCode}`); repor(TENTAR_DE_NOVO_MS); });
  req.on('upgrade', (_r, socket, head) => {
    estado('ligado no intermediário, esperando a busca');
    socket.setTimeout(0);
    socket.setNoDelay(true);
    let visto = Date.now();
    let resto = '';
    const vigia = setInterval(() => { if (Date.now() - visto > SEM_SINAL_MS) socket.destroy(); }, 10_000);
    const ler = (d) => {
      visto = Date.now();
      resto += d.toString('latin1');
      if (resto.length > 1000) return socket.destroy();
      let i;
      while ((i = resto.indexOf('\n')) >= 0) {
        const linha = resto.slice(0, i);
        resto = resto.slice(i + 1);
        if (linha === 'ping') socket.write('pong\n');
        else if (linha === 'ligar') { usar(); return; }
      }
    };
    const usar = () => {
      clearInterval(vigia);
      socket.off('data', ler);
      socket.pause();
      repor(0);
      const t0 = Date.now();
      let ligou = false;
      const sef = net.connect({ host: HOST, port: Number(PORTA) || 443 });
      sef.setNoDelay(true);
      sef.setTimeout(15_000, () => { if (!ligou) sef.destroy(new Error('a SEF não respondeu em 15 s')); });
      sef.on('connect', () => {
        ligou = true;
        sef.setTimeout(0);
        socket.write('ok\n');
        socket.pipe(sef);
        sef.pipe(socket);
      });
      sef.on('error', (e) => {
        log(`SEF: ${e.code || e.message}`);
        if (!ligou) socket.end(`erro ${String(e.code || e.message).replace(/[\r\n]/g, ' ')}\n`); else socket.destroy();
      });
      sef.on('close', () => { if (ligou) { log(`conexão com a SEF encerrada (${Math.round((Date.now() - t0) / 1000)} s)`); socket.destroy(); } });
      socket.on('close', () => sef.destroy());
    };
    socket.on('data', ler);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => { clearInterval(vigia); repor(TENTAR_DE_NOVO_MS); });
    if (head?.length) ler(head);
  });
  req.end();
}

process.on('uncaughtException', (e) => { log(`erro inesperado: ${e?.stack || e}`); process.exit(1); });
log(`começou; destino ${HOST}`);
for (let i = 0; i < ESPERANDO; i++) vaga();
