// Intermediário da busca na SEF/SC (01/10/2026).
//
// Por que existe: o servidor da SEF (IIS) só pede o certificado do cliente ao entrar
// em /ws/, por RENEGOCIAÇÃO TLS no meio da conexão. O fetch da Cloudflare não
// renegocia e a conexão cai (520). O Node renegocia. Então o Alfa Fiscal (Worker)
// chama este serviço, e ele fala com a SEF usando o certificado A1.
//
// O que ele faz, e só isso:
//   POST   /certificados/:id   guarda certificado + chave (PEM), cifrados em disco
//   DELETE /certificados/:id   apaga
//   ANY    /sef/:id            repassa o pedido para a URL FIXA da SEF com o certificado :id
//   GET    /adn/:id/contribuintes/...  consulta na base nacional da NFS-e (ADN), só leitura (16/11)
//   GET    /saude              responde ok (sem token)
//   UPGRADE /saida             o computador do Brasil se liga aqui (30/12, ver relay/saida.mjs)
//
// Saída pelo Brasil (30/12): desde 18/12/2026 a SEF/SC recusa acesso de IP de fora do
// Brasil, e este servidor fica na Alemanha. Com RELAY_SAIDA_TOKEN definido, a conexão com
// a SEF passa por um computador no Brasil (relay/saida.mjs), que só repassa os bytes. O TLS
// fecha entre este serviço e a SEF: o certificado e as notas não ficam visíveis lá.
//
// Segurança: toda rota (menos /saude) exige o token do Alfa Fiscal (RELAY_TOKEN).
// Não é um proxy aberto: os destinos são fixos e não vêm do pedido. No ADN, só GET
// (consulta) e só caminhos de /contribuintes/: nada de emitir nem cancelar nota. As chaves ficam
// cifradas com AES-256-GCM (RELAY_CHAVE) no volume; nada de corpo vai para o log.
//
// Sem dependências: roda direto na imagem oficial node:22-alpine.

import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import tls from 'node:tls';
import fs from 'node:fs/promises';
import path from 'node:path';

const PORTA = Number(process.env.PORT || 8080);
// Segredos do Docker Swarm chegam como arquivo (RELAY_TOKEN_FILE); a variável direta serve para teste.
import { readFileSync } from 'node:fs';
function segredo(nome) {
  const arq = process.env[`${nome}_FILE`];
  if (arq) { try { return readFileSync(arq, 'utf8').trim(); } catch { return ''; } }
  return (process.env[nome] || '').trim();
}
const TOKEN = segredo('RELAY_TOKEN');
const CHAVE_HEX = segredo('RELAY_CHAVE');
const DIR = process.env.RELAY_DIR || '/dados';
const DESTINO = new URL(process.env.RELAY_DESTINO || 'https://satnfe.sef.sc.gov.br/ws/distribuicao/nfedownloadV2.asmx');
// 16/11 (Mateus): testar com o mesmo certificado se as NFS-e aparecem na base nacional (ADN).
const DESTINO_ADN = new URL(process.env.RELAY_DESTINO_ADN || 'https://adn.nfse.gov.br');
// 30/12: com este token, a SEF só é chamada pela saída do Brasil. Vazio = direto, como antes.
const SAIDA_TOKEN = segredo('RELAY_SAIDA_TOKEN');
if (process.env.RELAY_SAIDA_TOKEN_FILE && !SAIDA_TOKEN) { console.error('RELAY_SAIDA_TOKEN_FILE sem conteúdo'); process.exit(1); }
if (SAIDA_TOKEN && SAIDA_TOKEN.length < 32) { console.error('RELAY_SAIDA_TOKEN curto (mínimo 32 caracteres)'); process.exit(1); }
if (SAIDA_TOKEN && SAIDA_TOKEN === TOKEN) { console.error('RELAY_SAIDA_TOKEN tem que ser diferente do RELAY_TOKEN'); process.exit(1); }
const LIMITE_CORPO = 2 * 1024 * 1024;
const TEMPO_SEF_MS = 60_000;

if (TOKEN.length < 32) { console.error('RELAY_TOKEN ausente ou curto (mínimo 32 caracteres)'); process.exit(1); }
if (!/^[0-9a-f]{64}$/i.test(CHAVE_HEX)) { console.error('RELAY_CHAVE precisa ter 64 caracteres hexadecimais'); process.exit(1); }
const CHAVE = Buffer.from(CHAVE_HEX, 'hex');

function tokenConfere(req, esperado = TOKEN) {
  const h = req.headers.authorization || '';
  const dado = Buffer.from(h.startsWith('Bearer ') ? h.slice(7) : '');
  const certo = Buffer.from(esperado);
  return dado.length === certo.length && crypto.timingSafeEqual(dado, certo);
}

function idValido(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(id);
}

function cifrar(texto) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', CHAVE, iv);
  const corpo = Buffer.concat([c.update(texto, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), corpo]);
}

function decifrar(buf) {
  const d = crypto.createDecipheriv('aes-256-gcm', CHAVE, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
}

// ------------------------------------------------------------------ saída pelo Brasil
//
// O computador do Brasil abre algumas conexões para cá e elas ficam esperando. Quando é
// preciso falar com a SEF, uma delas é usada: daqui vai "ligar", de lá volta "ok" (já ligado
// na SEF) ou "erro <motivo>", e a partir daí são só os bytes do TLS. O destino não é
// informado: do lado de lá ele também é fixo.

const PING_MS = 20_000;
const SEM_SINAL_MS = 65_000;
const ESPERA_LIGAR_MS = 20_000;
const MAX_ESPERANDO = 10;
const esperando = new Set();

class ErroSaida extends Error {}

function guardarSaida(socket) {
  const s = { socket, visto: Date.now(), resto: '', aoLer: null };
  s.ler = (d) => {
    s.visto = Date.now();
    s.resto += d.toString('latin1');
    if (s.resto.length > 1000) return socket.destroy();
    let i;
    while ((i = s.resto.indexOf('\n')) >= 0) {
      const linha = s.resto.slice(0, i);
      s.resto = s.resto.slice(i + 1);
      if (linha !== 'pong') { s.aoLer?.(linha); if (!s.aoLer) return; }
    }
  };
  s.ping = setInterval(() => {
    if (Date.now() - s.visto > SEM_SINAL_MS) return socket.destroy();
    socket.write('ping\n');
  }, PING_MS);
  s.soltar = () => { clearInterval(s.ping); esperando.delete(s); };
  socket.setTimeout(0);
  socket.setNoDelay(true);
  // O servidor http do Node deixa a conexão meio aberta: sem isto, o computador desligado
  // continuaria "esperando" e a busca perderia 20 s descobrindo.
  socket.allowHalfOpen = false;
  s.acabou = () => socket.destroy();
  socket.on('end', s.acabou);
  socket.on('data', s.ler);
  socket.on('error', () => socket.destroy());
  socket.on('close', () => { s.soltar(); s.aoFechar?.(); });
  esperando.add(s);
}

/** Uma conexão com a SEF feita pelo computador do Brasil. */
async function ligarPelaSaida() {
  let ultimo = null;
  // Uma conexão parada pode ter caído sem aviso: tenta as outras antes de desistir.
  // No máximo 4: o computador repõe as conexões na hora, e sem limite isto não terminaria.
  for (let tentativa = 0; tentativa < 4 && esperando.size; tentativa++) {
    const s = esperando.values().next().value;
    s.soltar();
    try {
      await new Promise((ok, falha) => {
        const prazo = setTimeout(() => falha(new ErroSaida('o computador do Brasil não respondeu')), ESPERA_LIGAR_MS);
        const fim = (f, v) => { clearTimeout(prazo); s.aoLer = null; s.aoFechar = null; f(v); };
        s.aoFechar = () => fim(falha, new ErroSaida('a conexão com o computador do Brasil caiu'));
        s.aoLer = (linha) => (linha === 'ok' ? fim(ok) : fim(falha, Object.assign(new ErroSaida(`o computador do Brasil não alcançou a SEF (${linha.replace(/^erro /, '').slice(0, 120)})`), { definitivo: true })));
        s.socket.write('ligar\n');
      });
      s.socket.off('data', s.ler);
      s.socket.off('end', s.acabou);
      s.socket.pause();
      return s.socket;
    } catch (e) {
      s.socket.destroy();
      ultimo = e;
      if (e.definitivo) break; // ele respondeu que a SEF não atende: tentar outra conexão não muda nada
    }
  }
  throw ultimo ?? new ErroSaida('a saída pelo Brasil está desligada (o computador que faz a busca está desligado ou sem internet)');
}

const arquivo = (id) => path.join(DIR, `${id}.cert`);
const agentes = new Map();

function esquecerAgentes(id) {
  for (const destino of ['sef', 'adn']) {
    agentes.get(`${destino}:${id}`)?.destroy();
    agentes.delete(`${destino}:${id}`);
  }
}

async function agenteDo(id, destino = 'sef') {
  const chaveAgente = `${destino}:${id}`;
  if (agentes.has(chaveAgente)) return agentes.get(chaveAgente);
  let bruto;
  try { bruto = await fs.readFile(arquivo(id)); } catch { return null; }
  const { cert, key } = JSON.parse(decifrar(bruto));
  if (destino === 'adn') {
    // O ADN pede o certificado logo no aperto de mão, sem renegociação: agente comum.
    const agenteAdn = new https.Agent({ cert, key, keepAlive: true, minVersion: 'TLSv1.2' });
    agentes.set(chaveAgente, agenteAdn);
    return agenteAdn;
  }
  // keepAlive: a renegociação acontece uma vez por conexão; reaproveitar evita refazer.
  // Sem retomada de sessão: na renegociação o servidor precisa fazer o aperto de mão
  // completo e pedir o certificado. Se a sessão for retomada, o certificado não vai.
  const agente = new https.Agent({
    cert, key, keepAlive: true, maxSockets: 1, maxCachedSessions: 0,
    secureOptions: crypto.constants.SSL_OP_NO_TICKET, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2',
  });
  if (SAIDA_TOKEN) {
    agente.createConnection = (opcoes, pronto) => {
      ligarPelaSaida().then((socket) => pronto(null, tls.connect({ ...opcoes, socket })), pronto);
    };
  }
  agentes.set(chaveAgente, agente);
  return agente;
}

function lerCorpo(req) {
  return new Promise((ok, falha) => {
    const partes = [];
    let tam = 0;
    req.on('data', (p) => {
      tam += p.length;
      if (tam > LIMITE_CORPO) { falha(new Error('corpo grande demais')); req.destroy(); return; }
      partes.push(p);
    });
    req.on('end', () => ok(Buffer.concat(partes)));
    req.on('error', falha);
  });
}

function responder(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function repassar(agente, metodo, consulta, headers, corpo, destino = DESTINO, caminho = DESTINO.pathname) {
  return new Promise((ok, falha) => {
    const req = https.request({
      host: destino.hostname, port: Number(destino.port) || 443, path: caminho + consulta, method: metodo, agent: agente,
      servername: destino.hostname, headers, timeout: TEMPO_SEF_MS,
    }, (r) => {
      const partes = [];
      r.on('data', (p) => partes.push(p));
      r.on('end', () => ok({ status: r.statusCode || 502, tipo: r.headers['content-type'], corpo: Buffer.concat(partes) }));
      r.on('error', falha);
    });
    req.on('timeout', () => req.destroy(new Error(`${destino.hostname} não respondeu em 60 s`)));
    req.on('error', falha);
    if (corpo?.length) req.write(corpo);
    req.end();
  });
}

const servidor = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://relay');
  const partes = url.pathname.split('/').filter(Boolean);
  try {
    if (req.method === 'GET' && url.pathname === '/saude') return responder(res, 200, { ok: true });
    if (!tokenConfere(req)) return responder(res, 401, { erro: 'não autorizado' });

    if (partes[0] === 'certificados' && idValido(partes[1]) && partes.length === 2) {
      const id = partes[1];
      if (req.method === 'POST') {
        const { cert, key } = JSON.parse((await lerCorpo(req)).toString('utf8'));
        if (typeof cert !== 'string' || typeof key !== 'string' || !cert.includes('BEGIN CERTIFICATE') || !key.includes('PRIVATE KEY')) {
          return responder(res, 400, { erro: 'certificado ou chave inválidos' });
        }
        // Confere se a chave é do certificado antes de guardar.
        tls.createSecureContext({ cert, key });
        await fs.mkdir(DIR, { recursive: true });
        await fs.writeFile(arquivo(id), cifrar(JSON.stringify({ cert, key })), { mode: 0o600 });
        esquecerAgentes(id);
        console.log(`certificado ${id} guardado`);
        return responder(res, 200, { ok: true });
      }
      if (req.method === 'DELETE') {
        esquecerAgentes(id);
        await fs.rm(arquivo(id), { force: true });
        console.log(`certificado ${id} apagado`);
        return responder(res, 200, { ok: true });
      }
    }

    if (partes[0] === 'sef' && idValido(partes[1]) && partes.length === 2 && (req.method === 'GET' || req.method === 'POST')) {
      const agente = await agenteDo(partes[1]);
      if (!agente) return responder(res, 404, { erro: 'certificado não está no intermediário' });
      // Só a consulta (?WSDL) passa; o caminho é sempre o da SEF.
      const consulta = url.search === '?WSDL' || url.search === '?wsdl' ? '?WSDL' : '';
      const corpo = req.method === 'POST' ? await lerCorpo(req) : null;
      const headers = {};
      if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];
      if (req.headers['soapaction']) headers['soapaction'] = req.headers['soapaction'];
      if (corpo) headers['content-length'] = String(corpo.length);
      const t0 = Date.now();
      // Antes de um POST, um GET da descrição do serviço na MESMA conexão (maxSockets 1):
      // a renegociação para pedir o certificado acontece nele, sem corpo em trânsito.
      // Renegociar no meio de um POST depende de o servidor guardar o corpo enquanto isso.
      if (req.method === 'POST') await repassar(agente, 'GET', '?WSDL', {}, null);
      const r = await repassar(agente, req.method, consulta, headers, corpo);
      console.log(`sef ${req.method}${consulta} -> ${r.status} em ${Date.now() - t0} ms`);
      res.writeHead(r.status, { 'content-type': r.tipo || 'text/xml; charset=utf-8', 'x-relay-ms': String(Date.now() - t0) });
      return res.end(r.corpo);
    }

    // Base nacional da NFS-e (ADN), 16/11: só consulta, só /contribuintes/ (ou /contribuinte/), host fixo.
    if (partes[0] === 'adn' && idValido(partes[1])) {
      if (req.method !== 'GET') return responder(res, 405, { erro: 'no ADN o intermediário só consulta (GET)' });
      const caminho = url.pathname.slice(`/adn/${partes[1]}`.length);
      if (!/^\/contribuintes?\/[A-Za-z0-9/_.-]+$/.test(caminho) || caminho.includes('..')) {
        return responder(res, 404, { erro: 'no ADN só os caminhos de /contribuintes/ (ou /contribuinte/)' });
      }
      if (!/^(\?[A-Za-z0-9=&_.-]*)?$/.test(url.search)) return responder(res, 400, { erro: 'consulta inválida' });
      const agente = await agenteDo(partes[1], 'adn');
      if (!agente) return responder(res, 404, { erro: 'certificado não está no intermediário' });
      const t0 = Date.now();
      const base = DESTINO_ADN.pathname.replace(/\/+$/, '');
      const r = await repassar(agente, 'GET', url.search, { accept: 'application/json' }, null, DESTINO_ADN, base + caminho);
      console.log(`adn GET ${caminho} -> ${r.status} em ${Date.now() - t0} ms`);
      res.writeHead(r.status, { 'content-type': r.tipo || 'application/json; charset=utf-8', 'x-relay-ms': String(Date.now() - t0) });
      return res.end(r.corpo);
    }

    return responder(res, 404, { erro: 'rota inexistente' });
  } catch (e) {
    console.error(`erro: ${e?.code || ''} ${e?.message || e}`);
    // 503 e não 502: a Cloudflare troca o texto do 502 por "error code: 502" e o motivo se perde.
    if (e instanceof ErroSaida) return responder(res, 503, { erro: e.message });
    return responder(res, 502, { erro: `intermediário: ${e?.code ? e.code + ' ' : ''}${e?.message || e}` });
  }
});

servidor.on('upgrade', (req, socket) => {
  const recusar = (linha) => socket.end(`HTTP/1.1 ${linha}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
  socket.on('error', () => socket.destroy());
  if (!SAIDA_TOKEN || new URL(req.url, 'http://relay').pathname !== '/saida' || String(req.headers.upgrade).toLowerCase() !== 'sef-saida') return recusar('404 Not Found');
  if (!tokenConfere(req, SAIDA_TOKEN)) return recusar('401 Unauthorized');
  if (esperando.size >= MAX_ESPERANDO) return recusar('429 Too Many Requests');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: sef-saida\r\n\r\n');
  guardarSaida(socket);
});

servidor.listen(PORTA, () => console.log(`intermediário SEF/ADN ouvindo na porta ${PORTA}`));
