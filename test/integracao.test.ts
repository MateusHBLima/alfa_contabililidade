import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import forge from 'node-forge';
import { readFileSync } from 'node:fs';
import { D1Local, R2Local } from './d1-local';
import { Repo } from '../src/db/repo';
import { Auditoria } from '../src/db/auditoria';
import { importarArquivos } from '../src/nfe/importador';
import { gerarXmlCorrigido, verificarInvariantes } from '../src/nfe/serializer';
import { parseNFe, lerEventoNFe } from '../src/nfe/parser';
import { detectarAlertas } from '../src/rules/alertas';
import { aprender, chavesDoItem, sugerir } from '../src/rules/engine';
import { TODAS_PERMISSOES, type Sessao } from '../src/auth/permissoes';
import { gerarHashSenha, conferirSenha } from '../src/auth/senha';
import app from '../src/index';
import { gerarTotp } from '../src/auth/totp';

/**
 * Teste de integração: o sistema inteiro contra um SQLite de verdade.
 *
 * Prova que as migrações aplicam, que o repositório escreve, que o motor de regras
 * aprende entre uma nota e outra, que a auditoria encadeia e que a exportação valida.
 */

const XML = readFileSync(new URL('./fixtures/nfe-exemplo.xml', import.meta.url), 'utf8');
const EVENTO = readFileSync(new URL('./fixtures/evento-cancelamento-sintetico.xml', import.meta.url), 'utf8');
const SEED = 'semente-de-teste';

const CHAVE_ORIGINAL = '42260783646984003044550010005047671000722978'; // 44 dígitos

/** Segunda nota do mesmo fornecedor: outra chave, outro número, mesmos produtos. */
function outraNota(xml: string, sufixo: string, mudancas: [string, string][] = []): string {
  const chaveNova = CHAVE_ORIGINAL.slice(0, 44 - sufixo.length) + sufixo;
  let out = xml
    .replaceAll(CHAVE_ORIGINAL, chaveNova)
    .replace('<nNF>504767</nNF>', `<nNF>5047${sufixo}</nNF>`)
    .replace('<dhEmi>2026-07-14T09:31:00-03:00</dhEmi>', '<dhEmi>2026-08-14T09:31:00-03:00</dhEmi>');
  for (const [de, para] of mudancas) out = out.replace(de, para);
  return out;
}

/** Lê um zip "store": devolve nome -> conteúdo. Leitor independente do escritor. */
const lerZip = (b: Uint8Array) => {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const out = new Map<string, string>();
  let p = 0;
  while (dv.getUint32(p, true) === 0x04034b50) {
    const tam = dv.getUint32(p + 18, true);
    const nomeLen = dv.getUint16(p + 26, true);
    const extra = dv.getUint16(p + 28, true);
    const nome = new TextDecoder().decode(b.slice(p + 30, p + 30 + nomeLen));
    const ini = p + 30 + nomeLen + extra;
    out.set(nome, new TextDecoder().decode(b.slice(ini, ini + tam)));
    p = ini + tam;
  }
  return out;
};

let db: D1Local;
let r2: R2Local;
let sessao: Sessao;
let repo: Repo;

/**
 * 23/10: usuário novo nasce com link de acesso, não com senha provisória. Usa o link
 * (como a pessoa faria na tela) e devolve a senha criada.
 */
async function senhaPeloLink(
  amb: () => unknown, criado: { link: { codigo: string } }, senha = 'frase criada pelo link 1',
): Promise<string> {
  const r = await app.fetch(new Request('http://x/api/acesso/usar', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ codigo: criado.link.codigo, senha }),
  }), amb() as never);
  if (r.status !== 200) throw new Error(`link de acesso: ${r.status} ${await r.text()}`);
  return senha;
}

async function semear() {
  db = new D1Local();
  db.migrar();
  r2 = new R2Local();

  // tenant, permissões e papéis vêm da migração 0003 — não duplicamos aqui.
  // Só o usuário é criado, porque senha não entra em migração.
  await db.prepare(
    'INSERT INTO usuarios (id, tenant_id, email, nome, senha_hash, criado_em) VALUES (?,?,?,?,?,?)',
  ).bind('u1', 'alfa', 'contadora@alfacontabil.net', 'Contadora',
    await gerarHashSenha('uma frase de senha longa'), new Date().toISOString()).run();

  await db.prepare('INSERT INTO usuario_papeis (usuario_id, papel_id) VALUES (?,?)')
    .bind('u1', 'papel-admin').run();

  sessao = {
    usuarioId: 'u1', tenantId: 'alfa', email: 'contadora@alfacontabil.net', nome: 'Contadora',
    permissoes: new Set(TODAS_PERMISSOES), empresas: null, deveTrocarSenha: false,
  };

  repo = new Repo(db as any, { sessao, ip: '1.2.3.4', requestId: 'req-1' }, SEED);
}

beforeEach(semear);

describe('as migrações aplicam num SQLite real', () => {
  it('cria as 17 tabelas e já traz a semente', () => {
    const tabelas = db.consultar<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    );
    expect(tabelas.length).toBe(40); // + extensoes_produto (0041) // + questor_envios (0038) // + naturezas_empresa (0036) // + links_acesso (0034) // + segmento_regras e aviso_item (0033) // + produtos_nao_fecharam (0017), regras_icms (0018), certificados (0020), captura_empresas, captura_caixa e captura_buscas (0021), apuracao_marcas (0026), produto_atencao (0031), conversas do assistente (0032: conversa, mensagem, evento)
    expect(db.consultar('SELECT 1 FROM tenants')).toHaveLength(1);
    expect(db.consultar('SELECT 1 FROM papeis')).toHaveLength(4); // + Somente leitura (0029)
  });

  it('as chaves estrangeiras estão ativas e valem', async () => {
    await expect(
      db.prepare('INSERT INTO usuario_papeis (usuario_id, papel_id) VALUES (?,?)')
        .bind('inexistente', 'papel-admin').run(),
    ).rejects.toThrow();
  });
});

describe('login contra o banco', () => {
  it('a senha gravada confere', async () => {
    const u = await db.prepare('SELECT senha_hash FROM usuarios WHERE email = ?')
      .bind('contadora@alfacontabil.net').first<{ senha_hash: string }>();
    expect(await conferirSenha('uma frase de senha longa', u!.senha_hash)).toBe(true);
    expect(await conferirSenha('outra coisa', u!.senha_hash)).toBe(false);
  });
});

describe('cadastro de empresa', () => {
  it('grava e registra na auditoria', async () => {
    const id = await repo.criarEmpresa({
      cnpj: '11.222.333/0001-81', razaoSocial: 'MERCADO PILOTO LTDA',
      uf: 'SC', perfil: 'revenda', cnaePrincipal: '4711302',
    });

    const e = await repo.obterEmpresa(id);
    expect(e.cnpj).toBe('11222333000181'); // pontuação removida
    expect(e.perfil).toBe('revenda');

    const trilha = db.consultar("SELECT * FROM auditoria WHERE entidade='empresa'");
    expect(trilha).toHaveLength(1);
    expect(trilha[0].usuario_email).toBe('contadora@alfacontabil.net');
  });

  it('o recorte por empresa é respeitado na listagem', async () => {
    const a = await repo.criarEmpresa({ cnpj: '11222333000181', razaoSocial: 'A', perfil: 'revenda' });
    await repo.criarEmpresa({ cnpj: '22333444000192', razaoSocial: 'B', perfil: 'revenda' });

    const limitado = new Repo(
      db as any,
      { sessao: { ...sessao, empresas: new Set([a]), permissoes: new Set(['notas.visualizar'] as any) }, ip: null, requestId: 'r' },
      SEED,
    );
    const vistas = await limitado.listarEmpresas();
    expect(vistas.map((e: any) => e.razao_social)).toEqual(['A']);
  });
});

describe('importar uma nota de verdade', () => {
  let empresaId: string;
  beforeEach(async () => {
    empresaId = await repo.criarEmpresa({
      cnpj: '11222333000181', razaoSocial: 'MERCADO PILOTO LTDA', uf: 'SC', perfil: 'revenda',
    });
  });

  /**
   * A primeira nota real do cliente tinha 20 itens e derrubou a importação em
   * produção com "D1_ERROR: too many SQL variables". A nota de teste tinha 3,
   * e o SQLite local aceitava quase mil parâmetros — a suíte ficou verde
   * enquanto o cliente via erro na tela.
   *
   * Este teste monta uma nota grande de propósito. Com o dublê agora recusando
   * mais de 100 parâmetros por consulta, ele falha se alguém voltar a montar
   * uma consulta proporcional ao número de itens.
   */
  it('nota grande importa inteira — a consulta de regras não cresce sem limite', async () => {
    const itens = Array.from({ length: 40 }, (_, i) => {
      const n = i + 1;
      return `<det nItem="${n}">
        <prod><cProd>P${n}</cProd><cEAN>789100010${String(n).padStart(4, '0')}</cEAN>
          <xProd>PRODUTO ${n}</xProd><NCM>1806${String(n % 90).padStart(2, '0')}</NCM>
          <CFOP>5102</CFOP><uCom>UN</uCom><qCom>1.0000</qCom>
          <vUnCom>10.00</vUnCom><vProd>10.00</vProd></prod>
        <imposto><ICMS><ICMS00><CST>00</CST></ICMS00></ICMS></imposto>
      </det>`;
    }).join('\n');

    const grande = XML
      .replace(/<det nItem="1">[\s\S]*<\/det>/, itens)
      .replace(CHAVE_ORIGINAL, CHAVE_ORIGINAL.slice(0, 42) + '99')
      .replace('<nNF>504767</nNF>', '<nNF>504768</nNF>');

    const r = await importarArquivos(repo, r2 as any, empresaId, [
      { nome: 'grande.xml', conteudo: grande },
    ]);

    expect(r.arquivos[0]!.status).toBe('importada');
    expect(r.importadas).toBe(1);
    expect(r.arquivos[0]!.itens).toBe(40);
    expect(db.consultar('SELECT * FROM itens')).toHaveLength(40);
  });

  /**
   * Quando a importação falha no meio, não pode sobrar nota sem item na tela —
   * foi exatamente o que o cliente viu: "0 importadas, 1 recusada" e a nota
   * listada com 0 itens.
   */
  it('importação que falha não deixa nota órfã', async () => {
    const quebrado = { ...(r2 as any), put: async () => { throw new Error('R2 fora do ar'); } };

    const r = await importarArquivos(repo, quebrado as any, empresaId, [
      { nome: 'n.xml', conteudo: XML },
    ]);

    expect(r.importadas).toBe(0);
    expect(r.recusadas).toBe(1);
    expect(db.consultar('SELECT * FROM notas')).toHaveLength(0);
  });

  it('nota órfã de uma falha anterior não bloqueia o reenvio do arquivo', async () => {
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'n.xml', conteudo: XML }]);

    // Reproduz o estado que o cliente viu em produção: a nota ficou na tela,
    // sem item nenhum, porque a gravação dos itens falhou.
    db.consultar('DELETE FROM itens');
    expect(db.consultar('SELECT * FROM notas')).toHaveLength(1);

    const r = await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'n.xml', conteudo: XML }]);

    expect(r.arquivos[0]!.status).toBe('importada');
    expect(db.consultar('SELECT * FROM notas')).toHaveLength(1);
    expect(db.consultar('SELECT * FROM itens')).toHaveLength(3);
  });

  it('nota completa continua sendo recusada como duplicada', async () => {
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'n.xml', conteudo: XML }]);
    const r = await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'n.xml', conteudo: XML }]);
    expect(r.arquivos[0]!.status).toBe('duplicada');
    expect(db.consultar('SELECT * FROM itens')).toHaveLength(3);
  });

  /* Retorno de 16-17/09, primeiro lote real (78 arquivos, importacao quinzenal).
     O medo dela: importar dia 1-15, tratar, e depois importar 1-30 "e desfazer
     tudo que eu tinha feito". O servidor nunca desfez - mas tambem nunca DISSE. */
  it('reimportar nota já tratada não toca em nada — e diz quantos itens ela já tinha conferido', async () => {
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'n.xml', conteudo: XML }]);
    db.consultar("UPDATE itens SET revisado = 1, cfop_novo = '1556' WHERE n_item IN (1, 2)");
    const antes = JSON.stringify(db.consultar('SELECT * FROM itens ORDER BY n_item'));

    const r = await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'n.xml', conteudo: XML }]);

    expect(r.arquivos[0]!.status).toBe('duplicada');
    expect(r.arquivos[0]!.itensConferidos).toBe(2);
    expect(r.arquivos[0]!.motivo).toMatch(/2 de 3 itens conferidos/);
    expect(r.arquivos[0]!.motivo).toMatch(/nada foi alterado/);
    expect(r.duplicadasTratadas).toBe(1);
    expect(JSON.stringify(db.consultar('SELECT * FROM itens ORDER BY n_item'))).toBe(antes);
  });

  it('o mesmo arquivo enviado duas vezes AO MESMO TEMPO: uma nota, nenhum item perdido, nenhum erro de banco na tela', async () => {
    const rs = await Promise.all([
      importarArquivos(repo, r2 as any, empresaId, [{ nome: 'n.xml', conteudo: XML }]),
      importarArquivos(repo, r2 as any, empresaId, [{ nome: 'n.xml', conteudo: XML }]),
    ]);
    const status = rs.map((r) => r.arquivos[0]!.status).sort();
    expect(status).toEqual(['duplicada', 'importada']);
    expect(db.consultar('SELECT * FROM notas')).toHaveLength(1);
    expect(db.consultar('SELECT * FROM itens')).toHaveLength(3);
    for (const r of rs) expect(r.arquivos[0]!.motivo ?? '').not.toMatch(/UNIQUE|constraint/i);
  });

  /* "ali ele fala que importou 77 notas. Ok. Mas na verdade eu tinha 78 XMLs
     porque um deles era um evento." O evento saia como recusada, com mensagem de
     parser. Era um CANCELAMENTO. */
  it('XML de evento não é recusa anônima: diz que é cancelamento, de qual nota, e o que fazer', async () => {
    const r = await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'NFe_Evento.xml', conteudo: EVENTO }]);
    const a = r.arquivos[0]!;
    expect(a.status).toBe('evento');
    expect(r.eventos).toBe(1);
    expect(r.recusadas).toBe(0);
    expect(a.motivo).toMatch(/CANCELAMENTO da NF 123 \(série 1\) em 20\/07\/2026/);
    expect(a.motivo).toMatch(/faturamento incorreto/);
    expect(a.motivo).toMatch(/não está no sistema/);
    expect(a.motivo).toMatch(/Marcar como cancelada/);   // desde 23/09: se ela vier depois
    expect(a.evento).toMatchObject({ tipo: '110111', cancela: true, notaNoSistema: false });
    // Evento nao vira nota nem item.
    expect(db.consultar('SELECT * FROM notas')).toHaveLength(0);
  });

  it('evento de nota que JÁ está no sistema: marca a nota como cancelada, sem mexer nos itens (23/09)', async () => {
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'n.xml', conteudo: XML }]);
    db.consultar('UPDATE itens SET revisado = 1');
    const doEvento = EVENTO.replaceAll('42260711222333000181550010000001231000000019', CHAVE_ORIGINAL);

    const r = await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'ev.xml', conteudo: doEvento }]);

    expect(r.arquivos[0]!.motivo).toMatch(/ESTÁ no sistema/);
    expect(r.arquivos[0]!.motivo).toMatch(/3 item\(ns\) já conferido/);
    expect(r.arquivos[0]!.notaId).toBeTruthy();
    expect(r.arquivos[0]!.motivo).toMatch(/Marcada como CANCELADA/);
    expect(db.consultar('SELECT * FROM itens WHERE revisado = 1')).toHaveLength(3);
    const n = db.consultar('SELECT cancelada_em, cancelada_motivo FROM notas')[0] as any;
    expect(n.cancelada_em).toBeTruthy();
    expect(n.cancelada_motivo).toMatch(/faturamento incorreto/);
    // Reimportar o mesmo evento não repete nada.
    const trilha = (db.consultar(`SELECT COUNT(*) AS q FROM auditoria WHERE campo = 'cancelada'`)[0] as any).q;
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'ev.xml', conteudo: doEvento }]);
    expect((db.consultar(`SELECT COUNT(*) AS q FROM auditoria WHERE campo = 'cancelada'`)[0] as any).q).toBe(trilha);
  });

  it('os dois nProt do evento não se confundem: o da nota e o do evento', () => {
    const ev = lerEventoNFe(EVENTO)!;
    expect(ev.protocoloNota).toBe('142260000000001');
    expect(ev.protocoloEvento).toBe('142260000000002');
    expect(lerEventoNFe(XML)).toBeNull();
  });

  /* O primeiro uso real: a contadora abriu as notas, conferiu item a item,
     concordou com o que o motor tinha preenchido — e o sistema entendeu que ela
     não tinha feito nada, porque nenhum valor mudou. "0 de 38 revisados", todas
     as notas de volta como "a revisar", trabalho descartado em silêncio.

     Concordar com a sugestão é a ação MAIS COMUM, porque o motor existe para
     acertar sozinho. Era o caminho mais frequente que não gravava nada. */
  it('confirmar a sugestão sem mudar valor conta como trabalho', async () => {
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'n.xml', conteudo: XML }]);

    const item = db.consultar('SELECT * FROM itens LIMIT 1')[0];
    expect(item.revisado).toBe(0);

    // Reenvia EXATAMENTE o que já estava lá — é o que a tela manda quando a
    // pessoa olha, concorda e segue.
    await repo.alterarItem(item.id, [
      { campo: 'cfop', valor: item.cfop_novo, origem: 'manual' },
    ]);

    const depois = db.consultar('SELECT * FROM itens WHERE id = ?', [item.id])[0];
    expect(depois.revisado).toBe(1);
    expect(depois.revisado_em).toBeTruthy();
    // O valor não mudou, então não há evento de alteração — mas há de conferência.
    expect(depois.cfop_novo).toBe(item.cfop_novo);
    const trilha = db.consultar("SELECT * FROM auditoria WHERE campo = 'conferido'");
    expect(trilha.length).toBeGreaterThan(0);
  });

  it('conferir a nota inteira marca todos os itens e some do "a tratar"', async () => {
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'n.xml', conteudo: XML }]);
    const notaId = db.consultar('SELECT id FROM notas')[0].id;
    const ids = db.consultar('SELECT id FROM itens').map((i: any) => i.id);

    const marcados = await repo.conferirItens(notaId, ids);
    expect(marcados).toBe(3);

    const [nota] = await repo.listarNotas(empresaId);
    expect(nota.itens_revisados).toBe(nota.total_itens);

    // Conferir de novo não conta duas vezes.
    expect(await repo.conferirItens(notaId, ids)).toBe(0);
  });

  it('desconferir devolve o item para pendente', async () => {
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'n.xml', conteudo: XML }]);
    const notaId = db.consultar('SELECT id FROM notas')[0].id;
    const item = db.consultar('SELECT * FROM itens LIMIT 1')[0];

    await repo.conferirItens(notaId, [item.id]);
    expect(db.consultar('SELECT * FROM itens WHERE id = ?', [item.id])[0].revisado).toBe(1);

    await repo.desconferirItem(item.id);
    const depois = db.consultar('SELECT * FROM itens WHERE id = ?', [item.id])[0];
    expect(depois.revisado).toBe(0);
    expect(depois.revisado_por).toBeNull();
  });

  it('grava nota, itens, fornecedor e o XML no R2', async () => {
    const r = await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'nota.xml', conteudo: XML }]);

    expect(r.importadas).toBe(1);
    expect(r.arquivos[0]!.itens).toBe(3);

    const notas = db.consultar('SELECT * FROM notas');
    expect(notas).toHaveLength(1);
    expect(notas[0].emit_cnpj).toBe('83646984003044');
    expect(notas[0].competencia).toBe('2026-07');
    expect(notas[0].origem).toBe('upload');

    const itens = db.consultar('SELECT * FROM itens ORDER BY n_item');
    expect(itens).toHaveLength(3);
    expect(itens[0].cst_origem).toBe('00');       // guardado para comparação futura
    expect(itens[0].cfop_original).toBe('5102');

    const forn = db.consultar('SELECT * FROM fornecedores');
    expect(forn).toHaveLength(1);
    expect(forn[0].notas_recebidas).toBe(1);

    expect(r2.objetos.size).toBe(1);
    expect([...r2.objetos.values()][0]!.corpo).toBe(XML);
  });

  it('na primeira vez, tudo cai no perfil da empresa', async () => {
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'n.xml', conteudo: XML }]);
    const itens = db.consultar('SELECT * FROM itens');
    expect(itens.every((i: any) => i.cfop_origem === 'perfil')).toBe(true);
    expect(itens.every((i: any) => i.cfop_novo === '1102')).toBe(true); // revenda, SC->SC
  });

  it('a mesma nota duas vezes é detectada como duplicada', async () => {
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'n.xml', conteudo: XML }]);
    const r2a = await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'n.xml', conteudo: XML }]);
    expect(r2a.duplicadas).toBe(1);
    expect(db.consultar('SELECT * FROM notas')).toHaveLength(1);
  });

  it('arquivo inválido é recusado com motivo, sem derrubar o lote', async () => {
    const r = await importarArquivos(repo, r2 as any, empresaId, [
      { nome: 'boa.xml', conteudo: XML },
      { nome: 'lixo.xml', conteudo: '<nada/>' },
    ]);
    expect(r.importadas).toBe(1);
    expect(r.recusadas).toBe(1);
    expect(r.arquivos.find((a) => a.arquivo === 'lixo.xml')!.motivo).toContain('NFe');
  });

  it('o lote fica registrado com a origem', async () => {
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'n.xml', conteudo: XML }], 'email');
    const lote = db.consultar('SELECT * FROM lotes_importacao')[0];
    expect(lote.origem).toBe('email');
    expect(lote.importadas).toBe(1);
  });
});

describe('o ciclo que faz o produto valer — a segunda nota vem pronta', () => {
  it('a contadora corrige uma vez e a nota seguinte já chega preenchida', async () => {
    const empresaId = await repo.criarEmpresa({
      cnpj: '11222333000181', razaoSocial: 'MERCADO PILOTO', uf: 'SC', perfil: 'revenda',
    });

    // --- competência 1: importa e corrige o item 1 para ST -----------------
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'jul.xml', conteudo: XML }]);

    const nota1 = parseNFe(XML);
    const item1 = nota1.itens[0]!;
    const chaves = chavesDoItem(item1, nota1.emit.cnpj);
    const antes = await repo.carregarRegrasCandidatas(empresaId, chaves);
    expect(antes).toHaveLength(0); // o sistema não sabia nada

    const sugestao = sugerir('cfop', item1, antes, {
      perfil: 'revenda', ufEmitente: 'SC', ufDestinatario: 'SC',
    });
    expect(sugestao.origem).toBe('perfil');

    await repo.aplicarAprendizado(
      empresaId,
      aprender({ item: item1, emitCnpj: nota1.emit.cnpj, campo: 'cfop', valorFinal: '1403', sugestao }),
    );

    const itemId = db.consultar('SELECT id FROM itens WHERE n_item = 1')[0].id;
    await repo.alterarItem(itemId, [{ campo: 'cfop', valor: '1403', origem: 'manual' }]);

    // --- competência 2: mesma mercadoria, nota nova ------------------------
    const agosto = outraNota(XML, '99');
    const r = await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'ago.xml', conteudo: agosto }]);
    expect(r.importadas).toBe(1);

    const chaveNova = parseNFe(agosto).chave;
    const notaId = db.consultar('SELECT id FROM notas WHERE chave = ?', chaveNova)[0].id;
    const itens2 = db.consultar('SELECT * FROM itens WHERE nota_id = ? ORDER BY n_item', notaId);

    // O item 1 chegou com o CFOP que a contadora ensinou, e sabendo de onde veio.
    expect(itens2[0].cfop_novo).toBe('1403');
    expect(String(itens2[0].cfop_origem)).toMatch(/^regra:/);

    // Os outros não foram ensinados: continuam no palpite do perfil.
    expect(itens2[1].cfop_origem).toBe('perfil');
  });

  it('"aplicar a todo o fornecedor" pega produto que nunca foi visto', async () => {
    const empresaId = await repo.criarEmpresa({
      cnpj: '11222333000181', razaoSocial: 'MERCADO PILOTO', uf: 'SC', perfil: 'revenda',
    });
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'jul.xml', conteudo: XML }]);

    const nota1 = parseNFe(XML);
    await repo.aplicarAprendizado(
      empresaId,
      aprender({
        item: nota1.itens[0]!, emitCnpj: nota1.emit.cnpj, campo: 'cfop',
        valorFinal: '1403', sugestao: null, fixar: true, apenasNiveis: [5],
      }),
    );

    // nota nova, com um produto que nunca apareceu
    const comProdutoNovo = outraNota(XML, '88', [
      ['<cProd>7891</cProd>', '<cProd>NOVO123</cProd>'],
      ['<cEAN>7891000100103</cEAN>', '<cEAN>SEM GTIN</cEAN>'],
      ['<NCM>18069000</NCM>', '<NCM>21069090</NCM>'],
    ]);
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'nova.xml', conteudo: comProdutoNovo }]);

    const notaId = db.consultar('SELECT id FROM notas WHERE chave = ?', parseNFe(comProdutoNovo).chave)[0].id;
    const item = db.consultar('SELECT * FROM itens WHERE nota_id = ? AND n_item = 1', notaId)[0];

    expect(item.cfop_novo).toBe('1403');            // o padrão do fornecedor pegou
    expect(String(item.cfop_origem)).toMatch(/^regra:/);
  });
});

describe('alertas contra o histórico real do banco', () => {
  it('detecta que o produto entrou em substituição tributária', async () => {
    const empresaId = await repo.criarEmpresa({
      cnpj: '11222333000181', razaoSocial: 'MERCADO PILOTO', uf: 'SC', perfil: 'revenda',
    });
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'jul.xml', conteudo: XML }]);

    // mesma mercadoria, mas agora o fornecedor mandou com CST 60 e NCM diferente
    const mudou = outraNota(XML, '77', [
      ['<CST>00</CST><vICMS>15.30</vICMS>', '<CST>60</CST><vICMS>15.30</vICMS>'],
      ['<NCM>18069000</NCM>', '<NCM>17049090</NCM>'],
    ]);
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'ago.xml', conteudo: mudou }]);

    const nova = parseNFe(mudou);
    const historico = await repo.carregarHistoricoProdutos(empresaId, nova.emit.cnpj, null);
    const h = historico.get('7891');
    expect(h).toBeDefined();
    expect(h!.vezesVisto).toBeGreaterThanOrEqual(1);

    // compara o item novo contra o que sabíamos ANTES dele
    const alertas = detectarAlertas(nova.itens[0]!, {
      historico: { ...h!, ncm: '18069000', cstOrigem: '00' },
      cfopEntrada: '1102', confianca: 'media', regraSuspeita: false,
    });
    const codigos = alertas.map((a) => a.codigo);
    expect(codigos).toContain('st_mudou');
    expect(codigos).toContain('ncm_mudou');
  });

  it('produto conhecido e sem mudança não gera alerta nenhum', async () => {
    const empresaId = await repo.criarEmpresa({
      cnpj: '11222333000181', razaoSocial: 'MERCADO PILOTO', uf: 'SC', perfil: 'revenda',
    });
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'jul.xml', conteudo: XML }]);

    const nota = parseNFe(XML);
    const h = (await repo.carregarHistoricoProdutos(empresaId, nota.emit.cnpj, null)).get('7891')!;
    const alertas = detectarAlertas(nota.itens[0]!, {
      historico: h, cfopEntrada: '1102', confianca: 'alta', regraSuspeita: false,
    });
    expect(alertas).toEqual([]);
  });
});

describe('exportação a partir do que está gravado', () => {
  it('gera o XML corrigido do banco e passa nas invariantes', async () => {
    const empresaId = await repo.criarEmpresa({
      cnpj: '11222333000181', razaoSocial: 'MERCADO PILOTO', uf: 'SC', perfil: 'revenda',
    });
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'n.xml', conteudo: XML }]);

    const notaId = db.consultar('SELECT id FROM notas')[0].id;
    const r = await repo.obterNotaComItens(notaId);
    const original = await (await r2.get(r!.nota.r2_original))!.text();

    const { xml, itensAlterados } = gerarXmlCorrigido(
      original,
      r!.itens.map((i: any) => ({ nItem: i.n_item, cfop: i.cfop_novo, xProd: i.x_prod_novo })),
    );

    expect(itensAlterados).toBe(3); // os três CFOP viraram 1102
    expect(verificarInvariantes(original, xml).filter((i) => !i.ok)).toEqual([]);
    expect(parseNFe(xml).chave).toBe(parseNFe(original).chave);
  });
});

describe('a trilha de auditoria encadeia de verdade', () => {
  it('a cadeia fecha depois de uma sessão de trabalho inteira', async () => {
    const empresaId = await repo.criarEmpresa({
      cnpj: '11222333000181', razaoSocial: 'MERCADO PILOTO', uf: 'SC', perfil: 'revenda',
    });
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'n.xml', conteudo: XML }]);
    await repo.atualizarEmpresa(empresaId, { perfil: 'uso_consumo' });

    const itemId = db.consultar('SELECT id FROM itens WHERE n_item = 1')[0].id;
    await repo.alterarItem(itemId, [
      { campo: 'cfop', valor: '1556', origem: 'manual' },
      { campo: 'cst_entrada', valor: '090', origem: 'manual' },
    ]);

    const aud = new Auditoria(db as any, SEED);
    const r = await aud.verificarCadeia('alfa');
    expect(r.ok).toBe(true);
    expect(r.conferidos).toBeGreaterThan(4);
  });

  it('adulterar um registro quebra a cadeia e o sistema aponta onde', async () => {
    const empresaId = await repo.criarEmpresa({
      cnpj: '11222333000181', razaoSocial: 'MERCADO PILOTO', uf: 'SC', perfil: 'revenda',
    });
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'n.xml', conteudo: XML }]);
    const itemId = db.consultar('SELECT id FROM itens WHERE n_item = 1')[0].id;
    await repo.alterarItem(itemId, [{ campo: 'cfop', valor: '1556', origem: 'manual' }]);

    // alguém edita o banco por fora para esconder uma alteração de CFOP
    await db.prepare("UPDATE auditoria SET valor_depois = '1102' WHERE campo = 'cfop'").bind().run();

    const r = await new Auditoria(db as any, SEED).verificarCadeia('alfa');
    expect(r.ok).toBe(false);
    expect(r.quebrouNoId).not.toBeNull();
  });

  it('a origem fica registrada — distingue quem digitou de quem só confirmou', async () => {
    const empresaId = await repo.criarEmpresa({
      cnpj: '11222333000181', razaoSocial: 'MERCADO PILOTO', uf: 'SC', perfil: 'revenda',
    });
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'n.xml', conteudo: XML }]);
    const itemId = db.consultar('SELECT id FROM itens WHERE n_item = 1')[0].id;

    await repo.alterarItem(itemId, [{ campo: 'cfop', valor: '1403', origem: 'manual' }]);
    await repo.alterarItem(itemId, [{ campo: 'cfop', valor: '1556', origem: 'regra:abc' }]);

    const trilha = db.consultar("SELECT * FROM auditoria WHERE campo='cfop' ORDER BY id");
    expect(trilha[0].origem).toBe('manual');
    expect(trilha[0].valor_depois).toBe('1403');
    expect(trilha[1].origem).toBe('regra:abc');
    expect(trilha[1].valor_antes).toBe('1403'); // o "de → para" fecha
  });
});

describe('configuração ausente não vira "erro interno"', () => {
  /* O .dev.vars está no .gitignore — corretamente, é onde moram os segredos. Só que
     isso significa que toda máquina que clona o repositório começa sem ele. Sem
     SESSION_SECRET o HMAC do cookie estoura lá no fundo e a tela de login mostra
     "erro interno", que não diz a ninguém o que fazer. Aconteceu de verdade, no
     primeiro login do Mateus na máquina dele. */

  const ambiente = (extra: Record<string, unknown> = {}) => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    AMBIENTE: 'teste', ...extra,
  }) as never;

  beforeEach(semear);

  it('sem SESSION_SECRET, a API diz o nome do que falta', async () => {
    const r = await app.fetch(
      new Request('http://x/api/eu'), ambiente({ AUDIT_SEED: SEED }),
    );
    expect(r.status).toBe(500);
    const corpo = await r.json() as { erro: string };
    expect(corpo.erro).toContain('SESSION_SECRET');
    expect(corpo.erro).not.toBe('erro interno');
  });

  it('sem AUDIT_SEED também', async () => {
    const r = await app.fetch(
      new Request('http://x/api/eu'), ambiente({ SESSION_SECRET: 's' }),
    );
    expect((await r.json() as { erro: string }).erro).toContain('AUDIT_SEED');
  });

  it('a mensagem diz o que fazer, não só o que falta', async () => {
    const r = await app.fetch(new Request('http://x/api/eu'), ambiente());
    const { erro } = await r.json() as { erro: string };
    expect(erro).toContain('subir.cmd');
    expect(erro).toContain('wrangler secret put');
  });

  it('com os dois presentes, a rota volta ao normal: 401 por falta de sessão', async () => {
    const r = await app.fetch(
      new Request('http://x/api/eu'), ambiente({ SESSION_SECRET: 's', AUDIT_SEED: SEED }),
    );
    expect(r.status).toBe(401);
  });
});

describe('a rota das credenciais de teste só existe no ambiente local', () => {
  /* A tela de login se preenche sozinha na máquina de quem está testando. Isso é
     conveniência de desenvolvimento e não pode, em hipótese alguma, virar um
     endpoint que serve senha numa instalação publicada.

     A trava NÃO é o AMBIENTE: `wrangler.jsonc` traz AMBIENTE="dev" e esse mesmo
     arquivo vai para produção — trava que depende de alguém lembrar de trocar uma
     string não é trava. A trava é a ausência de LOGIN_DEMO, que vive só no
     .dev.vars, e o wrangler lê .dev.vars apenas em `wrangler dev`. */

  const ambiente = (extra: Record<string, unknown> = {}) => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'dev', ...extra,
  }) as never;

  beforeEach(semear);

  it('sem LOGIN_DEMO a rota não existe — é o caso de qualquer deploy', async () => {
    const r = await app.fetch(new Request('http://x/api/local'), ambiente());
    expect(r.status).toBe(404);
  });

  it('nem mesmo com AMBIENTE=dev, que é o valor que vai para produção', async () => {
    const r = await app.fetch(new Request('http://x/api/local'), ambiente({ AMBIENTE: 'dev' }));
    expect(r.status).toBe(404);
  });

  it('com LOGIN_DEMO devolve o par para a tela preencher', async () => {
    const r = await app.fetch(
      new Request('http://x/api/local'),
      ambiente({ LOGIN_DEMO: 'contadora@alfacontabil.net|alfa-contabilidade-2026' }),
    );
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      email: 'contadora@alfacontabil.net', senha: 'alfa-contabilidade-2026',
    });
  });

  it('senha com "|" no meio não é cortada — só o primeiro separador conta', async () => {
    const r = await app.fetch(
      new Request('http://x/api/local'),
      ambiente({ LOGIN_DEMO: 'a@b.com|frase|com|barras' }),
    );
    expect((await r.json() as { senha: string }).senha).toBe('frase|com|barras');
  });

  it('valor malformado não vira credencial pela metade', async () => {
    for (const ruim of ['semseparador', '|so-a-senha']) {
      const r = await app.fetch(new Request('http://x/api/local'), ambiente({ LOGIN_DEMO: ruim }));
      expect(r.status).toBe(404);
    }
  });

  it('a rota é pública, mas continua sendo a única além de login e saúde', async () => {
    const r = await app.fetch(new Request('http://x/api/empresas'), ambiente());
    expect(r.status).toBe(401);
  });
});

describe('o 401 do login não é "sessão expirada"', () => {
  /* A tela intercepta todo 401 como sessão vencida e manda de volta ao login.
     Faz sentido para /api/notas — não faz para /api/login, onde 401 significa
     "e-mail ou senha inválidos". Na primeira tentativa de entrar em produção a
     tela mostrou "sessão expirada" para quem nunca tinha tido sessão nenhuma:
     a mensagem manda procurar o problema no lugar errado. */

  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;

  beforeEach(semear);

  const entrar = (senha: string) => app.fetch(new Request('http://x/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'contadora@alfacontabil.net', senha }),
  }), ambiente());

  it('senha errada devolve 401 dizendo que é a credencial', async () => {
    const r = await entrar('senha completamente errada');
    expect(r.status).toBe(401);
    expect((await r.json() as { erro: string }).erro).toContain('senha');
  });

  it('e-mail que não existe responde igualzinho — não entregamos a lista de usuários', async () => {
    const r = await app.fetch(new Request('http://x/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'ninguem@lugar.nenhum', senha: 'seja o que for' }),
    }), ambiente());
    expect(r.status).toBe(401);
    expect((await r.json() as { erro: string }).erro).toContain('senha');
  });

  it('a senha certa entra', async () => {
    const r = await entrar('uma frase de senha longa');
    expect(r.status).toBe(200);
  });

  it('a tela só trata 401 como sessão vencida fora das rotas de entrada', () => {
    // São duas agora: a senha e o código. Errar um dígito do código não pode
    // devolver o usuário à primeira tela dizendo "sessão expirada".
    const app_js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
    expect(app_js).toContain("ROTAS_DE_ENTRADA = ['/api/login', '/api/login/mfa']");
    expect(app_js).toContain('!ROTAS_DE_ENTRADA.includes(caminho)');
  });
});

describe('trocar a senha dentro do app', () => {
  /* Faltava, e a falta apareceu do pior jeito: a senha do primeiro admin em
     produção foi digitada às cegas, sem confirmação, e a única saída era um
     script na máquina de quem publicou. */

  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 'segredo-de-teste', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;

  const SENHA = 'uma frase de senha longa';
  let cookie = '';

  beforeEach(async () => {
    await semear();
    const r = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'contadora@alfacontabil.net', senha: SENHA }),
    }), ambiente());
    cookie = (r.headers.get('Set-Cookie') ?? '').split(';')[0]!;
  });

  const trocar = (senhaAtual: string, senhaNova: string, ck = cookie) =>
    app.fetch(new Request('http://x/api/trocar-senha', {
      method: 'POST',
      headers: { 'content-type': 'application/json', Cookie: ck },
      body: JSON.stringify({ senhaAtual, senhaNova }),
    }), ambiente());

  const entrar = (senha: string) => app.fetch(new Request('http://x/api/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'contadora@alfacontabil.net', senha }),
  }), ambiente());

  it('troca, e a senha nova passa a valer', async () => {
    expect((await trocar(SENHA, 'outra frase bem comprida 9')).status).toBe(200);
    expect((await entrar('outra frase bem comprida 9')).status).toBe(200);
  });

  it('a senha antiga para de valer na hora', async () => {
    await trocar(SENHA, 'outra frase bem comprida 9');
    expect((await entrar(SENHA)).status).toBe(401);
  });

  it('exige a senha atual — sessão roubada não vira conta roubada', async () => {
    const r = await trocar('chute errado', 'outra frase bem comprida 9');
    expect(r.status).toBe(400);
    expect((await r.json() as { erro: string }).erro).toContain('atual');
    expect((await entrar(SENHA)).status).toBe(200);   // nada mudou
  });

  it('sem sessão nenhuma, 401 — a rota é autenticada', async () => {
    expect((await trocar(SENHA, 'outra frase bem comprida 9', '')).status).toBe(401);
  });

  it('recusa senha fraca dizendo o que está faltando', async () => {
    const r = await trocar(SENHA, 'curta1');
    expect(r.status).toBe(400);
    expect((await r.json() as { erro: string }).erro).toContain('12 caracteres');
  });

  it('recusa repetir a senha atual', async () => {
    expect((await trocar(SENHA, SENHA)).status).toBe(400);
  });

  it('derruba as outras sessões — trocar senha é o que se faz quando se desconfia', async () => {
    const outra = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'contadora@alfacontabil.net', senha: SENHA }),
    }), ambiente());
    const cookieOutra = (outra.headers.get('Set-Cookie') ?? '').split(';')[0]!;

    await trocar(SENHA, 'outra frase bem comprida 9');

    const r = await app.fetch(new Request('http://x/api/eu', {
      headers: { Cookie: cookieOutra },
    }), ambiente());
    expect(r.status).toBe(401);
  });

  it('mas não expulsa quem trocou: a resposta traz uma sessão nova válida', async () => {
    const t = await trocar(SENHA, 'outra frase bem comprida 9');
    const novoCookie = (t.headers.get('Set-Cookie') ?? '').split(';')[0]!;
    expect(novoCookie).toContain('pf_sessao=');
    const eu = await app.fetch(new Request('http://x/api/eu', {
      headers: { Cookie: novoCookie },
    }), ambiente());
    expect(eu.status).toBe(200);
  });

  it('a troca fica na auditoria — sem o valor, só o fato', async () => {
    await trocar(SENHA, 'outra frase bem comprida 9');
    const { results } = await db
      .prepare("SELECT * FROM auditoria WHERE entidade = 'usuario' AND campo = 'senha'")
      .all<any>();
    expect(results.length).toBe(1);
    expect(results[0].valor_antes).toBeNull();
    expect(results[0].valor_depois).toBeNull();
    expect(results[0].acao).toBe('alterar');
  });
});

describe('segundo fator', () => {
  /* Entra agora, não "antes da fase 2". Autenticação é a parte do sistema que
     não se troca depois sem mexer em tudo — fluxo de login, sessão, telas e o
     modelo de usuário. */

  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 'segredo-de-teste', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;

  const SENHA = 'uma frase de senha longa';
  let cookie = '';

  const post = (caminho: string, corpo: unknown, ck = '') =>
    app.fetch(new Request(`http://x${caminho}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(ck ? { Cookie: ck } : {}) },
      body: JSON.stringify(corpo),
    }), ambiente());

  const entrar = (senha = SENHA) =>
    post('/api/login', { email: 'contadora@alfacontabil.net', senha });

  beforeEach(async () => {
    await semear();
    const r = await entrar();
    cookie = (r.headers.get('Set-Cookie') ?? '').split(';')[0]!;
  });

  /** Liga o MFA e devolve o segredo e os códigos de recuperação. */
  async function ligarMfa() {
    const ini = await post('/api/mfa/iniciar', {}, cookie);
    const { segredo } = await ini.json() as { segredo: string };
    const codigo = await gerarTotp(segredo);
    const conf = await post('/api/mfa/confirmar', { codigo }, cookie);
    const { codigosRecuperacao } = await conf.json() as { codigosRecuperacao: string[] };
    return { segredo, codigosRecuperacao };
  }

  it('sem MFA, a senha certa já abre a sessão', async () => {
    const r = await entrar();
    expect(r.status).toBe(200);
    expect(r.headers.get('Set-Cookie')).toContain('pf_sessao=');
  });

  it('com MFA ligado, a senha sozinha NÃO abre sessão nenhuma', async () => {
    await ligarMfa();
    const r = await entrar();
    const corpo = await r.json() as { mfaRequerido: boolean; desafio: string };
    expect(corpo.mfaRequerido).toBe(true);
    expect(corpo.desafio).toBeTruthy();
    // O ponto inteiro: nenhum cookie de sessão nesta resposta.
    expect(r.headers.get('Set-Cookie')).toBeNull();
  });

  it('o código do aplicativo completa a entrada', async () => {
    const { segredo } = await ligarMfa();
    const { desafio } = await (await entrar()).json() as { desafio: string };
    // O código usado para confirmar já foi gasto — e isso é proposital. Aqui
    // usamos o do passo seguinte, que é o que a pessoa faz na vida real.
    const r = await post('/api/login/mfa', {
      desafio, codigo: await gerarTotp(segredo, Date.now() + 30_000),
    });
    expect(r.status).toBe(200);
    expect(r.headers.get('Set-Cookie')).toContain('pf_sessao=');
  });

  it('código errado não entra', async () => {
    await ligarMfa();
    const { desafio } = await (await entrar()).json() as { desafio: string };
    expect((await post('/api/login/mfa', { desafio, codigo: '000000' })).status).toBe(401);
  });

  it('o MESMO código não serve duas vezes — ombro alheio tem 30 segundos', async () => {
    const { segredo } = await ligarMfa();
    const codigo = await gerarTotp(segredo, Date.now() + 30_000);

    const d1 = await (await entrar()).json() as { desafio: string };
    expect((await post('/api/login/mfa', { desafio: d1.desafio, codigo })).status).toBe(200);

    const d2 = await (await entrar()).json() as { desafio: string };
    const r = await post('/api/login/mfa', { desafio: d2.desafio, codigo });
    expect(r.status).toBe(401);
    expect((await r.json() as { erro: string }).erro).toContain('já foi usado');
  });

  it('desafio não pode ser reusado', async () => {
    const { segredo } = await ligarMfa();
    const { desafio } = await (await entrar()).json() as { desafio: string };
    await post('/api/login/mfa', { desafio, codigo: await gerarTotp(segredo) });
    const r = await post('/api/login/mfa', { desafio, codigo: await gerarTotp(segredo) });
    expect(r.status).toBe(401);
  });

  it('desafio inventado não vale — só quem passou pela senha chega aqui', async () => {
    await ligarMfa();
    const r = await post('/api/login/mfa', {
      desafio: '00000000-0000-4000-8000-000000000000', codigo: '123456',
    });
    expect(r.status).toBe(401);
  });

  it('código de recuperação entra, e só uma vez — celular perdido não é conta perdida', async () => {
    const { codigosRecuperacao } = await ligarMfa();
    expect(codigosRecuperacao).toHaveLength(8);

    const d1 = await (await entrar()).json() as { desafio: string };
    expect((await post('/api/login/mfa', { desafio: d1.desafio, codigo: codigosRecuperacao[0]! })).status).toBe(200);

    const d2 = await (await entrar()).json() as { desafio: string };
    expect((await post('/api/login/mfa', { desafio: d2.desafio, codigo: codigosRecuperacao[0]! })).status).toBe(401);
  });

  it('os códigos de recuperação não ficam legíveis no banco', async () => {
    const { codigosRecuperacao } = await ligarMfa();
    const { results } = await db.prepare('SELECT codigo_hash FROM mfa_recuperacao').all<any>();
    for (const linha of results) {
      expect(linha.codigo_hash).toContain('pbkdf2$');
      for (const c of codigosRecuperacao) expect(linha.codigo_hash).not.toContain(c);
    }
  });

  it('confirmar com código errado não liga o MFA — erro de leitura do QR aparece agora', async () => {
    await post('/api/mfa/iniciar', {}, cookie);
    expect((await post('/api/mfa/confirmar', { codigo: '000000' }, cookie)).status).toBe(400);
    const r = await entrar();
    expect(r.headers.get('Set-Cookie')).toContain('pf_sessao=');   // segue sem MFA
  });

  it('desligar exige senha E código — sessão aberta esquecida não basta', async () => {
    const { segredo } = await ligarMfa();
    const proximo = () => gerarTotp(segredo, Date.now() + 30_000);
    expect((await post('/api/mfa/desativar', { senha: 'errada', codigo: await proximo() }, cookie)).status).toBe(400);
    expect((await post('/api/mfa/desativar', { senha: SENHA, codigo: '000000' }, cookie)).status).toBe(400);
    expect((await post('/api/mfa/desativar', { senha: SENHA, codigo: await proximo() }, cookie)).status).toBe(200);
  });

  it('código já gasto não desliga o segundo fator', async () => {
    // Sem esta trava, o mesmo código servia para ENTRAR e, em seguida, para
    // desativar a proteção — o que anula o segundo fator para quem espiou a tela.
    const { segredo } = await ligarMfa();
    const usadoNaConfirmacao = await gerarTotp(segredo);
    const r = await post('/api/mfa/desativar', { senha: SENHA, codigo: usadoNaConfirmacao }, cookie);
    expect(r.status).toBe(400);
    expect((await r.json() as { erro: string }).erro).toContain('já foi usado');
  });

  it('confirmar não vale com o MFA já ligado — era o caminho para gerar códigos novos', async () => {
    /* Era a falha mais grave da revisão: com o segundo fator JÁ ligado, quem
       tivesse a sessão e um único código de seis dígitos chamava /api/mfa/confirmar
       direto e recebia oito códigos de recuperação novos — bypass permanente —
       além de apagar os que a pessoa tinha guardado. */
    const { segredo, codigosRecuperacao } = await ligarMfa();
    const r = await post('/api/mfa/confirmar', {
      codigo: await gerarTotp(segredo, Date.now() + 30_000),
    }, cookie);
    expect(r.status).toBe(400);

    // E os códigos originais continuam valendo: nada foi apagado.
    const { desafio } = await (await entrar()).json() as { desafio: string };
    expect((await post('/api/login/mfa', { desafio, codigo: codigosRecuperacao[0]! })).status).toBe(200);
  });

  it('o desafio aceita no máximo 5 tentativas', async () => {
    // Seis dígitos são um milhão de combinações; cinco minutos de tentativas
    // livres mordem um pedaço perigoso disso.
    await ligarMfa();
    const { desafio } = await (await entrar()).json() as { desafio: string };
    for (let i = 0; i < 5; i++) {
      expect((await post('/api/login/mfa', { desafio, codigo: '000000' })).status).toBe(401);
    }
    const r = await post('/api/login/mfa', { desafio, codigo: '000000' });
    expect((await r.json() as { erro: string }).erro).toContain('Comece de novo');
  });

  it('a troca do estado do MFA fica na auditoria', async () => {
    await ligarMfa();
    const { results } = await db
      .prepare("SELECT * FROM auditoria WHERE campo = 'mfa'").all<any>();
    expect(results.length).toBe(1);
    expect(results[0].valor_depois).toBe('ligado');
  });
});

describe('limite de tentativas por origem', () => {
  /* O bloqueio de 5 tentativas é por CONTA: trava quem insiste numa conta e não
     faz nada contra quem tenta uma senha em cem contas. */

  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;

  const tentar = (email: string, ip = '203.0.113.7') =>
    app.fetch(new Request('http://x/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'CF-Connecting-IP': ip },
      body: JSON.stringify({ email, senha: 'chute errado aqui' }),
    }), ambiente());

  beforeEach(semear);

  it('20 falhas da mesma origem, mesmo em contas diferentes, travam a origem', async () => {
    for (let i = 0; i < 20; i++) await tentar(`pessoa${i}@alfacontabil.net`);
    const r = await tentar('contadora@alfacontabil.net');
    expect(r.status).toBe(429);
    expect((await r.json() as { erro: string }).erro).toContain('deste computador');
  });

  it('outra origem não é afetada — não derrubamos o escritório inteiro', async () => {
    for (let i = 0; i < 20; i++) await tentar(`pessoa${i}@alfacontabil.net`);
    expect((await tentar('contadora@alfacontabil.net', '198.51.100.9')).status).toBe(401);
  });

  it('abaixo do teto continua respondendo normalmente', async () => {
    for (let i = 0; i < 5; i++) await tentar(`pessoa${i}@alfacontabil.net`);
    expect((await tentar('x@alfacontabil.net')).status).toBe(401);
  });
});

describe('quais rotas dispensam sessão', () => {
  /* A segunda etapa do login é a mais fácil de esquecer nessa lista: ela vem
     depois da senha e antes da sessão. Exigir sessão nela torna o segundo fator
     impossível de completar — e o erro aparece como "não autenticado", que
     manda procurar o problema no lugar errado. Aconteceu. */

  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;

  beforeEach(semear);

  it('sem cookie, as rotas de entrada NÃO respondem "não autenticado"', async () => {
    for (const caminho of ['/api/login', '/api/login/mfa']) {
      const r = await app.fetch(new Request(`http://x${caminho}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }), ambiente());
      const corpo = await r.text();
      expect(corpo).not.toContain('não autenticado');
    }
  });

  it('e todo o resto continua exigindo sessão', async () => {
    for (const caminho of ['/api/eu', '/api/empresas', '/api/mfa', '/api/trocar-senha']) {
      const r = await app.fetch(new Request(`http://x${caminho}`), ambiente());
      expect(r.status).toBe(401);
    }
  });
});

describe('o que a revisão adversarial encontrou', () => {
  /* Cada caso aqui corresponde a um achado com cenário de exploração descrito.
     Ficam juntos de propósito: se algum voltar, o teste diz qual e por quê. */

  const ambiente = (extra: Record<string, unknown> = {}) => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao', ...extra,
  }) as never;

  const post = (caminho: string, corpo: unknown, ip = '203.0.113.10') =>
    app.fetch(new Request(`http://x${caminho}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'CF-Connecting-IP': ip },
      body: JSON.stringify(corpo),
    }), ambiente());

  beforeEach(semear);

  it('conta bloqueada responde igual a e-mail inexistente', async () => {
    // A mensagem "conta temporariamente bloqueada" dizia a quem sondasse que
    // aquele e-mail EXISTE. Cinco tentativas por endereço reconstruíam a lista
    // de usuários do escritório.
    for (let i = 0; i < 6; i++) {
      await post('/api/login', { email: 'contadora@alfacontabil.net', senha: 'errada demais' });
    }
    const bloqueada = await post('/api/login', { email: 'contadora@alfacontabil.net', senha: 'x errada' });
    const inexistente = await post('/api/login', { email: 'ninguem@lugar.nenhum', senha: 'x errada' });

    expect(bloqueada.status).toBe(inexistente.status);
    expect(await bloqueada.json()).toEqual(await inexistente.json());
  });

  it('sondar conta bloqueada também conta para o limite por origem', async () => {
    // O retorno antecipado pulava o registro: sondar saía de graça.
    for (let i = 0; i < 6; i++) {
      await post('/api/login', { email: 'contadora@alfacontabil.net', senha: 'errada demais' }, '198.51.100.1');
    }
    const antes = await db
      .prepare("SELECT COUNT(*) AS n FROM tentativas_login WHERE ip = '198.51.100.1'")
      .first<{ n: number }>();
    await post('/api/login', { email: 'contadora@alfacontabil.net', senha: 'de novo' }, '198.51.100.1');
    const depois = await db
      .prepare("SELECT COUNT(*) AS n FROM tentativas_login WHERE ip = '198.51.100.1'")
      .first<{ n: number }>();
    expect(depois!.n).toBeGreaterThan(antes!.n);
  });

  it('sem cabeçalho de IP o limite continua existindo — não falha aberto', async () => {
    const semIp = () => app.fetch(new Request('http://x/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'x@alfacontabil.net', senha: 'chute errado' }),
    }), ambiente());
    for (let i = 0; i < 20; i++) await semIp();
    expect((await semIp()).status).toBe(429);
  });

  it('/api/local não existe em produção, mesmo com LOGIN_DEMO definido', async () => {
    // Duas travas: um `wrangler secret put` por engano não basta para vazar.
    const r = await app.fetch(new Request('http://x/api/local'),
      ambiente({ LOGIN_DEMO: 'admin@x.com|senha secreta' }));
    expect(r.status).toBe(404);
  });

  it('senha redefinida pelo admin: a sessão só serve para trocar a senha', async () => {
    await db.prepare('UPDATE usuarios SET deve_trocar_senha = 1 WHERE id = ?').bind('u1').run();
    const r = await post('/api/login', {
      email: 'contadora@alfacontabil.net', senha: 'uma frase de senha longa',
    });
    const cookie = (r.headers.get('Set-Cookie') ?? '').split(';')[0]!;

    const bloqueada = await app.fetch(new Request('http://x/api/empresas', {
      headers: { Cookie: cookie },
    }), ambiente());
    expect(bloqueada.status).toBe(403);

    // Mas o caminho para sair dessa situação continua aberto.
    const eu = await app.fetch(new Request('http://x/api/eu', { headers: { Cookie: cookie } }), ambiente());
    expect(eu.status).toBe(200);
  });

  it('ler nota exige permissão, não só estar logado', async () => {
    // O recorte por empresa não substitui a permissão: sem ela, um papel
    // montado às pressas lê CNPJ, valor e item de cliente de terceiro.
    await db.prepare("DELETE FROM papel_permissoes WHERE permissao = 'notas.visualizar'").run();
    const r = await post('/api/login', {
      email: 'contadora@alfacontabil.net', senha: 'uma frase de senha longa',
    });
    const cookie = (r.headers.get('Set-Cookie') ?? '').split(';')[0]!;
    const notas = await app.fetch(new Request('http://x/api/notas/qualquer', {
      headers: { Cookie: cookie },
    }), ambiente());
    expect(notas.status).toBe(403);
  });

  it('hash com base64 corrompido é "não confere", não exceção', async () => {
    // Entrada suja continua devolvendo false; o que não pode é o catch genérico
    // engolir falha de ambiente, como aconteceu com o teto de iterações.
    const { conferirSenha } = await import('../src/auth/senha');
    await expect(conferirSenha('x', 'pbkdf2$100000$!!!$???')).resolves.toBe(false);
  });
});

describe('permissões por verbo e administração', () => {
  /* Pedido do cliente, com o exemplo dele: "não pode modificar empresas, não
     pode criar empresas, pode X ação". Antes `empresas.gerenciar` respondia por
     ver, criar e editar de uma vez — uma permissão não consegue dizer isso. */

  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;

  const SENHA = 'uma frase de senha longa';
  let cookieAdmin = '';

  const req = (caminho: string, opts: RequestInit = {}, ck = cookieAdmin) =>
    app.fetch(new Request(`http://x${caminho}`, {
      ...opts,
      headers: { 'content-type': 'application/json', Cookie: ck, ...(opts.headers ?? {}) },
    }), ambiente());

  const entrar = (email: string, senha: string) =>
    app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, senha }),
    }), ambiente());

  beforeEach(async () => {
    await semear();
    const r = await entrar('contadora@alfacontabil.net', SENHA);
    cookieAdmin = (r.headers.get('Set-Cookie') ?? '').split(';')[0]!;
  });

  /* Apagar nota e apagar empresa nasceram de um aperto real: os dados do
     primeiro teste com nota de verdade ficaram presos em produção, sem tela
     nenhuma para tirá-los. Quem deixa importar precisa deixar desfazer. */

  // Sem o helper `req`: FormData precisa definir o proprio content-type com o
  // boundary, e o helper forca application/json.
  const subirNota = async (empresaId: string, xml = XML, ck = cookieAdmin) => {
    const fd = new FormData();
    fd.append('arquivos', new File([xml], 'n.xml', { type: 'text/xml' }));
    return app.fetch(
      new Request(`http://x/api/empresas/${empresaId}/importar`, {
        method: 'POST', body: fd, headers: { Cookie: ck },
      }),
      ambiente(),
    );
  };

  const criarEmpresa = async () => {
    const r = await req('/api/empresas', {
      method: 'POST',
      body: JSON.stringify({
        cnpj: '11222333000181', razaoSocial: 'CLIENTE TESTE', uf: 'SC', perfil: 'revenda',
      }),
    });
    return (await r.json() as { id: string }).id;
  };

  it('apagar nota leva itens e XML junto, mas preserva as regras aprendidas', async () => {
    const empresaId = await criarEmpresa();
    await subirNota(empresaId);
    const notaId = db.consultar('SELECT id FROM notas')[0].id;

    // Aprende alguma coisa antes, para provar que a regra sobrevive.
    const itemId = db.consultar('SELECT id FROM itens LIMIT 1')[0].id;
    await req(`/api/itens/${itemId}`, {
      method: 'PATCH',
      body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor: '1556' }], fixar: true }),
    });
    const regrasAntes = db.consultar('SELECT * FROM regras').length;
    expect(regrasAntes).toBeGreaterThan(0);

    const r = await req(`/api/notas/${notaId}`, { method: 'DELETE' });
    expect(r.status).toBe(200);

    expect(db.consultar('SELECT * FROM notas')).toHaveLength(0);
    expect(db.consultar('SELECT * FROM itens')).toHaveLength(0);
    // A regra é conhecimento do escritório sobre o fornecedor, não da nota.
    expect(db.consultar('SELECT * FROM regras')).toHaveLength(regrasAntes);
    expect(
      db.consultar("SELECT * FROM auditoria WHERE acao = 'excluir' AND entidade = 'nota'"),
    ).toHaveLength(1);
  });

  it('quem não tem notas.apagar não apaga nota', async () => {
    const empresaId = await criarEmpresa();
    await subirNota(empresaId);
    const notaId = db.consultar('SELECT id FROM notas')[0].id;

    const papel = await req('/api/papeis', {
      method: 'POST',
      body: JSON.stringify({
        nome: 'Só trata',
        permissoes: ['notas.visualizar', 'notas.importar', 'empresas.visualizar'],
      }),
    });
    const { id: papelId } = await papel.json() as { id: string };
    const novo = await req('/api/usuarios', {
      method: 'POST',
      body: JSON.stringify({ email: 'op@alfacontabil.net', nome: 'Op', papelId }),
    });
    const senhaProvisoria = await senhaPeloLink(ambiente, await novo.json());
    const login = await entrar('op@alfacontabil.net', senhaProvisoria);
    const ck = (login.headers.get('Set-Cookie') ?? '').split(';')[0]!;

    const r = await req(`/api/notas/${notaId}`, { method: 'DELETE' }, ck);
    expect(r.status).toBe(403);
    expect(db.consultar('SELECT * FROM notas')).toHaveLength(1);
  });

  it('apagar empresa exige o CNPJ digitado — e então leva tudo dela', async () => {
    const empresaId = await criarEmpresa();
    await subirNota(empresaId);

    const semConfirmar = await req(`/api/empresas/${empresaId}`, { method: 'DELETE' });
    expect(semConfirmar.status).toBe(400);
    expect(await semConfirmar.json()).toMatchObject({ cnpjEsperado: '11222333000181' });
    expect(db.consultar('SELECT * FROM empresas')).toHaveLength(1);

    const errado = await req(`/api/empresas/${empresaId}?confirmar=99999999999999`, { method: 'DELETE' });
    expect(errado.status).toBe(400);

    const certo = await req(`/api/empresas/${empresaId}?confirmar=11.222.333/0001-81`, { method: 'DELETE' });
    expect(certo.status).toBe(200);

    expect(db.consultar('SELECT * FROM empresas')).toHaveLength(0);
    expect(db.consultar('SELECT * FROM notas')).toHaveLength(0);
    expect(db.consultar('SELECT * FROM itens')).toHaveLength(0);
    expect(db.consultar('SELECT * FROM regras')).toHaveLength(0);
    expect(db.consultar('SELECT * FROM fornecedores')).toHaveLength(0);
    expect(
      db.consultar("SELECT * FROM auditoria WHERE acao = 'excluir' AND entidade = 'empresa'"),
    ).toHaveLength(1);
  });

  it('o papel Admin tem TODAS as permissões do catálogo — sem buraco', async () => {
    const { results } = await db
      .prepare(
        `SELECT pp.permissao FROM papel_permissoes pp
           JOIN papeis p ON p.id = pp.papel_id WHERE p.sistema = 1`,
      ).all<{ permissao: string }>();
    const noBanco = new Set(results.map((r) => r.permissao));
    for (const p of TODAS_PERMISSOES) expect(noBanco.has(p)).toBe(true);
  });

  it('criar e editar empresa são poderes separados', async () => {
    // O caso exato que o cliente descreveu.
    const papel = await req('/api/papeis', {
      method: 'POST',
      body: JSON.stringify({
        nome: 'Fiscal Jr',
        permissoes: ['notas.visualizar', 'empresas.visualizar', 'empresas.editar'],
      }),
    });
    expect(papel.status).toBe(200);
    const { id: papelId } = await papel.json() as { id: string };

    const novo = await req('/api/usuarios', {
      method: 'POST',
      body: JSON.stringify({ email: 'jr@alfacontabil.net', nome: 'Fiscal Jr', papelId }),
    });
    expect(novo.status).toBe(201);
    const senhaProvisoria = await senhaPeloLink(ambiente, await novo.json());

    const login = await entrar('jr@alfacontabil.net', senhaProvisoria);
    const ck = (login.headers.get('Set-Cookie') ?? '').split(';')[0]!;

    // Senha provisória: só a troca funciona. Trocamos e seguimos.
    await app.fetch(new Request('http://x/api/trocar-senha', {
      method: 'POST', headers: { 'content-type': 'application/json', Cookie: ck },
      body: JSON.stringify({ senhaAtual: senhaProvisoria, senhaNova: 'outra frase longa 12' }),
    }), ambiente());
    const login2 = await entrar('jr@alfacontabil.net', 'outra frase longa 12');
    const ck2 = (login2.headers.get('Set-Cookie') ?? '').split(';')[0]!;

    // CRIAR: não pode.
    const criar = await req('/api/empresas', {
      method: 'POST',
      body: JSON.stringify({ cnpj: '11222333000181', razaoSocial: 'Teste LTDA', perfil: 'revenda' }),
    }, ck2);
    expect(criar.status).toBe(403);

    // EDITAR: pode (a empresa não existe, então 404 — mas passou da permissão).
    const editar = await req('/api/empresas/inexistente', {
      method: 'PATCH', body: JSON.stringify({ observacoes: 'x' }),
    }, ck2);
    expect(editar.status).not.toBe(403);
  });

  it('ninguém concede permissão que não tem', async () => {
    // Sem isto, quem edita papéis marca tudo no próprio papel e vira
    // administrador — o que faria de `papeis.gerenciar` a única que importa.
    const papel = await req('/api/papeis', {
      method: 'POST',
      body: JSON.stringify({ nome: 'Limitado', permissoes: ['papeis.gerenciar', 'notas.visualizar'] }),
    });
    const { id: papelId } = await papel.json() as { id: string };
    const novo = await req('/api/usuarios', {
      method: 'POST',
      body: JSON.stringify({ email: 'lim@alfacontabil.net', nome: 'Limitado', papelId }),
    });
    const senhaProvisoria = await senhaPeloLink(ambiente, await novo.json());
    const l = await entrar('lim@alfacontabil.net', senhaProvisoria);
    const ck = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;
    await app.fetch(new Request('http://x/api/trocar-senha', {
      method: 'POST', headers: { 'content-type': 'application/json', Cookie: ck },
      body: JSON.stringify({ senhaAtual: senhaProvisoria, senhaNova: 'mais uma frase 123' }),
    }), ambiente());
    const l2 = await entrar('lim@alfacontabil.net', 'mais uma frase 123');
    const ck2 = (l2.headers.get('Set-Cookie') ?? '').split(';')[0]!;

    const tentativa = await req('/api/papeis', {
      method: 'POST',
      body: JSON.stringify({ nome: 'Tudo', permissoes: ['usuarios.criar', 'empresas.criar'] }),
    }, ck2);
    expect(tentativa.status).toBe(403);
    expect((await tentativa.json() as { erro: string }).erro).toContain('não pode conceder');
  });

  it('exceção por pessoa: tira do papel e acrescenta ao papel', async () => {
    const papeis = await (await req('/api/papeis')).json() as any[];
    const operador = papeis.find((p) => p.nome === 'Operador')!;
    const novo = await req('/api/usuarios', {
      method: 'POST',
      body: JSON.stringify({
        email: 'exc@alfacontabil.net', nome: 'Com Exceção', papelId: operador.id,
        excecoes: [
          { permissao: 'notas.importar', concedida: false },   // tira
          { permissao: 'notas.exportar', concedida: true },    // acrescenta
        ],
      }),
    });
    expect(novo.status).toBe(201);
    const senhaProvisoria = await senhaPeloLink(ambiente, await novo.json());
    const l = await entrar('exc@alfacontabil.net', senhaProvisoria);
    const ck = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;
    await app.fetch(new Request('http://x/api/trocar-senha', {
      method: 'POST', headers: { 'content-type': 'application/json', Cookie: ck },
      body: JSON.stringify({ senhaAtual: senhaProvisoria, senhaNova: 'terceira frase 45' }),
    }), ambiente());
    const l2 = await entrar('exc@alfacontabil.net', 'terceira frase 45');
    const ck2 = (l2.headers.get('Set-Cookie') ?? '').split(';')[0]!;

    const eu = await (await req('/api/eu', {}, ck2)).json() as { permissoes: string[] };
    expect(eu.permissoes).not.toContain('notas.importar');   // o papel dava
    expect(eu.permissoes).toContain('notas.exportar');       // o papel não dava
    expect(eu.permissoes).toContain('notas.editar_cfop');    // o resto do papel continua
  });

  it('usuário novo nasce com link de acesso: cria a senha pelo link e entra direto (23/10)', async () => {
    const papeis = await (await req('/api/papeis')).json() as any[];
    const novo = await req('/api/usuarios', {
      method: 'POST',
      body: JSON.stringify({ email: 'prov@alfacontabil.net', nome: 'Provisória', papelId: papeis[0].id }),
    });
    expect(novo.status).toBe(201);
    const criado = await novo.json() as any;
    expect(criado.senhaProvisoria).toBeUndefined();
    expect(criado.link.motivo).toBe('primeiro');
    expect(criado.link.codigo.length).toBeGreaterThanOrEqual(20);

    const publico = (caminho: string, corpo: unknown) => app.fetch(new Request(`http://x${caminho}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(corpo),
    }), ambiente());

    // Na lista: esperando a pessoa criar a senha, com o link valendo.
    let u = ((await (await req('/api/usuarios')).json()) as any[]).find((x) => x.email === 'prov@alfacontabil.net');
    expect(u.aguardandoSenha).toBe(true);
    expect(u.linkExpira).toBeTruthy();

    // A tela do link diz de quem é.
    const ver = await publico('/api/acesso/ver', { codigo: criado.link.codigo });
    expect(ver.status).toBe(200);
    expect(await ver.json()).toMatchObject({ nome: 'Provisória', email: 'prov@alfacontabil.net', motivo: 'primeiro' });

    // Senha fraca não passa — e não gasta o link.
    expect((await publico('/api/acesso/usar', { codigo: criado.link.codigo, senha: 'curta' })).status).toBe(400);

    const senha = await senhaPeloLink(ambiente, criado);
    const l = await entrar('prov@alfacontabil.net', senha);
    expect(l.status).toBe(200);
    // Entra direto: a senha é dela, não há troca obrigatória.
    expect((await l.json() as any).deveTrocarSenha).toBe(false);

    // Uso único.
    expect((await publico('/api/acesso/usar', { codigo: criado.link.codigo, senha: 'outra frase comprida 9' })).status).toBe(404);
    u = ((await (await req('/api/usuarios')).json()) as any[]).find((x) => x.email === 'prov@alfacontabil.net');
    expect(u.aguardandoSenha).toBe(false);
    expect(u.linkExpira).toBeNull();
  });

  it('mudar permissão vale na hora, sem derrubar a sessão da pessoa (09/11)', async () => {
    // "Tirei o acesso dele" não pode ser mentira nem por um minuto: a permissão é relida a
    // cada requisição. Mas a pessoa não é mais deslogada por isso.
    const novo = await req('/api/usuarios', {
      method: 'POST',
      body: JSON.stringify({ email: 'ses@alfacontabil.net', nome: 'Sessão', papelId: 'papel-operador' }),
    });
    const criado = await novo.json() as any;
    const id = criado.id as string;
    const senhaProvisoria = await senhaPeloLink(ambiente, criado);
    const l = await entrar('ses@alfacontabil.net', senhaProvisoria);
    const ck = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;
    const perms = async () => ((await (await req('/api/eu', {}, ck)).json()) as any).permissoes as string[];
    expect(await perms()).not.toContain('usuarios.visualizar');
    expect((await req('/api/usuarios', {}, ck)).status).toBe(403);

    await req(`/api/usuarios/${id}`, { method: 'PUT', body: JSON.stringify({ nome: 'Sessão', papelId: 'papel-admin' }) });
    expect(await perms()).toContain('usuarios.visualizar');
    expect((await req('/api/usuarios', {}, ck)).status).toBe(200);

    await req(`/api/usuarios/${id}`, { method: 'PUT', body: JSON.stringify({ nome: 'Sessão', papelId: 'papel-operador' }) });
    expect((await req('/api/usuarios', {}, ck)).status).toBe(403);
    expect((await req('/api/eu', {}, ck)).status).toBe(200);
  });

  it('Sair encerra só a sessão daquele navegador; as outras continuam (09/11)', async () => {
    const novo = await req('/api/usuarios', {
      method: 'POST',
      body: JSON.stringify({ email: 'dois@alfacontabil.net', nome: 'Dois PCs', papelId: 'papel-operador' }),
    });
    const criado = await novo.json() as any;
    const senha = await senhaPeloLink(ambiente, criado);
    const ckA = ((await entrar('dois@alfacontabil.net', senha)).headers.get('Set-Cookie') ?? '').split(';')[0]!;
    const ckB = ((await entrar('dois@alfacontabil.net', senha)).headers.get('Set-Cookie') ?? '').split(';')[0]!;
    expect((await req('/api/logout', { method: 'POST' }, ckA)).status).toBe(200);
    expect((await req('/api/eu', {}, ckA)).status).toBe(401);
    expect((await req('/api/eu', {}, ckB)).status).toBe(200);
  });

  it('o papel Admin não pode ser alterado nem apagado', async () => {
    const papeis = await (await req('/api/papeis')).json() as any[];
    const admin = papeis.find((p) => p.sistema)!;
    expect((await req(`/api/papeis/${admin.id}`, {
      method: 'PUT', body: JSON.stringify({ nome: 'Admin', permissoes: [] }),
    })).status).toBe(400);
    expect((await req(`/api/papeis/${admin.id}`, { method: 'DELETE' })).status).toBe(400);
  });

  it('papel em uso não pode ser apagado', async () => {
    const papeis = await (await req('/api/papeis')).json() as any[];
    const operador = papeis.find((p) => p.nome === 'Operador')!;
    await req('/api/usuarios', {
      method: 'POST',
      body: JSON.stringify({ email: 'uso@alfacontabil.net', nome: 'Em Uso', papelId: operador.id }),
    });
    const r = await req(`/api/papeis/${operador.id}`, { method: 'DELETE' });
    expect(r.status).toBe(400);
    expect((await r.json() as { erro: string }).erro).toContain('em uso');
  });

  it('ninguém desativa a si mesmo', async () => {
    const eu = await (await req('/api/eu')).json() as any;
    const us = await (await req('/api/usuarios')).json() as any[];
    const meu = us.find((u) => u.email === eu.email)!;
    const r = await req(`/api/usuarios/${meu.id}/ativo`, {
      method: 'POST', body: JSON.stringify({ ativo: false }),
    });
    expect(r.status).toBe(400);
  });

  it('desativar derruba a sessão e impede entrar de novo', async () => {
    const papeis = await (await req('/api/papeis')).json() as any[];
    const novo = await req('/api/usuarios', {
      method: 'POST',
      body: JSON.stringify({ email: 'des@alfacontabil.net', nome: 'Desativado', papelId: papeis[0].id }),
    });
    const criado = await novo.json() as any;
    const id = criado.id as string;
    const senhaProvisoria = await senhaPeloLink(ambiente, criado);
    const l = await entrar('des@alfacontabil.net', senhaProvisoria);
    const ck = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;

    await req(`/api/usuarios/${id}/ativo`, { method: 'POST', body: JSON.stringify({ ativo: false }) });
    expect((await req('/api/eu', {}, ck)).status).toBe(401);
    expect((await entrar('des@alfacontabil.net', senhaProvisoria)).status).toBe(401);
  });

  it('e-mail repetido é recusado', async () => {
    const papeis = await (await req('/api/papeis')).json() as any[];
    const corpo = JSON.stringify({
      email: 'CONTADORA@alfacontabil.net', nome: 'Duplicada', papelId: papeis[0].id,
    });
    const r = await req('/api/usuarios', { method: 'POST', body: corpo });
    expect(r.status).toBe(400);
  });

  it('quem não administra não vê nem a lista de usuários', async () => {
    const papeis = await (await req('/api/papeis')).json() as any[];
    const operador = papeis.find((p) => p.nome === 'Operador')!;
    const novo = await req('/api/usuarios', {
      method: 'POST',
      body: JSON.stringify({ email: 'op@alfacontabil.net', nome: 'Operador', papelId: operador.id }),
    });
    const senhaProvisoria = await senhaPeloLink(ambiente, await novo.json());
    const l = await entrar('op@alfacontabil.net', senhaProvisoria);
    const ck = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;
    await app.fetch(new Request('http://x/api/trocar-senha', {
      method: 'POST', headers: { 'content-type': 'application/json', Cookie: ck },
      body: JSON.stringify({ senhaAtual: senhaProvisoria, senhaNova: 'quarta frase aqui 9' }),
    }), ambiente());
    const l2 = await entrar('op@alfacontabil.net', 'quarta frase aqui 9');
    const ck2 = (l2.headers.get('Set-Cookie') ?? '').split(';')[0]!;
    expect((await req('/api/usuarios', {}, ck2)).status).toBe(403);
    expect((await req('/api/permissoes', {}, ck2)).status).toBe(403);
  });

  /* A contadora, depois do primeiro uso real: "se tivesse um jeito de ele ir
     aparecendo de outra cor o que eu já fiz". O que ela quis dizer é isto —
     a nota seguinte tem que mostrar o que veio DELA, separado do que o sistema
     chutou. Sem este teste, "aprendido" e "chute do perfil" continuam saindo do
     endpoint com a mesma cara, e nenhum teste de função isolada pega, porque o
     que erra é a composição: a origem mora no item, a ficha da regra mora em
     outra tabela, e a decisão de estilo mora num terceiro arquivo. */
  it('na segunda nota, a tela sabe o que veio da contadora e o que é chute do perfil', async () => {
    const empresaId = await criarEmpresa();
    await subirNota(empresaId);

    // Ela corrige o item 1 e ensina o sistema.
    const primeira = db.consultar('SELECT id FROM notas ORDER BY criado_em')[0].id;
    const itens1 = await (await req(`/api/notas/${primeira}`)).json() as any;
    const item1 = itens1.itens[0];

    // Ensina os DOIS campos que decidem a confiança do item. Ensinar só o CFOP
    // deixa a linha amarela para sempre, porque a confiança exige CFOP e
    // descrição — coisa que só aparece rodando o caminho inteiro.
    const ENSINADOS = [
      { campo: 'cfop', valor: '1403' },
      { campo: 'descricao', valor: 'CHOCOLATE AO LEITE POTE 200G' },
    ];
    const patch = await req(`/api/itens/${item1.id}`, {
      method: 'PATCH', body: JSON.stringify({ mudancas: ENSINADOS }),
    });
    expect(patch.status).toBe(200);

    // Competência seguinte: mesma mercadoria, nota nova.
    await subirNota(empresaId, outraNota(XML, '55'));
    const segundaId = db.consultar(
      'SELECT id FROM notas WHERE chave = ?', parseNFe(outraNota(XML, '55')).chave,
    )[0].id;

    const corpo = await (await req(`/api/notas/${segundaId}`)).json() as any;
    const [a, b] = corpo.itens;

    // O item que ela ensinou volta MARCADO como vindo dela — e mesmo assim ainda
    // pede conferência, porque regra vista uma vez só nasce amarela (invariante 5:
    // "ver uma vez não é saber"). São dois eixos diferentes, e é justamente por
    // isso que a procedência não pode viver só dentro do estado da linha: senão
    // tudo que ela ensinou some da tela até a terceira nota.
    expect(a.procedencia.fonte).toBe('aprendida');
    expect(a.estilo.estado).toBe('conferir');

    // O que ninguém ensinou continua sendo chute do perfil — e continua pedindo
    // conferência. Este é o bug que já apareceu uma vez: item desconhecido
    // chegando como "Pronto" é o rótulo que faz pular justo a linha certa.
    expect(b.procedencia.fonte).toBe('perfil');
    expect(b.estilo.estado).toBe('conferir');
    expect(b.estilo.destacar).toBe(true);

    // E o topo da nota conta a história em número.
    expect(corpo.resumo.ensinados).toBe(1);
    expect(corpo.resumo.aprendizado).toContain('vocês já ensinaram');

    // --- ela confere, e a regra vai ganhando lastro -----------------------
    // Regra com um acerto só ainda não é verde: a confiança sobe para 0,67 e o
    // corte é 0,70. Isso é a invariante 5 funcionando ("ver uma vez não é saber"),
    // e tem consequência de produto: o verde chega na QUARTA nota, não na segunda.
    // Enquanto isso a procedência é a única coisa que mostra que ela ensinou —
    // por isso ela não pode viver só dentro do estado da linha.
    let ultimo = a;
    for (const serie of ['57', '58']) {
      const ok = await req(`/api/itens/${ultimo.id}`, {
        method: 'PATCH', body: JSON.stringify({ mudancas: ENSINADOS }),
      });
      expect(ok.status).toBe(200);

      const xml = outraNota(XML, serie);
      await subirNota(empresaId, xml);
      const id = db.consultar('SELECT id FROM notas WHERE chave = ?', parseNFe(xml).chave)[0].id;
      const c = await (await req(`/api/notas/${id}`)).json() as any;
      ultimo = c.itens[0];
      expect(ultimo.procedencia.fonte).toBe('aprendida');
    }

    // Quarta nota: a regra provou histórico e a linha finalmente descansa.
    expect(ultimo.estilo.estado).toBe('aprendido');
    expect(ultimo.estilo.destacar).toBe(false);
    expect(ultimo.estilo.rotulo).toContain('Aprendido');
  });

  /* "Tem empresas aqui, por exemplo, que são 200 notas e que a gente também não
     vai fazer tudo no mesmo dia" — a contadora, no primeiro uso real. Achar a
     nota certa daqui a um ano é o problema que ano e mês resolvem. */
  it('filtra por mês e por ano, e o ano pega os doze meses', async () => {
    const empresaId = await criarEmpresa();

    // Três notas: duas em agosto de 2026, uma em setembro.
    const meses: [string, string][] = [
      ['71', '2026-08-10T09:00:00-03:00'],
      ['72', '2026-08-22T09:00:00-03:00'],
      ['73', '2026-09-03T09:00:00-03:00'],
    ];
    for (const [serie, data] of meses) {
      const xml = outraNota(XML, serie)
        .replace('<dhEmi>2026-08-14T09:31:00-03:00</dhEmi>', `<dhEmi>${data}</dhEmi>`);
      expect((await subirNota(empresaId, xml)).status).toBe(200);
    }

    const buscar = async (q: string) =>
      (await (await req(`/api/empresas/${empresaId}/notas${q}`)).json()) as any[];

    expect(await buscar('')).toHaveLength(3);
    expect(await buscar('?competencia=2026-08')).toHaveLength(2);
    expect(await buscar('?competencia=2026-09')).toHaveLength(1);
    // O ano inteiro, sem escolher mês.
    expect(await buscar('?competencia=2026')).toHaveLength(3);
    expect(await buscar('?competencia=2025')).toHaveLength(0);
  });

  /* O seletor de mês se destruía sozinho: as opções saíam das notas JÁ
     filtradas, então escolher setembro apagava agosto da lista. Quem não
     descobrisse que precisava voltar em "todas" concluiria que as notas de
     agosto tinham sumido do sistema. As opções vêm do universo inteiro. */
  it('a lista de competências não depende do filtro em vigor', async () => {
    const empresaId = await criarEmpresa();
    for (const [serie, data] of [
      ['81', '2026-08-10T09:00:00-03:00'],
      ['82', '2026-09-03T09:00:00-03:00'],
    ] as [string, string][]) {
      await subirNota(
        empresaId,
        outraNota(XML, serie).replace('<dhEmi>2026-08-14T09:31:00-03:00</dhEmi>', `<dhEmi>${data}</dhEmi>`),
      );
    }

    const comps = await (await req(`/api/empresas/${empresaId}/competencias`)).json() as any[];
    expect(comps.map((c) => c.competencia)).toEqual(['2026-09', '2026-08']);
    expect(comps.every((c) => c.notas === 1)).toBe(true);

    // E continua o mesmo com um mês selecionado — é esse o ponto.
    const filtrado = await (await req(`/api/empresas/${empresaId}/notas?competencia=2026-09`)).json() as any[];
    expect(filtrado).toHaveLength(1);
    const depois = await (await req(`/api/empresas/${empresaId}/competencias`)).json() as any[];
    expect(depois.map((c) => c.competencia)).toEqual(['2026-09', '2026-08']);
  });

  it('competências exige permissão de ver nota', async () => {
    const empresaId = await criarEmpresa();
    const semNada = await app.fetch(
      new Request(`http://x/api/empresas/${empresaId}/competencias`),
      ambiente(),
    );
    expect(semNada.status).toBe(401);
  });

  it('o padrão que ela mandou fixar chega como "Padrão seu", não como "Aprendido"', async () => {
    const empresaId = await criarEmpresa();
    await subirNota(empresaId);

    const primeira = db.consultar('SELECT id FROM notas ORDER BY criado_em')[0].id;
    const corpo1 = await (await req(`/api/notas/${primeira}`)).json() as any;

    const patch = await req(`/api/itens/${corpo1.itens[0].id}`, {
      method: 'PATCH',
      body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor: '1403' }], fixar: true }),
    });
    expect(patch.status).toBe(200);

    await subirNota(empresaId, outraNota(XML, '56'));
    const segundaId = db.consultar(
      'SELECT id FROM notas WHERE chave = ?', parseNFe(outraNota(XML, '56')).chave,
    )[0].id;

    const corpo = await (await req(`/api/notas/${segundaId}`)).json() as any;
    const item = corpo.itens[0];

    // Fixar é decisão, não palpite: a regra nasce verde na hora, sem esperar
    // histórico. A procedência do item diz isso já na nota seguinte.
    expect(item.procedencia.fonte).toBe('fixada');
    expect(item.cfop_novo).toBe('1403');

    // E a LINHA fica pronta. Antes não ficava: a confiança exigia CFOP *e*
    // descrição, então a contadora dava a ordem mais forte que o sistema aceita
    // e a linha continuava dizendo "Conferir" para sempre. Quem decide se a
    // linha está pronta é o CFOP, que é a decisão fiscal.
    expect(item.estilo.estado).toBe('padrao');
    expect(item.estilo.rotulo).toBe('Padrão seu');
    expect(item.estilo.destacar).toBe(false);

    // A descrição pendente não some da tela — mas vive no topo da nota, não em
    // cada linha: nas notas reais da ALFA eram 38 de 38, e aviso em 100% das
    // linhas não informa, só ensina a pessoa a ignorar aviso.
    expect(item.descricaoDoFornecedor).toBe(true);
    expect(corpo.resumo.semDescricaoPadrao).toBeGreaterThan(0);
    // e a descrição pendente não tira ESTE item da conta de prontos — os outros
    // dois continuam pedindo atenção porque ninguém ensinou o CFOP deles.
    expect(corpo.resumo.tranquilos).toBe(1);
  });

  it('descrição ensinada tira o aviso, e a linha continua pronta', async () => {
    const empresaId = await criarEmpresa();
    await subirNota(empresaId);
    const primeira = db.consultar('SELECT id FROM notas ORDER BY criado_em')[0].id;
    const c1 = await (await req(`/api/notas/${primeira}`)).json() as any;

    await req(`/api/itens/${c1.itens[0].id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        mudancas: [
          { campo: 'cfop', valor: '1403' },
          { campo: 'descricao', valor: 'CHOCOLATE AO LEITE POTE 200G' },
        ],
        fixar: true,
      }),
    });

    await subirNota(empresaId, outraNota(XML, '59'));
    const id = db.consultar('SELECT id FROM notas WHERE chave = ?', parseNFe(outraNota(XML, '59')).chave)[0].id;
    const corpo = await (await req(`/api/notas/${id}`)).json() as any;

    expect(corpo.itens[0].x_prod_novo).toBe('CHOCOLATE AO LEITE POTE 200G');
    expect(corpo.itens[0].descricaoDoFornecedor).toBe(false);
    expect(corpo.itens[0].estilo.destacar).toBe(false);
  });
});

describe('cadastro público com aprovação', () => {
  /* Uma tela de criar conta é conveniência para o escritório. O que ela não pode
     ser é porta aberta: a conta nasce sem papel nenhum e inerte. */

  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;

  const post = (caminho: string, corpo: unknown, ck = '', ip = '203.0.113.55') =>
    app.fetch(new Request(`http://x${caminho}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'CF-Connecting-IP': ip, ...(ck ? { Cookie: ck } : {}) },
      body: JSON.stringify(corpo),
    }), ambiente());

  const SENHA = 'uma frase de senha longa';
  const NOVA = 'frase comprida de teste 8';
  let cookieAdmin = '';

  const entrar = (email: string, senha: string) =>
    post('/api/login', { email, senha });

  const cadastrar = () => post('/api/cadastrar', {
    nome: 'Joana Fiscal', email: 'joana@alfacontabil.net', senha: NOVA,
  });

  beforeEach(async () => {
    await semear();
    const r = await entrar('contadora@alfacontabil.net', SENHA);
    cookieAdmin = (r.headers.get('Set-Cookie') ?? '').split(';')[0]!;
  });

  it('qualquer um pode se cadastrar — a rota é pública', async () => {
    const r = await cadastrar();
    expect(r.status).toBe(200);
    expect((await r.json() as { mensagem: string }).mensagem).toContain('administrador');
  });

  it('a conta nasce pendente, sem papel e sem conseguir entrar', async () => {
    await cadastrar();
    const u = await db
      .prepare("SELECT ativo, pendente FROM usuarios WHERE email = 'joana@alfacontabil.net'")
      .first<{ ativo: number; pendente: number }>();
    expect(u!.pendente).toBe(1);
    expect(u!.ativo).toBe(0);

    const papeis = await db
      .prepare(
        `SELECT COUNT(*) AS n FROM usuario_papeis up
           JOIN usuarios u ON u.id = up.usuario_id WHERE u.email = 'joana@alfacontabil.net'`,
      ).first<{ n: number }>();
    expect(papeis!.n).toBe(0);
  });

  it('com a senha certa, ela ouve que falta liberação — e só então', async () => {
    await cadastrar();
    const certa = await entrar('joana@alfacontabil.net', NOVA);
    expect(certa.status).toBe(403);
    expect((await certa.json() as { erro: string }).erro).toContain('não foi liberada');

    // Com a senha errada, a resposta é a genérica: quem não é dono da conta não
    // descobre nem que ela existe.
    const errada = await entrar('joana@alfacontabil.net', 'chute errado aqui');
    expect(errada.status).toBe(401);
    expect((await errada.json() as { erro: string }).erro).toContain('inválidos');
  });

  it('cadastrar e-mail que já existe responde igual — não vira descobridor de usuários', async () => {
    const novo = await post('/api/cadastrar', {
      nome: 'Alguém', email: 'nova@alfacontabil.net', senha: NOVA,
    });
    const repetido = await post('/api/cadastrar', {
      nome: 'Impostor', email: 'contadora@alfacontabil.net', senha: NOVA,
    });
    expect(repetido.status).toBe(novo.status);
    expect(await repetido.json()).toEqual(await novo.json());
  });

  it('e não sobrescreve a conta existente', async () => {
    await post('/api/cadastrar', {
      nome: 'Impostor', email: 'contadora@alfacontabil.net', senha: 'outra frase comprida 9',
    });
    // A senha da contadora continua sendo a dela.
    expect((await entrar('contadora@alfacontabil.net', SENHA)).status).toBe(200);
    expect((await entrar('contadora@alfacontabil.net', 'outra frase comprida 9')).status).toBe(401);
  });

  it('senha fraca é recusada no cadastro', async () => {
    const r = await post('/api/cadastrar', { nome: 'X', email: 'x@alfacontabil.net', senha: 'curta' });
    expect(r.status).toBe(400);
  });

  it('o limite por origem vale aqui também — cadastro em massa não passa', async () => {
    for (let i = 0; i < 20; i++) {
      await post('/api/cadastrar', {
        nome: `Robo ${i}`, email: `robo${i}@alfacontabil.net`, senha: NOVA,
      }, '', '198.51.100.77');
    }
    const r = await post('/api/cadastrar', {
      nome: 'Robo final', email: 'final@alfacontabil.net', senha: NOVA,
    }, '', '198.51.100.77');
    expect(r.status).toBe(429);
  });

  it('depois de liberada, ela entra com a senha que escolheu', async () => {
    await cadastrar();
    const us = await (await app.fetch(new Request('http://x/api/usuarios', {
      headers: { Cookie: cookieAdmin },
    }), ambiente())).json() as any[];
    const joana = us.find((u) => u.email === 'joana@alfacontabil.net')!;
    expect(joana.pendente).toBe(true);

    const papeis = await (await app.fetch(new Request('http://x/api/papeis', {
      headers: { Cookie: cookieAdmin },
    }), ambiente())).json() as any[];
    const operador = papeis.find((p) => p.nome === 'Operador')!;

    const ap = await post(`/api/usuarios/${joana.id}/aprovar`, { papelId: operador.id }, cookieAdmin);
    expect(ap.status).toBe(200);

    const login = await entrar('joana@alfacontabil.net', NOVA);
    expect(login.status).toBe(200);
    // E já entra com o papel que o admin escolheu — sem senha provisória no meio.
    const ck = (login.headers.get('Set-Cookie') ?? '').split(';')[0]!;
    const eu = await (await app.fetch(new Request('http://x/api/eu', {
      headers: { Cookie: ck },
    }), ambiente())).json() as { permissoes: string[] };
    expect(eu.permissoes).toContain('notas.editar_cfop');
    expect(eu.permissoes).not.toContain('usuarios.criar');
  });

  it('quem não tem usuarios.aprovar não libera ninguém', async () => {
    await cadastrar();
    const us = await (await app.fetch(new Request('http://x/api/usuarios', {
      headers: { Cookie: cookieAdmin },
    }), ambiente())).json() as any[];
    const joana = us.find((u) => u.email === 'joana@alfacontabil.net')!;
    const papeis = await (await app.fetch(new Request('http://x/api/papeis', {
      headers: { Cookie: cookieAdmin },
    }), ambiente())).json() as any[];

    // Cria alguém sem a permissão de aprovar.
    await db.prepare("DELETE FROM papel_permissoes WHERE permissao = 'usuarios.aprovar'").run();
    const r = await post(`/api/usuarios/${joana.id}/aprovar`, { papelId: papeis[0].id }, cookieAdmin);
    expect(r.status).toBe(403);
  });

  it('recusar apaga o pedido e deixa a pessoa tentar de novo', async () => {
    await cadastrar();
    const us = await (await app.fetch(new Request('http://x/api/usuarios', {
      headers: { Cookie: cookieAdmin },
    }), ambiente())).json() as any[];
    const joana = us.find((u) => u.email === 'joana@alfacontabil.net')!;

    expect((await post(`/api/usuarios/${joana.id}/recusar`, {}, cookieAdmin)).status).toBe(200);
    const sumiu = await db
      .prepare("SELECT id FROM usuarios WHERE email = 'joana@alfacontabil.net'").first();
    expect(sumiu).toBeNull();

    // A trilha guarda o que aconteceu, mesmo com a conta apagada.
    const trilha = await db
      .prepare("SELECT * FROM auditoria WHERE campo = 'aprovacao'").first<any>();
    expect(trilha.valor_depois).toBe('recusado');

    expect((await cadastrar()).status).toBe(200);
  });

  it('aprovar duas vezes não funciona', async () => {
    await cadastrar();
    const us = await (await app.fetch(new Request('http://x/api/usuarios', {
      headers: { Cookie: cookieAdmin },
    }), ambiente())).json() as any[];
    const joana = us.find((u) => u.email === 'joana@alfacontabil.net')!;
    const papeis = await (await app.fetch(new Request('http://x/api/papeis', {
      headers: { Cookie: cookieAdmin },
    }), ambiente())).json() as any[];
    await post(`/api/usuarios/${joana.id}/aprovar`, { papelId: papeis[0].id }, cookieAdmin);
    const dnv = await post(`/api/usuarios/${joana.id}/aprovar`, { papelId: papeis[0].id }, cookieAdmin);
    expect(dnv.status).toBe(404);
  });
});

describe('os três destinos de um login, depois de a senha conferir', () => {
  /* Buscar o usuário filtrando por `ativo = 1` fazia conta pendente cair no
     caminho de "e-mail não existe": a pessoa via "senha inválida" com a senha
     certa e ia procurar o problema onde ele não estava. */

  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;
  const entrar = (email: string, senha: string) =>
    app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, senha }),
    }), ambiente());

  beforeEach(semear);

  it('ativa: entra', async () => {
    expect((await entrar('contadora@alfacontabil.net', 'uma frase de senha longa')).status).toBe(200);
  });

  it('pendente: 403 explicando que falta liberação', async () => {
    await db.prepare('UPDATE usuarios SET pendente = 1, ativo = 0 WHERE id = ?').bind('u1').run();
    const r = await entrar('contadora@alfacontabil.net', 'uma frase de senha longa');
    expect(r.status).toBe(403);
    expect((await r.json() as { erro: string }).erro).toContain('liberada');
  });

  it('desativada: 401 genérico, igual a e-mail inexistente', async () => {
    await db.prepare('UPDATE usuarios SET ativo = 0 WHERE id = ?').bind('u1').run();
    const desativada = await entrar('contadora@alfacontabil.net', 'uma frase de senha longa');
    const inexistente = await entrar('ninguem@lugar.nenhum', 'seja o que for');
    expect(desativada.status).toBe(401);
    expect(await desativada.json()).toEqual(await inexistente.json());
  });
});

describe('esqueci minha senha', () => {
  /* Sem serviço de e-mail, o pedido vira uma linha destacada na tela de usuários
     e o administrador entrega a provisória. Menos automático e, por enquanto,
     mais seguro: não existe link de redefinição circulando por caixa de entrada. */

  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;

  const post = (caminho: string, corpo: unknown, ck = '', ip = '203.0.113.90') =>
    app.fetch(new Request(`http://x${caminho}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'CF-Connecting-IP': ip, ...(ck ? { Cookie: ck } : {}) },
      body: JSON.stringify(corpo),
    }), ambiente());

  const SENHA = 'uma frase de senha longa';
  let cookieAdmin = '';

  beforeEach(async () => {
    await semear();
    const r = await post('/api/login', { email: 'contadora@alfacontabil.net', senha: SENHA });
    cookieAdmin = (r.headers.get('Set-Cookie') ?? '').split(';')[0]!;
  });

  it('a rota é pública — quem esqueceu a senha não consegue entrar para pedir', async () => {
    const r = await post('/api/esqueci', { email: 'contadora@alfacontabil.net' });
    expect(r.status).toBe(200);
  });

  it('e-mail que não existe responde igual — não é verificador de contas', async () => {
    const existe = await post('/api/esqueci', { email: 'contadora@alfacontabil.net' });
    const nao = await post('/api/esqueci', { email: 'ninguem@lugar.nenhum' });
    expect(nao.status).toBe(existe.status);
    expect(await nao.json()).toEqual(await existe.json());
  });

  it('o pedido aparece para o administrador', async () => {
    await post('/api/esqueci', { email: 'contadora@alfacontabil.net' });
    const us = await (await app.fetch(new Request('http://x/api/usuarios', {
      headers: { Cookie: cookieAdmin },
    }), ambiente())).json() as any[];
    expect(us.find((u) => u.email === 'contadora@alfacontabil.net')!.pediuSenha).toBe(true);
  });

  it('redefinir a senha limpa o pedido — a linha para de piscar', async () => {
    // Outra pessoa, não o próprio admin: redefinir a própria senha revoga as
    // próprias sessões, e a segunda consulta viria com 401. O comportamento está
    // certo; o teste é que precisa de duas pessoas.
    const papeis = await (await app.fetch(new Request('http://x/api/papeis', {
      headers: { Cookie: cookieAdmin },
    }), ambiente())).json() as any[];
    const criado = await post('/api/usuarios', {
      email: 'esqueceu@alfacontabil.net', nome: 'Esqueceu', papelId: papeis[0].id,
    }, cookieAdmin);
    const { id } = await criado.json() as { id: string };
    // Sai do estado de senha provisória, senão o pedido não faz sentido.
    await db.prepare('UPDATE usuarios SET deve_trocar_senha = 0 WHERE id = ?').bind(id).run();

    await post('/api/esqueci', { email: 'esqueceu@alfacontabil.net' });
    const antes = await (await app.fetch(new Request('http://x/api/usuarios', {
      headers: { Cookie: cookieAdmin },
    }), ambiente())).json() as any[];
    expect(antes.find((u) => u.id === id)!.pediuSenha).toBe(true);

    const r = await post(`/api/usuarios/${id}/redefinir-senha`, {
      senhaProvisoria: 'provisoria comprida 7', minhaSenha: SENHA,
    }, cookieAdmin);
    expect(r.status).toBe(200);

    const depois = await (await app.fetch(new Request('http://x/api/usuarios', {
      headers: { Cookie: cookieAdmin },
    }), ambiente())).json() as any[];
    expect(depois.find((u) => u.id === id)!.pediuSenha).toBe(false);
  });

  it('redefinir a própria senha derruba a própria sessão — e isso é o certo', async () => {
    const us = await (await app.fetch(new Request('http://x/api/usuarios', {
      headers: { Cookie: cookieAdmin },
    }), ambiente())).json() as any[];
    const eu = us.find((u) => u.email === 'contadora@alfacontabil.net')!;
    await post(`/api/usuarios/${eu.id}/redefinir-senha`, {
      senhaProvisoria: 'provisoria comprida 7', minhaSenha: SENHA,
    }, cookieAdmin);
    const r = await app.fetch(new Request('http://x/api/eu', {
      headers: { Cookie: cookieAdmin },
    }), ambiente());
    expect(r.status).toBe(401);
  });

  it('pedir não muda a senha nem derruba ninguém', async () => {
    await post('/api/esqueci', { email: 'contadora@alfacontabil.net' });
    expect((await post('/api/login', { email: 'contadora@alfacontabil.net', senha: SENHA })).status).toBe(200);
  });

  it('conta pendente não gera pedido — ela nem tem acesso ainda', async () => {
    await post('/api/cadastrar', {
      nome: 'Pendente', email: 'pend@alfacontabil.net', senha: 'frase comprida de teste 8',
    });
    await post('/api/esqueci', { email: 'pend@alfacontabil.net' });
    const u = await db
      .prepare("SELECT senha_solicitada_em FROM usuarios WHERE email = 'pend@alfacontabil.net'")
      .first<{ senha_solicitada_em: string | null }>();
    expect(u!.senha_solicitada_em).toBeNull();
  });

  it('o limite por origem vale aqui também', async () => {
    for (let i = 0; i < 20; i++) {
      await post('/api/esqueci', { email: `x${i}@alfacontabil.net` }, '', '198.51.100.200');
    }
    const r = await post('/api/esqueci', { email: 'y@alfacontabil.net' }, '', '198.51.100.200');
    expect(r.status).toBe(429);
  });
});

describe('duplicata não é "erro interno"', () => {
  /* Cadastrar um cliente que já existe devolvia 500 com "erro interno". O banco
     dizia exatamente qual constraint falhou; a API jogava fora essa informação e
     mandava o operador procurar defeito no sistema em vez de olhar a lista.

     É a mesma família do bug das iterações do PBKDF2: exceção prevista tratada
     como defeito anônimo. */

  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;

  let cookie = '';
  const post = (caminho: string, corpo: unknown) =>
    app.fetch(new Request(`http://x${caminho}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Cookie: cookie },
      body: JSON.stringify(corpo),
    }), ambiente());

  const EMPRESA = {
    cnpj: '11222333000181', razaoSocial: 'MERCADO PILOTO LTDA',
    uf: 'SC', perfil: 'revenda' as const,
  };

  beforeEach(async () => {
    await semear();
    const r = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'contadora@alfacontabil.net', senha: 'uma frase de senha longa' }),
    }), ambiente());
    cookie = (r.headers.get('Set-Cookie') ?? '').split(';')[0]!;
  });

  it('CNPJ repetido diz o que é, e diz o nome de quem já usa', async () => {
    expect((await post('/api/empresas', EMPRESA)).status).toBe(201);
    const r = await post('/api/empresas', { ...EMPRESA, razaoSocial: 'OUTRO NOME LTDA' });
    expect(r.status).toBe(409);
    const { erro } = await r.json() as { erro: string };
    expect(erro).toContain('já está cadastrado');
    expect(erro).toContain('MERCADO PILOTO LTDA');
    expect(erro).not.toContain('erro interno');
  });

  it('o CNPJ é comparado só pelos dígitos — pontuação não cria duplicata', async () => {
    await post('/api/empresas', EMPRESA);
    const r = await post('/api/empresas', { ...EMPRESA, cnpj: '11.222.333/0001-81' });
    expect(r.status).toBe(409);
  });

  it('papel com nome repetido também não vira "erro interno"', async () => {
    await post('/api/papeis', { nome: 'Fiscal Jr', permissoes: ['notas.visualizar'] });
    const r = await post('/api/papeis', { nome: 'Fiscal Jr', permissoes: ['notas.visualizar'] });
    expect(r.status).toBe(409);
    expect((await r.json() as { erro: string }).erro).toContain('papel');
  });

  it('a mesma nota importada duas vezes não estoura', async () => {
    // O importador já trata duplicata como resultado, não como erro — este teste
    // existe para que continue assim.
    const empresa = await (await post('/api/empresas', EMPRESA)).json() as { id: string };
    const form = () => {
      const f = new FormData();
      f.append('arquivos', new File([XML], 'nota.xml', { type: 'text/xml' }));
      return f;
    };
    const subir = () => app.fetch(new Request(`http://x/api/empresas/${empresa.id}/importar`, {
      method: 'POST', headers: { Cookie: cookie }, body: form(),
    }), ambiente());
    expect((await subir()).status).toBe(200);
    const r = await subir();
    expect(r.status).toBe(200);
    const corpo = await r.json() as { arquivos: { status: string }[] };
    // O importador trata duplicata como RESULTADO, não como erro — a nota já
    // estava lá, e isso é uma resposta, não um defeito.
    const lista = (corpo as any).arquivos ?? (corpo as any).resultados ?? [];
    expect(lista[0]?.status).toBe('duplicada');
  });
});

describe('convite: entrar já liberado, sem ninguém aprovar', () => {
  /* O pedido foi "os 3 primeiros que entrarem já entram como admin, para não
     termos trabalho". O objetivo está certo — ninguém aprovar ninguém. O
     critério "os 3 primeiros" é que não dá: o endereço é público, então os três
     primeiros podem ser três desconhecidos que acharam a URL antes dos colegas,
     e seriam administradores de um sistema com nota fiscal de clientes.

     O convite entrega o mesmo resultado com o poder seguindo quem RECEBEU o
     link, e não quem chegou primeiro. */

  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;

  const post = (caminho: string, corpo: unknown, ck = '') =>
    app.fetch(new Request(`http://x${caminho}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'CF-Connecting-IP': '203.0.113.31', ...(ck ? { Cookie: ck } : {}) },
      body: JSON.stringify(corpo),
    }), ambiente());

  const SENHA = 'uma frase de senha longa';
  let cookieAdmin = '';
  let papelAdmin = '';

  beforeEach(async () => {
    await semear();
    const r = await post('/api/login', { email: 'contadora@alfacontabil.net', senha: SENHA });
    cookieAdmin = (r.headers.get('Set-Cookie') ?? '').split(';')[0]!;
    const papeis = await (await app.fetch(new Request('http://x/api/papeis', {
      headers: { Cookie: cookieAdmin },
    }), ambiente())).json() as any[];
    papelAdmin = papeis.find((p) => p.nome === 'Admin')!.id;
  });

  const criarConvite = async (usos = 3, papelId = papelAdmin) =>
    (await (await post('/api/convites', { papelId, usos }, cookieAdmin)).json()) as
      { codigo: string; papel: string; usos: number };

  const cadastrar = (email: string, convite?: string) =>
    post('/api/cadastrar', {
      nome: 'Colega', email, senha: 'frase comprida de teste 8', convite,
    });

  it('quem usa o convite entra na hora, com o papel do convite', async () => {
    const { codigo, papel } = await criarConvite();
    expect(papel).toBe('Admin');

    const r = await cadastrar('c1@alfacontabil.net', codigo);
    expect((await r.json() as { liberado: boolean }).liberado).toBe(true);

    // Entra direto: sem pendência, sem senha provisória, sem aprovação.
    const login = await post('/api/login', {
      email: 'c1@alfacontabil.net', senha: 'frase comprida de teste 8',
    });
    expect(login.status).toBe(200);
    const ck = (login.headers.get('Set-Cookie') ?? '').split(';')[0]!;
    const eu = await (await app.fetch(new Request('http://x/api/eu', {
      headers: { Cookie: ck },
    }), ambiente())).json() as { permissoes: string[] };
    expect(eu.permissoes).toContain('usuarios.criar');
  });

  it('o convite acaba: o quarto usa e não entra', async () => {
    const { codigo } = await criarConvite(3);
    for (const n of [1, 2, 3]) {
      expect((await cadastrar(`c${n}@alfacontabil.net`, codigo)).status).toBe(200);
    }
    const quarto = await cadastrar('c4@alfacontabil.net', codigo);
    expect(quarto.status).toBe(400);
    expect((await quarto.json() as { erro: string }).erro).toContain('convite');
    // E não sobrou conta pendente escondida para o quarto.
    const existe = await db
      .prepare("SELECT id FROM usuarios WHERE email = 'c4@alfacontabil.net'").first();
    expect(existe).toBeNull();
  });

  it('convite errado avisa em vez de criar conta pendente em silêncio', async () => {
    // Quem digitou um código acha que vai entrar direto; deixar virar pendente
    // sem avisar faria a pessoa esperar por algo que nunca vem.
    const r = await cadastrar('errado@alfacontabil.net', 'XXXX-YYYY-ZZZZ');
    expect(r.status).toBe(400);
  });

  it('sem convite, continua o caminho de aprovação', async () => {
    const r = await cadastrar('semconvite@alfacontabil.net');
    expect(r.status).toBe(200);
    const u = await db
      .prepare("SELECT pendente FROM usuarios WHERE email = 'semconvite@alfacontabil.net'")
      .first<{ pendente: number }>();
    expect(u!.pendente).toBe(1);
  });

  it('convite revogado para de valer na hora', async () => {
    const { codigo } = await criarConvite(5);
    const lista = await (await app.fetch(new Request('http://x/api/convites', {
      headers: { Cookie: cookieAdmin },
    }), ambiente())).json() as any[];
    await app.fetch(new Request(`http://x/api/convites/${lista[0].id}`, {
      method: 'DELETE', headers: { Cookie: cookieAdmin },
    }), ambiente());
    expect((await cadastrar('tarde@alfacontabil.net', codigo)).status).toBe(400);
  });

  it('convite vencido não vale', async () => {
    const { codigo } = await criarConvite(5);
    await db.prepare("UPDATE convites SET expira_em = '2020-01-01T00:00:00.000Z'").run();
    expect((await cadastrar('vencido@alfacontabil.net', codigo)).status).toBe(400);
  });

  it('o código não fica legível no banco', async () => {
    const { codigo } = await criarConvite();
    const linha = await db.prepare('SELECT codigo_hash FROM convites').first<{ codigo_hash: string }>();
    expect(linha!.codigo_hash).not.toContain(codigo);
    expect(linha!.codigo_hash).toHaveLength(64);
  });

  it('e a listagem também não devolve o código', async () => {
    await criarConvite();
    const lista = await (await app.fetch(new Request('http://x/api/convites', {
      headers: { Cookie: cookieAdmin },
    }), ambiente())).json() as any[];
    expect(JSON.stringify(lista)).not.toMatch(/[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}/);
  });

  it('ninguém convida para um papel mais poderoso que o seu', async () => {
    const papeis = await (await app.fetch(new Request('http://x/api/papeis', {
      headers: { Cookie: cookieAdmin },
    }), ambiente())).json() as any[];
    const operador = papeis.find((p) => p.nome === 'Operador')!;

    // Cria alguém que pode convidar e tem exatamente o que o Operador tem —
    // nem mais, nem menos. Assim o teste isola a regra: convidar para o papel
    // igual ao seu pode; para um mais poderoso, não.
    await post('/api/papeis', {
      nome: 'Convidador', permissoes: [...operador.permissoes, 'usuarios.convidar'],
    }, cookieAdmin);
    const ps = await (await app.fetch(new Request('http://x/api/papeis', {
      headers: { Cookie: cookieAdmin },
    }), ambiente())).json() as any[];
    const conv = ps.find((p) => p.nome === 'Convidador')!;
    const novo = await post('/api/usuarios', {
      email: 'conv@alfacontabil.net', nome: 'Convidador', papelId: conv.id,
    }, cookieAdmin);
    const senhaProvisoria = await senhaPeloLink(ambiente, await novo.json());
    const l = await post('/api/login', { email: 'conv@alfacontabil.net', senha: senhaProvisoria });
    const ck = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;
    await post('/api/trocar-senha', { senhaAtual: senhaProvisoria, senhaNova: 'sexta frase aqui 12' }, ck);
    const l2 = await post('/api/login', { email: 'conv@alfacontabil.net', senha: 'sexta frase aqui 12' });
    const ck2 = (l2.headers.get('Set-Cookie') ?? '').split(';')[0]!;

    // Para Admin: recusado. Para Operador: pode.
    expect((await post('/api/convites', { papelId: papelAdmin }, ck2)).status).toBe(403);
    expect((await post('/api/convites', { papelId: operador.id }, ck2)).status).toBe(201);
  });

  it('a origem de cada conta fica registrada', async () => {
    const { codigo } = await criarConvite();
    await cadastrar('origem@alfacontabil.net', codigo);
    const u = await db
      .prepare("SELECT convite_id FROM usuarios WHERE email = 'origem@alfacontabil.net'")
      .first<{ convite_id: string | null }>();
    // Sem isso, daqui a seis meses ninguém sabe dizer por que fulano é Admin.
    expect(u!.convite_id).toBeTruthy();
  });
});

describe('"é sempre assim": a contadora fixa um produto, não o mundo', () => {
  /* Pedido do Mateus: "preciso de um botão que salve o padrão que ela colocar".
     O sistema já aprendia de toda correção — só que a regra nasce amarela de
     propósito (ver uma vez não é saber) e leva umas quatro notas para ficar
     verde. Faltava ela poder dizer "tenho certeza" e pular essa fila. */

  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;

  const SENHA = 'uma frase de senha longa';
  let ck = '';
  const req = (c: string, o: RequestInit = {}) =>
    app.fetch(new Request(`http://x${c}`, {
      ...o, headers: { 'content-type': 'application/json', Cookie: ck, ...(o.headers ?? {}) },
    }), ambiente());

  const subir = async (empresaId: string, xml = XML) => {
    const fd = new FormData();
    fd.append('arquivos', new File([xml], 'n.xml', { type: 'text/xml' }));
    return app.fetch(new Request(`http://x/api/empresas/${empresaId}/importar`, {
      method: 'POST', body: fd, headers: { Cookie: ck },
    }), ambiente());
  };

  beforeEach(async () => {
    const l = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'contadora@alfacontabil.net', senha: SENHA }),
    }), ambiente());
    ck = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;
  });

  const criar = async () => {
    const r = await req('/api/empresas', {
      method: 'POST',
      body: JSON.stringify({ cnpj: '11222333000181', razaoSocial: 'MERCADO PILOTO', uf: 'SC', perfil: 'revenda' }),
    });
    return (await r.json() as any).id;
  };

  it('fixa o produto e a próxima nota já chega verde — sem esperar quatro notas', async () => {
    const empresaId = await criar();
    await subir(empresaId);
    const nota1 = db.consultar('SELECT id FROM notas ORDER BY criado_em')[0].id;
    const c1 = await (await req(`/api/notas/${nota1}`)).json() as any;

    const r = await req(`/api/itens/${c1.itens[0].id}`, {
      method: 'PATCH',
      body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor: '1403' }], fixar: true }),
    });
    expect(r.status).toBe(200);

    await subir(empresaId, outraNota(XML, '91'));
    const id2 = db.consultar('SELECT id FROM notas WHERE chave = ?', parseNFe(outraNota(XML, '91')).chave)[0].id;
    const c2 = await (await req(`/api/notas/${id2}`)).json() as any;

    expect(c2.itens[0].cfop_novo).toBe('1403');
    expect(c2.itens[0].procedencia.fonte).toBe('fixada');
    expect(c2.itens[0].estilo.estado).toBe('padrao');
  });

  it('e NÃO fixa nada no nível do NCM — regra genérica não vira verde por um botão', async () => {
    // NCM é classificação tributária, não produto: dezenas de mercadorias
    // diferentes dividem o mesmo. Fixar um chocolate não pode carimbar tudo
    // que compartilha o NCM, de qualquer fornecedor. É a invariante 5.
    const empresaId = await criar();
    await subir(empresaId);
    const nota1 = db.consultar('SELECT id FROM notas ORDER BY criado_em')[0].id;
    const c1 = await (await req(`/api/notas/${nota1}`)).json() as any;

    await req(`/api/itens/${c1.itens[0].id}`, {
      method: 'PATCH',
      body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor: '1403' }], fixar: true }),
    });

    const regras = db.consultar('SELECT nivel, fixada FROM regras WHERE campo = ?', 'cfop');
    const niveis = [...new Set(regras.map((x: any) => x.nivel))].sort();
    expect(niveis).toEqual([1, 2]);           // fornecedor+produto e fornecedor+EAN
    expect(niveis).not.toContain(6);          // NCM, qualquer fornecedor
    expect(niveis).not.toContain(5);          // padrão do fornecedor inteiro
    expect(regras.every((x: any) => x.fixada === 1)).toBe(true);
  });

  it('corrigir sem fixar continua aprendendo largo, e amarelo', async () => {
    // A trava vale só para o botão. A correção normal segue como era: aprende
    // em todos os níveis implícitos, e nasce amarela.
    const empresaId = await criar();
    await subir(empresaId);
    const nota1 = db.consultar('SELECT id FROM notas ORDER BY criado_em')[0].id;
    const c1 = await (await req(`/api/notas/${nota1}`)).json() as any;

    await req(`/api/itens/${c1.itens[0].id}`, {
      method: 'PATCH', body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor: '1403' }] }),
    });

    const regras = db.consultar('SELECT nivel, fixada FROM regras WHERE campo = ?', 'cfop');
    expect([...new Set(regras.map((x: any) => x.nivel))].length).toBeGreaterThan(2);
    expect(regras.every((x: any) => x.fixada === 0)).toBe(true);
  });

  it('fixar exige a permissão própria', async () => {
    const empresaId = await criar();
    await subir(empresaId);
    const nota1 = db.consultar('SELECT id FROM notas ORDER BY criado_em')[0].id;
    const c1 = await (await req(`/api/notas/${nota1}`)).json() as any;

    const papel = await req('/api/papeis', {
      method: 'POST',
      body: JSON.stringify({
        nome: 'Sem fixar',
        // `empresas.todas` porque sem recorte de empresa o repositório recusa
        // antes de chegar na permissão que este teste quer exercitar.
        permissoes: ['notas.visualizar', 'notas.editar_cfop', 'empresas.visualizar', 'empresas.todas'],
      }),
    });
    const { id: papelId } = await papel.json() as any;
    const novo = await req('/api/usuarios', {
      method: 'POST',
      body: JSON.stringify({ nome: 'Aux', email: 'aux@alfacontabil.net', papelId }),
    });
    const senhaProvisoria = await senhaPeloLink(ambiente, await novo.json());

    const l = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'aux@alfacontabil.net', senha: senhaProvisoria }),
    }), ambiente());
    const ck2 = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;
    await app.fetch(new Request('http://x/api/trocar-senha', {
      method: 'POST', headers: { 'content-type': 'application/json', Cookie: ck2 },
      body: JSON.stringify({ senhaAtual: senhaProvisoria, senhaNova: 'outra frase longa 7' }),
    }), ambiente());
    const l2 = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'aux@alfacontabil.net', senha: 'outra frase longa 7' }),
    }), ambiente());
    const ck3 = (l2.headers.get('Set-Cookie') ?? '').split(';')[0]!;

    const r = await app.fetch(new Request(`http://x/api/itens/${c1.itens[0].id}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json', Cookie: ck3 },
      body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor: '1403' }], fixar: true }),
    }), ambiente());
    expect(r.status).toBe(403);
  });
});

describe('teste geral de 22/09: o "é sempre assim" aparece na hora, e conferir ensina', () => {
  /* Dois achados do teste geral. (1) Depois do "é sempre assim" a linha continuava
     "palpite do perfil" e o botão continuava lá — o padrão só aparecia na próxima
     nota. (2) "✓ Conferido" não ensinava: o palpite conferido voltava como palpite. */

  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;
  let ck = '';
  const req = (c: string, o: RequestInit = {}) =>
    app.fetch(new Request(`http://x${c}`, {
      ...o, headers: { 'content-type': 'application/json', Cookie: ck, ...(o.headers ?? {}) },
    }), ambiente());
  const json = async (c: string, o: RequestInit = {}) => (await req(c, o)).json() as Promise<any>;
  const entrar = async () => {
    const l = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'contadora@alfacontabil.net', senha: 'uma frase de senha longa' }),
    }), ambiente());
    ck = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;
  };
  const subir = async (empresaId: string, xml: string) => {
    const fd = new FormData();
    fd.append('arquivos', new File([xml], 'n.xml', { type: 'text/xml' }));
    await app.fetch(new Request(`http://x/api/empresas/${empresaId}/importar`, {
      method: 'POST', body: fd, headers: { Cookie: ck },
    }), ambiente());
    return (db.consultar('SELECT id FROM notas WHERE chave = ?', parseNFe(xml).chave)[0] as any).id as string;
  };
  let empresaId = '';
  beforeEach(async () => {
    await entrar();
    empresaId = (await json('/api/empresas', {
      method: 'POST', body: JSON.stringify({ cnpj: '11222333000181', razaoSocial: 'PILOTO', uf: 'SC', perfil: 'revenda' }),
    })).id;
  });
  const regrasCfop = () => db.consultar(`SELECT * FROM regras WHERE campo = 'cfop' AND ativa = 1`) as any[];

  it('"é sempre assim" no valor que já estava: a linha já volta como PADRÃO FIXADO', async () => {
    const notaId = await subir(empresaId, XML);
    const antes = await json(`/api/notas/${notaId}`);
    const i0 = antes.itens[0];
    expect(i0.procedencia.fonte).toBe('perfil');
    await req(`/api/itens/${i0.id}`, { method: 'PATCH', body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor: i0.cfop_novo }], fixar: true }) });
    const depois = await json(`/api/notas/${notaId}`);
    expect(depois.itens[0].procedencia.fonte).toBe('fixada');
    expect(depois.itens[1].procedencia.fonte).toBe('perfil');   // só o que ela fixou
  });

  it('"é sempre assim" trocando o valor, e "salvar todos como padrão": todas as linhas marcadas na hora', async () => {
    const notaId = await subir(empresaId, XML);
    const n = await json(`/api/notas/${notaId}`);
    await req(`/api/itens/${n.itens[0].id}`, { method: 'PATCH', body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor: '1556' }], fixar: true }) });
    expect((await json(`/api/notas/${notaId}`)).itens[0].procedencia.fonte).toBe('fixada');
    // 27/10: palpite que ninguém conferiu não vira padrão.
    let r = await req(`/api/notas/${notaId}/fixar-padrao`, { method: 'POST', body: JSON.stringify({ itens: n.itens.map((i: any) => i.id) }) });
    expect(await r.json()).toMatchObject({ fixados: 1, naoDecididos: 2 });
    expect((await json(`/api/notas/${notaId}`)).itens.map((i: any) => i.procedencia.fonte)).toEqual(['fixada', 'perfil', 'perfil']);
    // Conferidas, viram.
    await req(`/api/notas/${notaId}/conferir`, { method: 'POST', body: '{}' });
    r = await req(`/api/notas/${notaId}/fixar-padrao`, { method: 'POST', body: JSON.stringify({ itens: n.itens.map((i: any) => i.id) }) });
    expect(r.status).toBe(200);
    expect((await json(`/api/notas/${notaId}`)).itens.map((i: any) => i.procedencia.fonte)).toEqual(['fixada', 'fixada', 'fixada']);
  });

  it('padrão fixado para OUTRO CFOP de saída não marca a linha (o pudim em 5949 não fala pelo 5102)', async () => {
    const notaId = await subir(empresaId, XML);
    const i0 = (await json(`/api/notas/${notaId}`)).itens[0];
    db.consultar(`INSERT INTO regras (id, tenant_id, empresa_id, nivel, chave, campo, valor, criada_em, fixada, ativa)
                  VALUES ('f5949','alfa',?,1,?,'cfop',?,'2026-09-22',1,1)`, empresaId, `83646984003044|${String(i0.c_prod).toUpperCase()}#5949`, i0.cfop_novo);
    expect((await json(`/api/notas/${notaId}`)).itens[0].procedencia.fonte).toBe('perfil');
  });

  it('conferir ensina: a nota seguinte vem como "vocês ensinaram", com o mesmo CFOP', async () => {
    const n1 = await subir(empresaId, XML);
    const a = await json(`/api/notas/${n1}`);
    expect(a.itens.every((i: any) => i.procedencia.fonte === 'perfil')).toBe(true);
    expect(regrasCfop()).toHaveLength(0);
    const itensAntes = JSON.stringify(db.consultar('SELECT cfop_novo, x_prod_novo, cfop_origem FROM itens ORDER BY n_item'));

    expect((await req(`/api/notas/${n1}/conferir`, { method: 'POST', body: '{}' })).status).toBe(200);
    expect(JSON.stringify(db.consultar('SELECT cfop_novo, x_prod_novo, cfop_origem FROM itens ORDER BY n_item'))).toBe(itensAntes);
    expect(regrasCfop().length).toBeGreaterThan(0);
    expect(regrasCfop().every((r) => r.fixada === 0 && r.chave.includes('#'))).toBe(true);
    expect(db.consultar(`SELECT * FROM regras WHERE campo = 'descricao'`)).toHaveLength(0); // descrição conferida não ensina

    const n2 = await subir(empresaId, outraNota(XML, '81'));
    const b = await json(`/api/notas/${n2}`);
    expect(b.itens.map((i: any) => i.cfop_novo)).toEqual(a.itens.map((i: any) => i.cfop_novo));
    expect(b.itens.every((i: any) => i.procedencia.fonte === 'aprendida')).toBe(true);

    // Conferir a segunda: a regra que sugeriu ganha um acerto.
    const origem = String(b.itens[0].cfop_origem).slice('regra:'.length);
    const usos = (db.consultar('SELECT acertos FROM regras WHERE id = ?', origem)[0] as any).acertos;
    await req(`/api/notas/${n2}/conferir`, { method: 'POST', body: JSON.stringify({ itens: [b.itens[0].id] }) });
    expect((db.consultar('SELECT acertos FROM regras WHERE id = ?', origem)[0] as any).acertos).toBe(usos + 1);
    // Conferir de novo o que já está conferido não conta outra vez.
    await req(`/api/notas/${n2}/conferir`, { method: 'POST', body: JSON.stringify({ itens: [b.itens[0].id] }) });
    expect((db.consultar('SELECT acertos FROM regras WHERE id = ?', origem)[0] as any).acertos).toBe(usos + 1);
  });

  it('linha digitada já ensinou: conferir depois não ensina de novo', async () => {
    const n1 = await subir(empresaId, XML);
    const i0 = (await json(`/api/notas/${n1}`)).itens[0];
    await req(`/api/itens/${i0.id}`, { method: 'PATCH', body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor: '1556' }] }) });
    await req(`/api/itens/${i0.id}/desconferir`, { method: 'POST' });
    const antes = JSON.stringify(regrasCfop());
    await req(`/api/notas/${n1}/conferir`, { method: 'POST', body: JSON.stringify({ itens: [i0.id] }) });
    expect(JSON.stringify(regrasCfop())).toBe(antes);
  });

  it('conferir não passa por cima de padrão fixado', async () => {
    const n1 = await subir(empresaId, XML);
    const i0 = (await json(`/api/notas/${n1}`)).itens[0];
    const chave = `83646984003044|${String(i0.c_prod).toUpperCase()}#${i0.cfop_original}`;
    db.consultar(`INSERT INTO regras (id, tenant_id, empresa_id, nivel, chave, campo, valor, criada_em, fixada, ativa)
                  VALUES ('fx','alfa',?,1,?,'cfop','1949','2026-09-22',1,1)`, empresaId, chave);
    await req(`/api/notas/${n1}/conferir`, { method: 'POST', body: '{}' });
    expect((db.consultar(`SELECT valor, fixada FROM regras WHERE id = 'fx'`)[0] as any)).toMatchObject({ valor: '1949', fixada: 1 });
  });

  it('quem não pode editar CFOP confere, mas não ensina', async () => {
    db.consultar(`DELETE FROM papel_permissoes WHERE papel_id = 'papel-admin' AND permissao = 'notas.editar_cfop'`);
    await entrar();
    const n1 = await subir(empresaId, XML);
    const r = await json(`/api/notas/${n1}/conferir`, { method: 'POST', body: '{}' });
    expect(r.conferidos).toBe(3);
    expect(regrasCfop()).toHaveLength(0);
  });
});

describe('23/09: "Resolver" que não saía — conferir resolve, e o ajuste 5949 não vira alarme na compra', () => {
  /* Áudios da Taís, 23/09: maracujá da Italiana com "NCM mudou" — ela conferia e fixava
     e a linha seguia "Resolver"; detergente da OESA numa compra 5102 com "Preço +5950%"
     porque a nota anterior tinha sido um ajuste 5949 de valor simbólico. */
  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;
  let ck = '';
  const req = (c: string, o: RequestInit = {}) =>
    app.fetch(new Request(`http://x${c}`, {
      ...o, headers: { 'content-type': 'application/json', Cookie: ck, ...(o.headers ?? {}) },
    }), ambiente());
  const json = async (c: string, o: RequestInit = {}) => (await req(c, o)).json() as Promise<any>;
  const subir = async (empresaId: string, xml: string) => {
    const fd = new FormData();
    fd.append('arquivos', new File([xml], 'n.xml', { type: 'text/xml' }));
    await app.fetch(new Request(`http://x/api/empresas/${empresaId}/importar`, { method: 'POST', body: fd, headers: { Cookie: ck } }), ambiente());
    return (db.consultar('SELECT id FROM notas WHERE chave = ?', parseNFe(xml).chave)[0] as any).id as string;
  };
  const em = (data: string): [string, string] => ['<dhEmi>2026-08-14T09:31:00-03:00</dhEmi>', `<dhEmi>${data}T09:31:00-03:00</dhEmi>`];
  let empresaId = '';
  beforeEach(async () => {
    const l = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'contadora@alfacontabil.net', senha: 'uma frase de senha longa' }),
    }), ambiente());
    ck = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;
    empresaId = (await json('/api/empresas', {
      method: 'POST', body: JSON.stringify({ cnpj: '11222333000181', razaoSocial: 'ITALIANA', uf: 'SC', perfil: 'revenda' }),
    })).id;
    await subir(empresaId, XML);   // a compra de julho, 5102, R$ 8,50
  });

  it('compra depois de um ajuste 5949 de valor simbólico: nenhum alarme de preço nem de CFOP', async () => {
    await subir(empresaId, outraNota(XML, '61', [
      em('2026-08-15'),
      ['<CFOP>5102</CFOP><uCom>UN</uCom><qCom>10.0000</qCom>\n          <vUnCom>8.5000</vUnCom><vProd>85.00</vProd>',
       '<CFOP>5949</CFOP><uCom>UN</uCom><qCom>10.0000</qCom>\n          <vUnCom>0.1400</vUnCom><vProd>1.40</vProd>'],
    ]));
    const compra = await subir(empresaId, outraNota(XML, '62', [em('2026-08-20')]));
    const i1 = (await json(`/api/notas/${compra}`)).itens.find((i: any) => i.n_item === 1);
    expect(i1.alertas.map((a: any) => a.titulo)).toEqual([]);
    expect(i1.estilo.estado).not.toBe('bloqueado');
  });

  it('NCM mudou: "Resolver" até ela conferir; conferido, sai da conta e o aviso fica como registro', async () => {
    const n = await subir(empresaId, outraNota(XML, '63', [em('2026-08-20'), ['<NCM>18069000</NCM>', '<NCM>17049090</NCM>']]));
    let d = await json(`/api/notas/${n}`);
    let i1 = d.itens.find((i: any) => i.n_item === 1);
    expect(i1.alertas.map((a: any) => a.codigo)).toContain('ncm_mudou');
    expect(i1.estilo.estado).toBe('bloqueado');
    expect(d.resumo.criticos).toBe(1);

    await req(`/api/notas/${n}/conferir`, { method: 'POST', body: '{}' });
    d = await json(`/api/notas/${n}`);
    i1 = d.itens.find((i: any) => i.n_item === 1);
    expect(i1.estilo.estado).toBe('conferido');
    expect(i1.alertas.map((a: any) => a.codigo)).toContain('ncm_mudou');   // continua escrito
    expect(d.resumo.criticos).toBe(0);
    expect(d.resumo.chamada).toContain('Tudo conferido');
  });

  it('primeira vez numa operação nova: um aviso amarelo, uma vez só', async () => {
    const n = await subir(empresaId, outraNota(XML, '64', [em('2026-08-20'), ['<NCM>18069000</NCM><CFOP>5102</CFOP>', '<NCM>18069000</NCM><CFOP>5405</CFOP>']]));
    const i1 = (await json(`/api/notas/${n}`)).itens.find((i: any) => i.n_item === 1);
    expect(i1.alertas.map((a: any) => a.titulo)).toEqual(['Primeira vez em 5405 (antes: 5102)']);
    expect(i1.estilo.estado).toBe('conferir');
    const m = await subir(empresaId, outraNota(XML, '65', [em('2026-08-25'), ['<NCM>18069000</NCM><CFOP>5102</CFOP>', '<NCM>18069000</NCM><CFOP>5405</CFOP>']]));
    const j1 = (await json(`/api/notas/${m}`)).itens.find((i: any) => i.n_item === 1);
    expect(j1.alertas).toEqual([]);
  });
});

describe('23/09: nota cancelada vale zero, e "aplicar na nota toda" numa requisição só', () => {
  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;
  let ck = '';
  const req = (c: string, o: RequestInit = {}) =>
    app.fetch(new Request(`http://x${c}`, {
      ...o, headers: { 'content-type': 'application/json', Cookie: ck, ...(o.headers ?? {}) },
    }), ambiente());
  const json = async (c: string, o: RequestInit = {}) => (await req(c, o)).json() as Promise<any>;
  const post = (c: string, corpo: unknown) => req(c, { method: 'POST', body: JSON.stringify(corpo) });
  const entrar = async () => {
    const l = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'contadora@alfacontabil.net', senha: 'uma frase de senha longa' }),
    }), ambiente());
    ck = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;
  };
  const subir = async (empresaId: string, xml: string) => {
    const fd = new FormData();
    fd.append('arquivos', new File([xml], 'n.xml', { type: 'text/xml' }));
    await app.fetch(new Request(`http://x/api/empresas/${empresaId}/importar`, { method: 'POST', body: fd, headers: { Cookie: ck } }), ambiente());
    return (db.consultar('SELECT id FROM notas WHERE chave = ?', parseNFe(xml).chave)[0] as any).id as string;
  };
  let empresaId = '';
  beforeEach(async () => {
    await entrar();
    empresaId = (await json('/api/empresas', {
      method: 'POST', body: JSON.stringify({ cnpj: '11222333000181', razaoSocial: 'ITALIANA', uf: 'SC', perfil: 'revenda' }),
    })).id;
  });

  it('marcar como cancelada: continua na lista, sai das somas, relatórios e exportação — e dá para desfazer', async () => {
    const a = await subir(empresaId, outraNota(XML, '71'));
    const b = await subir(empresaId, outraNota(XML, '72'));
    await post(`/api/notas/${a}/conferir`, {});
    await post(`/api/notas/${b}/conferir`, {});
    const antes = await json(`/api/empresas/${empresaId}/relatorios/cfop?competencia=2026-08`);
    expect(antes.totais.valorContabil).toBeCloseTo(578, 2);

    expect((await post(`/api/notas/${a}/cancelada`, { cancelada: true })).status).toBe(200);
    const lista = await json(`/api/empresas/${empresaId}/notas`);
    const la = (lista.notas ?? lista).find((n: any) => n.id === a);
    expect(la.cancelada_em).toBeTruthy();
    expect(la.valor_total).toBeCloseTo(289, 2);             // o XML não muda; quem zera é a soma
    const nota = await json(`/api/notas/${a}`);
    expect(nota.totaisCfop.cancelada).toBe(true);

    const cfop = await json(`/api/empresas/${empresaId}/relatorios/cfop?competencia=2026-08`);
    expect(cfop.totais.valorContabil).toBeCloseTo(289, 2);
    expect(cfop.totais.notas).toBe(1);
    expect(cfop.canceladas).toBe(1);
    expect((await json(`/api/empresas/${empresaId}/relatorios/produtos?competencia=2026-08`)).totais.valor).toBeCloseTo(289, 2);
    expect((await json(`/api/empresas/${empresaId}/relatorios/analitico?competencia=2026-08`)).linhas).toHaveLength(3);

    const zip = lerZip(new Uint8Array(await (await req(`/api/empresas/${empresaId}/xml-corrigidos.zip?competencia=2026-08`)).arrayBuffer()));
    expect([...zip.keys()].filter((k) => k.endsWith('-corrigido.xml'))).toHaveLength(1);
    expect([...zip.values()].join('')).toMatch(/cancelada/);

    const trilha = db.consultar(`SELECT valor_depois, origem FROM auditoria WHERE entidade = 'nota' AND campo = 'cancelada'`) as any[];
    expect(trilha).toHaveLength(1);
    expect(trilha[0].origem).toBe('manual');

    await post(`/api/notas/${a}/cancelada`, { cancelada: false });
    expect((await json(`/api/empresas/${empresaId}/relatorios/cfop?competencia=2026-08`)).totais.valorContabil).toBeCloseTo(578, 2);
  });

  it('marcar cancelada exige poder importar', async () => {
    const a = await subir(empresaId, outraNota(XML, '73'));
    db.consultar(`DELETE FROM papel_permissoes WHERE papel_id = 'papel-admin' AND permissao = 'notas.importar'`);
    await entrar();
    expect((await post(`/api/notas/${a}/cancelada`, { cancelada: true })).status).toBe(403);
  });

  it('aplicar CFOP na nota toda: uma requisição, muda, confere, fica na trilha e ensina', async () => {
    const n1 = await subir(empresaId, outraNota(XML, '74'));
    const itens = (await json(`/api/notas/${n1}`)).itens;
    const r = await post(`/api/notas/${n1}/aplicar-cfop`, { cfop: '1949', itens: itens.map((i: any) => i.id) });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ alterados: 3, conferidos: 3 });
    const depois = (await json(`/api/notas/${n1}`)).itens;
    expect(depois.every((i: any) => i.cfop_novo === '1949' && i.revisado === 1 && i.cfop_origem === 'manual')).toBe(true);
    const trilha = db.consultar(`SELECT * FROM auditoria WHERE entidade = 'item_nota' AND campo = 'cfop' AND valor_depois = '1949'`);
    expect(trilha).toHaveLength(3);                          // "como estava" continua funcionando
    const n2 = await subir(empresaId, outraNota(XML, '75'));
    const seguinte = (await json(`/api/notas/${n2}`)).itens;
    expect(seguinte.every((i: any) => i.cfop_novo === '1949' && i.procedencia.fonte === 'aprendida')).toBe(true);
  });

  it('fixar para o fornecedor em lote: padrão do fornecedor fixado', async () => {
    const n1 = await subir(empresaId, outraNota(XML, '76'));
    const itens = (await json(`/api/notas/${n1}`)).itens;
    await post(`/api/notas/${n1}/aplicar-cfop`, { cfop: '1556', itens: itens.map((i: any) => i.id), escopo: 'fornecedor' });
    const r5 = db.consultar(`SELECT * FROM regras WHERE nivel = 5 AND campo = 'cfop' AND ativa = 1`) as any[];
    // Um padrão por operação do fornecedor: a nota tem itens em 5102 e em 5405.
    expect(r5.map((r) => r.chave).sort()).toEqual(['83646984003044#5102', '83646984003044#5405']);
    expect(r5.every((r) => r.valor === '1556' && r.fixada === 1)).toBe(true);
  });

  it('CFOP inválido, lista vazia ou maior que 200 são recusados', async () => {
    const n1 = await subir(empresaId, outraNota(XML, '77'));
    const ids = (await json(`/api/notas/${n1}`)).itens.map((i: any) => i.id);
    expect((await post(`/api/notas/${n1}/aplicar-cfop`, { cfop: '19', itens: ids })).status).toBe(400);
    expect((await post(`/api/notas/${n1}/aplicar-cfop`, { cfop: '1949', itens: [] })).status).toBe(400);
    expect((await post(`/api/notas/${n1}/aplicar-cfop`, { cfop: '1949', itens: Array.from({ length: 201 }, () => ids[0]) })).status).toBe(400);
  });
});

describe('23/09: achar o que foi tratado errado, e XML de outra empresa é recusado', () => {
  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;
  let ck = '';
  const req = (c: string, o: RequestInit = {}) =>
    app.fetch(new Request(`http://x${c}`, {
      ...o, headers: { 'content-type': 'application/json', Cookie: ck, ...(o.headers ?? {}) },
    }), ambiente());
  const json = async (c: string, o: RequestInit = {}) => (await req(c, o)).json() as Promise<any>;
  const entrar = async () => {
    const l = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'contadora@alfacontabil.net', senha: 'uma frase de senha longa' }),
    }), ambiente());
    ck = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;
  };
  const subir = async (empresaId: string, xml: string, nome = 'n.xml') => {
    const fd = new FormData();
    fd.append('arquivos', new File([xml], nome, { type: 'text/xml' }));
    const r = await app.fetch(new Request(`http://x/api/empresas/${empresaId}/importar`, { method: 'POST', body: fd, headers: { Cookie: ck } }), ambiente());
    return (await r.json()) as any;
  };
  const criar = async (cnpj: string, nome: string) => (await json('/api/empresas', {
    method: 'POST', body: JSON.stringify({ cnpj, razaoSocial: nome, uf: 'SC', perfil: 'revenda' }),
  })).id as string;
  let empresaId = '';
  beforeEach(async () => {
    await entrar();
    empresaId = await criar('11222333000181', 'ITALIANA');
  });

  it('procurar "energético" acha o item em qualquer nota, com ou sem acento, e diz qual nota é', async () => {
    await subir(empresaId, outraNota(XML, '81'));
    await subir(empresaId, outraNota(XML, '82', [['<nNF>504782</nNF>', '<nNF>504782</nNF>']]));
    db.consultar(`UPDATE itens SET x_prod_novo = 'ENERGÉTICO LATA 473ML' WHERE n_item = 2 AND nota_id = (SELECT id FROM notas WHERE chave LIKE '%82')`);
    for (const q of ['energético', 'energetico', 'ENERGETICO']) {
      const r = await json(`/api/empresas/${empresaId}/busca-itens?q=${encodeURIComponent(q)}`);
      expect(r.itens, q).toHaveLength(1);
      expect(r.itens[0]).toMatchObject({ numero: '504782', n_item: 2, emit_nome: 'A. ANGELONI & CIA LTDA' });
      expect(r.itens[0].nota_id).toBeTruthy();
      expect(r.itens[0].item_id).toBeTruthy();
    }
    // Pela descrição do fornecedor e pelo código, nas duas notas.
    expect((await json(`/api/empresas/${empresaId}/busca-itens?q=refrig`)).itens).toHaveLength(2);
    expect((await json(`/api/empresas/${empresaId}/busca-itens?q=7893`)).itens).toHaveLength(2);
    // "%" e "_" são letras, não curinga.
    expect((await json(`/api/empresas/${empresaId}/busca-itens?q=%25%25`)).itens).toHaveLength(0);
    expect((await req(`/api/empresas/${empresaId}/busca-itens?q=e`)).status).toBe(400);
  });

  it('24/09: acha pelo nome do fornecedor, pelo CNPJ, pelo valor e por pedaços soltos', async () => {
    const n1 = (await subir(empresaId, outraNota(XML, '91'))).arquivos?.[0];
    await subir(empresaId, outraNota(XML, '92', [['<nNF>504792</nNF>', '<nNF>504792</nNF>']]));
    void n1;
    const busca = async (q: string) => (await json(`/api/empresas/${empresaId}/busca-itens?q=${encodeURIComponent(q)}`)) as any;
    // Nome do fornecedor, inteiro ou pedaço, com ou sem acento/maiúscula: todos os itens das duas notas.
    for (const q of ['angeloni', 'ANGEL', 'Angeloni cia']) expect((await busca(q)).itens, q).toHaveLength(6);
    // CNPJ do fornecedor com ou sem pontuação.
    expect((await busca('83646984003044')).itens).toHaveLength(6);
    expect((await busca('83.646.984/0030-44')).itens).toHaveLength(6);
    // Valor da nota (289,00) em vários jeitos de digitar: os itens das duas notas.
    for (const q of ['289', '289,00', 'R$ 289,00', 'R$289,00', '289.00']) expect((await busca(q)).itens, q).toHaveLength(6);
    // Valor do item.
    const v = await busca('38,40');
    expect(v.itens).toHaveLength(2);
    expect(v.itens.every((i: any) => i.n_item === 3)).toBe(true);
    // Valor com milhar, só numa nota.
    db.consultar(`UPDATE notas SET valor_total = 1234.56 WHERE chave LIKE '%92'`);
    for (const q of ['1.234,56', '1234,56']) {
      const r = await busca(q);
      expect(r.itens, q).toHaveLength(3);
      expect(r.itens.every((i: any) => i.numero === '504792'), q).toBe(true);
    }
    // Palavras soltas: todas precisam bater (em qualquer coluna).
    expect((await busca('refrig angeloni')).itens).toHaveLength(2);
    expect((await busca('refrig 504792')).itens).toHaveLength(1);
    expect((await busca('refrig rescaroli')).itens).toHaveLength(0);
    // Seis palavras não estouram o limite de parâmetros do D1.
    expect((await req(`/api/empresas/${empresaId}/busca-itens?q=${encodeURIComponent('1.234,56 83646984 angeloni refrig 289 cia')}`)).status).toBe(200);
  });

  it('24/09: nada na empresa escolhida → diz em qual outra empresa tem', async () => {
    const sailor = await criar('51714504000104', 'THE SAILOR LTDA');
    const daSailor = outraNota(XML, '93', [['<dest><CNPJ>11222333000181</CNPJ>', '<dest><CNPJ>51714504000104</CNPJ>']]);
    expect((await subir(sailor, daSailor)).importadas).toBe(1);
    const r = await json(`/api/empresas/${empresaId}/busca-itens?q=refrig`);
    expect(r.itens).toHaveLength(0);
    expect(r.outras).toEqual([{ empresaId: sailor, razaoSocial: 'THE SAILOR LTDA', itens: 1 }]);
    // Achou aqui: não procura nas outras.
    const aqui = await json(`/api/empresas/${sailor}/busca-itens?q=refrig`);
    expect(aqui.itens).toHaveLength(1);
    expect(aqui.outras).toEqual([]);
    // Nem aqui nem lá.
    expect((await json(`/api/empresas/${empresaId}/busca-itens?q=rescaroli`)).outras).toEqual([]);
  });

  it('relatório por produto: clicar no produto lista as notas dele', async () => {
    await subir(empresaId, outraNota(XML, '83'));
    await subir(empresaId, outraNota(XML, '84'));
    const rel = await json(`/api/empresas/${empresaId}/relatorios/produtos?competencia=2026-08`);
    const refri = rel.linhas.find((l: any) => /REFRIG/.test(l.descricao));
    const q = new URLSearchParams({ produto: refri.descricao, unidade: refri.unidade, competencia: '2026-08' });
    const r = await json(`/api/empresas/${empresaId}/busca-itens?${q}`);
    expect(r.itens).toHaveLength(refri.itens);
    expect(new Set(r.itens.map((i: any) => i.nota_id)).size).toBe(refri.notas);
  });

  it('últimas alterações: a mudança de CFOP mais recente primeiro, com a nota; conferir não entra', async () => {
    await subir(empresaId, outraNota(XML, '85'));
    const nota = (db.consultar(`SELECT id FROM notas WHERE chave LIKE '%85'`)[0] as any).id;
    const itens = (await json(`/api/notas/${nota}`)).itens;
    await req(`/api/itens/${itens[1].id}`, { method: 'PATCH', body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor: '1556' }] }) });
    await req(`/api/notas/${nota}/conferir`, { method: 'POST', body: '{}' });
    const r = await json(`/api/empresas/${empresaId}/ultimas-alteracoes`);
    expect(r.alteracoes[0]).toMatchObject({ campo: 'cfop', valor_depois: '1556', nota_id: nota, item_id: itens[1].id, numero: '504785' });
    expect(r.alteracoes.every((a: any) => a.campo !== 'conferido')).toBe(true);
    db.consultar(`DELETE FROM papel_permissoes WHERE papel_id = 'papel-admin' AND permissao = 'auditoria.visualizar'`);
    await entrar();
    expect((await req(`/api/empresas/${empresaId}/ultimas-alteracoes`)).status).toBe(403);
  });

  it('XML de outra empresa é recusado, e a mensagem diz de qual empresa ele é', async () => {
    const sailor = await criar('51714504000104', 'THE SAILOR LTDA');
    const daSailor = outraNota(XML, '86', [['<dest><CNPJ>11222333000181</CNPJ>', '<dest><CNPJ>51714504000104</CNPJ>']]);
    const r = await subir(empresaId, daSailor, 'sailor.xml');
    expect(r.importadas).toBe(0);
    expect(r.recusadas).toBe(1);
    expect(r.arquivos[0].motivo).toMatch(/não é desta empresa/);
    expect(r.arquivos[0].motivo).toMatch(/THE SAILOR LTDA/);
    // A tela usa isto para avisar em destaque (01/10).
    expect(r.arquivos[0].outraEmpresa).toEqual({ cnpj: '51714504000104', nome: expect.anything(), cadastrada: 'THE SAILOR LTDA' });
    expect(db.consultar('SELECT * FROM notas')).toHaveLength(0);
    // Na empresa certa, entra.
    expect((await subir(sailor, daSailor)).importadas).toBe(1);
    // CNPJ que ninguém tem: recusa, dizendo para conferir o arquivo.
    const deNinguem = outraNota(XML, '87', [['<dest><CNPJ>11222333000181</CNPJ>', '<dest><CNPJ>99888777000166</CNPJ>']]);
    const ninguem = (await subir(empresaId, deNinguem)).arquivos[0];
    expect(ninguem.motivo).toMatch(/Nenhuma empresa cadastrada/);
    expect(ninguem.outraEmpresa).toMatchObject({ cnpj: '99888777000166', cadastrada: null });
  });

  it('nota de entrada emitida pela própria empresa (ela é a emitente) continua entrando', async () => {
    const propria = outraNota(XML, '88', [
      ['<emit><CNPJ>83646984003044</CNPJ>', '<emit><CNPJ>11222333000181</CNPJ>'],
      ['<dest><CNPJ>11222333000181</CNPJ>', '<dest><CNPJ>83646984003044</CNPJ>'],
    ]);
    expect((await subir(empresaId, propria)).importadas).toBe(1);
  });
});

describe('"quero ver como que tava" — a trilha do item', () => {
  /* Último pedido da contadora no primeiro uso real, e o único que faltava.
     Até aqui o `desfazer` da linha só tirava a marca de conferido — o VALOR
     ficava onde ela deixou, e não havia como saber o que havia antes.

     A trilha é gravada desde o primeiro dia, com valor_antes e valor_depois.
     Não havia como ler: `auditoria.visualizar` podia ser concedida e não levava
     a lugar nenhum. É também compromisso de contrato. */

  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;

  const SENHA = 'uma frase de senha longa';
  let ck = '';
  const req = (c: string, o: RequestInit = {}, cookie = ck) =>
    app.fetch(new Request(`http://x${c}`, {
      ...o, headers: { 'content-type': 'application/json', Cookie: cookie, ...(o.headers ?? {}) },
    }), ambiente());

  const subir = async (empresaId: string, xml = XML) => {
    const fd = new FormData();
    fd.append('arquivos', new File([xml], 'n.xml', { type: 'text/xml' }));
    return app.fetch(new Request(`http://x/api/empresas/${empresaId}/importar`, {
      method: 'POST', body: fd, headers: { Cookie: ck },
    }), ambiente());
  };

  beforeEach(async () => {
    const l = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'contadora@alfacontabil.net', senha: SENHA }),
    }), ambiente());
    ck = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;
  });

  const prepararItem = async () => {
    const r = await req('/api/empresas', {
      method: 'POST',
      body: JSON.stringify({ cnpj: '11222333000181', razaoSocial: 'MERCADO PILOTO', uf: 'SC', perfil: 'revenda' }),
    });
    const { id: empresaId } = await r.json() as any;
    await subir(empresaId);
    const notaId = db.consultar('SELECT id FROM notas ORDER BY criado_em')[0].id;
    const corpo = await (await req(`/api/notas/${notaId}`)).json() as any;
    return { empresaId, notaId, item: corpo.itens[0] };
  };

  it('mostra o que havia antes, quem mudou e quando', async () => {
    const { item } = await prepararItem();
    const antes = item.cfop_novo;
    expect(antes).toBeTruthy();

    await req(`/api/itens/${item.id}`, {
      method: 'PATCH', body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor: '1403' }] }),
    });

    const trilha = await (await req(`/api/itens/${item.id}/trilha`)).json() as any[];
    const mudanca = trilha.find((e) => e.campo === 'cfop');
    expect(mudanca).toBeDefined();
    expect(mudanca.valor_antes).toBe(antes);
    expect(mudanca.valor_depois).toBe('1403');
    expect(mudanca.usuario_email).toBe('contadora@alfacontabil.net');
    expect(mudanca.quando).toBeTruthy();
  });

  it('e voltar atrás também fica registrado — a trilha nunca é apagada', async () => {
    const { item } = await prepararItem();
    const original = item.cfop_novo;

    await req(`/api/itens/${item.id}`, {
      method: 'PATCH', body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor: '1403' }] }),
    });
    await req(`/api/itens/${item.id}`, {
      method: 'PATCH', body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor: original }] }),
    });

    const trilha = await (await req(`/api/itens/${item.id}/trilha`)).json() as any[];
    const cfops = trilha.filter((e) => e.campo === 'cfop');
    // As DUAS alterações estão lá: a ida e a volta.
    expect(cfops).toHaveLength(2);
    // Mais recente primeiro — é assim que se procura "o que eu fiz ontem".
    expect(cfops[0].valor_depois).toBe(original);
    expect(cfops[1].valor_depois).toBe('1403');
  });

  it('a conferência aparece na trilha, distinta de mudança de valor', async () => {
    const { item } = await prepararItem();
    // Confirmar sem mudar valor: o caso que a contadora perdeu em 14/09.
    await req(`/api/itens/${item.id}`, { method: 'PATCH', body: JSON.stringify({ mudancas: [] }) });

    const trilha = await (await req(`/api/itens/${item.id}/trilha`)).json() as any[];
    expect(trilha.find((e) => e.campo === 'conferido')).toBeDefined();
  });

  it('sem a permissão, não se lê a trilha de ninguém', async () => {
    const { item } = await prepararItem();

    const papel = await req('/api/papeis', {
      method: 'POST',
      body: JSON.stringify({
        nome: 'Sem trilha',
        permissoes: ['notas.visualizar', 'empresas.visualizar', 'empresas.todas'],
      }),
    });
    const { id: papelId } = await papel.json() as any;
    const novo = await req('/api/usuarios', {
      method: 'POST',
      body: JSON.stringify({ nome: 'Aux', email: 'semtrilha@alfacontabil.net', papelId }),
    });
    const senhaProvisoria = await senhaPeloLink(ambiente, await novo.json());

    const l = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'semtrilha@alfacontabil.net', senha: senhaProvisoria }),
    }), ambiente());
    const ck2 = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;
    await req('/api/trocar-senha', {
      method: 'POST',
      body: JSON.stringify({ senhaAtual: senhaProvisoria, senhaNova: 'quinta frase longa 3' }),
    }, ck2);
    const l2 = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'semtrilha@alfacontabil.net', senha: 'quinta frase longa 3' }),
    }), ambiente());
    const ck3 = (l2.headers.get('Set-Cookie') ?? '').split(';')[0]!;

    expect((await req(`/api/itens/${item.id}/trilha`, {}, ck3)).status).toBe(403);
  });
});

describe('relatórios por CFOP e por produto — o instrumento da comparação do fim do mês', () => {
  /* Pedido da contadora em 17/09: ela trata no sistema, a colega trata do jeito
     antigo, e no fim do mês batem os dois relatórios. Se o relatório mentir, a
     comparação inteira mente - por isso o teste que importa aqui é o que CRUZA o
     relatório com a soma crua dos itens. */

  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;

  let ck = '';
  let empresaId = '';
  const req = (c: string) =>
    app.fetch(new Request(`http://x${c}`, { headers: { Cookie: ck } }), ambiente());

  beforeEach(async () => {
    const l = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'contadora@alfacontabil.net', senha: 'uma frase de senha longa' }),
    }), ambiente());
    ck = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;

    empresaId = await repo.criarEmpresa({
      cnpj: '11222333000181', razaoSocial: 'RESTAURANTE PILOTO LTDA', uf: 'SC', perfil: 'industrializacao',
    });
    // Julho: a nota original. Agosto: duas notas do mesmo fornecedor, mesmos produtos.
    await importarArquivos(repo, r2 as any, empresaId, [
      { nome: 'jul.xml', conteudo: XML },
      { nome: 'ago1.xml', conteudo: outraNota(XML, '11') },
      { nome: 'ago2.xml', conteudo: outraNota(XML, '22') },
    ]);
    // Ela trata um item de agosto: muda o CFOP e confere.
    db.consultar(`UPDATE itens SET cfop_novo = '1556', revisado = 1
                   WHERE n_item = 1 AND nota_id IN (SELECT id FROM notas WHERE competencia = '2026-08')`);
  });

  it('por CFOP: os totais batem com a soma crua dos itens da competência — nem um centavo, nem um item a mais', async () => {
    const r: any = await (await req(`/api/empresas/${empresaId}/relatorios/cfop?competencia=2026-08`)).json();
    const cru = db.consultar(`SELECT COUNT(*) AS n, SUM(i.valor_total) AS v, SUM(i.revisado) AS c
                                FROM itens i JOIN notas n ON n.id = i.nota_id
                               WHERE n.competencia = '2026-08'`)[0] as any;
    expect(r.totais.itens).toBe(cru.n);
    expect(r.totais.itens).toBe(6);
    expect(r.totais.conferidos).toBe(cru.c);
    expect(r.totais.valor).toBeCloseTo(cru.v, 2);
    expect(r.linhas.reduce((s: number, l: any) => s + l.itens, 0)).toBe(cru.n);

    // "Os CFOPs que eu tratei, como ficou": o 1556 que ela pôs aparece, com natureza.
    const l1556 = r.linhas.find((l: any) => l.cfop === '1556');
    expect(l1556).toMatchObject({ itens: 2, conferidos: 2, natureza: 'Compra de material para uso ou consumo' });
    expect(l1556.origem).toMatch(/^\d{4} \(2\)$/);
  });

  it('julho não vaza para agosto, e o ano soma os dois', async () => {
    const jul: any = await (await req(`/api/empresas/${empresaId}/relatorios/cfop?competencia=2026-07`)).json();
    const ano: any = await (await req(`/api/empresas/${empresaId}/relatorios/cfop?competencia=2026`)).json();
    expect(jul.totais.itens).toBe(3);
    expect(ano.totais.itens).toBe(9);
  });

  it('por produto: a quantidade do mês é a SOMA das notas, e unitário médio × quantidade fecha com o total', async () => {
    const r: any = await (await req(`/api/empresas/${empresaId}/relatorios/produtos?competencia=2026-08`)).json();
    const umaNota = db.consultar(`SELECT i.quantidade AS q, i.valor_total AS v, i.x_prod_original AS d
                                    FROM itens i JOIN notas n ON n.id = i.nota_id
                                   WHERE n.competencia = '2026-08' ORDER BY n.chave, i.n_item LIMIT 3`) as any[];
    expect(r.linhas).toHaveLength(3); // 3 produtos, não 6 linhas: duas notas do mesmo produto viram uma
    for (const item of umaNota) {
      const linha = r.linhas.find((l: any) => l.descricaoOriginal === item.d);
      expect(linha, item.d).toBeTruthy();
      expect(linha.notas).toBe(2);
      expect(linha.quantidade).toBeCloseTo(item.q * 2, 4);
      expect(linha.valor).toBeCloseTo(item.v * 2, 2);
      expect(linha.valorUnitarioMedio * linha.quantidade).toBeCloseTo(linha.valor, 1);
    }
    const cru = db.consultar(`SELECT SUM(i.valor_total) AS v FROM itens i JOIN notas n ON n.id = i.nota_id
                               WHERE n.competencia = '2026-08'`)[0] as any;
    expect(r.totais.valor).toBeCloseTo(cru.v, 2);
  });

  it('a descrição que ela padronizou é a que agrupa — e a original continua visível', async () => {
    db.consultar(`UPDATE itens SET x_prod_novo = 'ALFACE AMERICANA' WHERE n_item = 2`);
    const r: any = await (await req(`/api/empresas/${empresaId}/relatorios/produtos?competencia=2026-08`)).json();
    const l = r.linhas.find((x: any) => x.descricao === 'ALFACE AMERICANA');
    expect(l).toBeTruthy();
    expect(l.descricaoOriginal).not.toBe('ALFACE AMERICANA');
    expect(l.notas).toBe(2);
  });

  it('a planilha sai da mesma conta: abre no Excel brasileiro e fecha com a tela', async () => {
    const resp = await req(`/api/empresas/${empresaId}/relatorios/cfop?competencia=2026-08&formato=csv`);
    expect(resp.headers.get('content-type')).toMatch(/text\/csv/);
    expect(resp.headers.get('content-disposition')).toMatch(/relatorio-cfop-11222333000181-2026-08\.csv/);
    const bytes = new Uint8Array(await resp.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]); // BOM: sem ele o Excel quebra os acentos
    const texto = new TextDecoder().decode(bytes);
    const linhas = texto.trim().split('\r\n');
    expect(linhas[0]).toContain('CFOP de entrada;Natureza;Notas;Itens;Itens conferidos;Valor contábil');
    const tela: any = await (await req(`/api/empresas/${empresaId}/relatorios/cfop?competencia=2026-08`)).json();
    const br = (v: number) => v.toFixed(2).replace('.', ',');
    const t = tela.totais;
    expect(linhas.at(-1)).toBe(`TOTAL;;${t.notas};6;2;${br(t.valorContabil)};${br(t.baseIcms)};${br(t.icms)};${br(t.outras)};${br(t.st)};${br(t.ipi)};${br(t.valor)};`);
  });

  it('descrição de fornecedor que começa com "=" não vira fórmula na planilha', async () => {
    db.consultar(`UPDATE itens SET x_prod_novo = '=HYPERLINK("http://x")' WHERE n_item = 3`);
    const texto = await (await req(`/api/empresas/${empresaId}/relatorios/produtos?competencia=2026-08&formato=csv`)).text();
    expect(texto).toContain(`"'=HYPERLINK(""http://x"")"`);
  });

  it('por fornecedor (16/10, pedido da Taís): cada produto do fornecedor, separado pelo CFOP que veio, com o CFOP de entrada ao lado', async () => {
    const url = `/api/empresas/${empresaId}/relatorios/fornecedores?competencia=2026-08`;
    const r0: any = await (await req(url)).json();
    const cru = db.consultar(`SELECT COUNT(*) AS n, SUM(i.valor_total) AS v, COUNT(DISTINCT n.emit_cnpj) AS f
                                FROM itens i JOIN notas n ON n.id = i.nota_id WHERE n.competencia = '2026-08'`)[0] as any;
    expect(r0.totais.itens).toBe(cru.n);
    expect(r0.totais.valor).toBeCloseTo(cru.v, 2);
    expect(r0.totais.fornecedores).toBe(cru.f);
    expect(r0.linhas).toHaveLength(3); // o mesmo fornecedor, 3 produtos, em 2 notas cada
    const l1 = r0.linhas.find((l: any) => l.entradas.some((e: any) => e.cfop === '1556'));
    expect(l1).toMatchObject({ itens: 2, notas: 2, entradasDiferentes: false, entradas: [{ cfop: '1556', itens: 2 }] });

    // Uma das notas trouxe o produto 2 em 5949: vira outra linha, em destaque.
    const [a] = db.consultar(`SELECT i.id FROM itens i JOIN notas n ON n.id = i.nota_id
                               WHERE n.competencia = '2026-08' AND i.n_item = 2 ORDER BY n.numero`) as any[];
    db.consultar(`UPDATE itens SET cfop_original = '5949' WHERE id = '${a.id}'`);
    // E o produto 3 ficou com CFOPs de entrada diferentes na mesma operação.
    const [c3, d3] = db.consultar(`SELECT i.id FROM itens i JOIN notas n ON n.id = i.nota_id
                                    WHERE n.competencia = '2026-08' AND i.n_item = 3 ORDER BY n.numero`) as any[];
    db.consultar(`UPDATE itens SET cfop_novo = '1102' WHERE id = '${c3.id}'`);
    db.consultar(`UPDATE itens SET cfop_novo = '1403' WHERE id = '${d3.id}'`);
    const r: any = await (await req(url)).json();
    expect(r.linhas).toHaveLength(4);
    expect(r.linhas.reduce((s: number, l: any) => s + l.itens, 0)).toBe(cru.n);
    const veio5949 = r.linhas.find((l: any) => l.cfopVeio === '5949');
    expect(veio5949).toMatchObject({ itens: 1, cfopVeioIncomum: true });
    expect(r.linhas.filter((l: any) => l.entradasDiferentes)).toHaveLength(1);
    expect(r.linhas.find((l: any) => l.entradasDiferentes).entradas).toEqual([{ cfop: '1102', itens: 1 }, { cfop: '1403', itens: 1 }]);

    // Clicar na linha lista só os itens daquele produto, daquele fornecedor, naquele CFOP que veio.
    const q = new URLSearchParams({ produto: veio5949.descricao, unidade: veio5949.unidade, competencia: '2026-08', cnpj: veio5949.cnpj, saida: '5949' });
    const achados: any = await (await req(`/api/empresas/${empresaId}/busca-itens?${q}`)).json();
    expect(achados.itens.map((i: any) => i.item_id)).toEqual([a.id]);
    expect((await req(`/api/empresas/${empresaId}/busca-itens?produto=x&cnpj=abc`)).status).toBe(400);

    // A planilha sai da mesma conta.
    const texto = await (await req(`${url}&formato=csv`)).text();
    const linhas = texto.trim().split('\r\n');
    expect(linhas[0]).toContain('Fornecedor;CNPJ;Produto;Unidade;Quantidade;Valor total;CFOP que veio;CFOP de entrada');
    expect(linhas).toHaveLength(1 + 4 + 1);
    expect(linhas.at(-1)).toContain(`;${r.totais.valor.toFixed(2).replace('.', ',')};`);
    expect(texto).toContain('1102 (1), 1403 (1)');
  });

  it('outra empresa não aparece, e competência malformada é recusada', async () => {
    const outra = await repo.criarEmpresa({ cnpj: '99888777000166', razaoSocial: 'OUTRA', uf: 'SC', perfil: 'revenda' });
    const r: any = await (await req(`/api/empresas/${outra}/relatorios/cfop?competencia=2026-08`)).json();
    expect(r.totais.itens).toBe(0);
    expect((await req(`/api/empresas/${empresaId}/relatorios/cfop?competencia=agosto`)).status).toBe(400);
    expect((await req(`/api/empresas/${empresaId}/relatorios/outro`)).status).toBe(404);
    expect((await app.fetch(new Request(`http://x/api/empresas/${empresaId}/relatorios/cfop`), ambiente())).status).toBe(401);
  });
});

describe('nota original: o XML do fornecedor, legível, cruzado com o que o app mostra', () => {
  /* Pedido do Mateus em 17/09: abrir o original numa visão fácil e comparar com o
     que o app traz. A leitura vem do ARQUIVO guardado, nunca do banco - senão
     estaríamos comparando o banco com ele mesmo. */

  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;

  let ck = '';
  let notaId = '';
  const req = (c: string, cookie = ck) =>
    app.fetch(new Request(`http://x${c}`, { headers: { Cookie: cookie } }), ambiente());

  beforeEach(async () => {
    const l = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'contadora@alfacontabil.net', senha: 'uma frase de senha longa' }),
    }), ambiente());
    ck = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;
    const empresaId = await repo.criarEmpresa({
      cnpj: '11222333000181', razaoSocial: 'RESTAURANTE PILOTO LTDA', uf: 'SC', perfil: 'industrializacao',
    });
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'n.xml', conteudo: XML }]);
    notaId = (db.consultar('SELECT id FROM notas')[0] as any).id;
  });

  it('nota recém-importada: tudo que o app guarda confere com o XML', async () => {
    const r: any = await (await req(`/api/notas/${notaId}/original`)).json();
    const lida = parseNFe(XML);
    expect(r.divergencias).toBe(0);
    expect(r.itens).toHaveLength(lida.itens.length);
    expect(r.nota.chave).toBe(CHAVE_ORIGINAL);
    expect(r.nota.emit.nome).toBeTruthy();
    expect(r.nota.totais.vNF).toBeCloseTo(lida.vNF!, 2);
    for (const i of r.itens) {
      expect(i.divergencias).toEqual([]);
      expect(i.app).toBeTruthy();
    }
  });

  it('o que a contadora decidiu aparece AO LADO, não como divergência', async () => {
    db.consultar(`UPDATE itens SET cfop_novo = '1556', x_prod_novo = 'DETERGENTE NEUTRO', revisado = 1 WHERE n_item = 3`);
    const r: any = await (await req(`/api/notas/${notaId}/original`)).json();
    const i3 = r.itens.find((i: any) => i.nItem === 3);
    expect(r.divergencias).toBe(0);
    expect(i3.app).toMatchObject({ cfopEntrada: '1556', descricao: 'DETERGENTE NEUTRO', revisado: true });
    expect(i3.descricaoAlterada).toBe(true);
    expect(i3.xProd).not.toBe('DETERGENTE NEUTRO'); // o XML continua dizendo o que o fornecedor escreveu
  });

  it('se o banco divergir do XML, a tela fica sabendo: campo, valor no XML e valor no app', async () => {
    db.consultar(`UPDATE itens SET quantidade = 999, ncm = '00000000' WHERE n_item = 1`);
    db.consultar(`DELETE FROM itens WHERE n_item = 2`);
    const r: any = await (await req(`/api/notas/${notaId}/original`)).json();
    const i1 = r.itens.find((i: any) => i.nItem === 1);
    expect(i1.divergencias.map((d: any) => d.campo).sort()).toEqual(['NCM', 'quantidade']);
    expect(i1.divergencias.find((d: any) => d.campo === 'quantidade').noApp).toBe('999');
    expect(r.itens.find((i: any) => i.nItem === 2).app).toBeNull();
    expect(r.divergencias).toBe(3);
  });

  it('baixar devolve o arquivo byte a byte como o fornecedor assinou', async () => {
    const resp = await req(`/api/notas/${notaId}/original?formato=xml`);
    expect(resp.headers.get('content-disposition')).toContain(`${CHAVE_ORIGINAL}-original.xml`);
    expect(await resp.text()).toBe(XML);
  });

  it('ler a nota original não altera nada e exige sessão', async () => {
    const antes = JSON.stringify(db.consultar('SELECT * FROM itens ORDER BY n_item'));
    const trilha = db.consultar('SELECT COUNT(*) AS n FROM auditoria')[0] as any;
    await req(`/api/notas/${notaId}/original`);
    expect(JSON.stringify(db.consultar('SELECT * FROM itens ORDER BY n_item'))).toBe(antes);
    expect((db.consultar('SELECT COUNT(*) AS n FROM auditoria')[0] as any).n).toBe(trilha.n);
    expect((await req(`/api/notas/${notaId}/original`, '')).status).toBe(401);
    expect((await req(`/api/notas/nao-existe/original`)).status).toBe(404);
  });
});

describe('XML corrigido: a página deixa de ser beco — prévia real e exportação em lote', () => {
  /* Relato do Mateus em 17/09: "não está aparecendo nenhum". Pelo menu a página
     abria vazia, a prévia era um resumo montado na tela, e não havia como baixar a
     competência inteira. */

  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;

  let ck = '';
  let empresaId = '';
  const req = (c: string, cookie = ck) =>
    app.fetch(new Request(`http://x${c}`, { headers: { Cookie: cookie } }), ambiente());


  beforeEach(async () => {
    const l = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'contadora@alfacontabil.net', senha: 'uma frase de senha longa' }),
    }), ambiente());
    ck = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;
    empresaId = await repo.criarEmpresa({
      cnpj: '11222333000181', razaoSocial: 'RESTAURANTE PILOTO LTDA', uf: 'SC', perfil: 'industrializacao',
    });
    await importarArquivos(repo, r2 as any, empresaId, [
      { nome: 'a.xml', conteudo: outraNota(XML, '11') },
      { nome: 'b.xml', conteudo: outraNota(XML, '22') },
    ]);
    // A nota ...11 ela tratou inteira (e mudou um CFOP e uma descrição); a ...22 ficou pela metade.
    const [n11, n22] = db.consultar('SELECT id FROM notas ORDER BY chave') as any[];
    db.consultar(`UPDATE itens SET revisado = 1 WHERE nota_id = '${n11.id}'`);
    db.consultar(`UPDATE itens SET cfop_novo = '1556', x_prod_novo = 'DETERGENTE NEUTRO' WHERE nota_id = '${n11.id}' AND n_item = 3`);
    db.consultar(`UPDATE itens SET revisado = 1 WHERE nota_id = '${n22.id}' AND n_item = 1`);
  });

  it('a prévia é o arquivo de verdade: o mesmo XML que o download entrega, com a lista do que mudou', async () => {
    const n11 = (db.consultar('SELECT id FROM notas ORDER BY chave')[0] as any).id;
    const previa: any = await (await req(`/api/notas/${n11}/xml-corrigido/previa`)).json();
    const baixado = await (await req(`/api/notas/${n11}/xml-corrigido`)).text();
    expect(previa.xml).toBe(baixado);
    expect(previa.exportavel).toBe(true);
    expect(previa.conferidos).toBe(3);
    const i3 = previa.alteracoes.filter((a: any) => a.nItem === 3);
    expect(i3.find((a: any) => a.campo === 'CFOP')).toMatchObject({ depois: '1556' });
    expect(i3.find((a: any) => a.campo === 'xProd')).toMatchObject({ depois: 'DETERGENTE NEUTRO' });
    expect(previa.xml).toContain('<xProd>DETERGENTE NEUTRO</xProd>');
    expect(previa.invariantes.every((i: any) => i.ok)).toBe(true);
  });

  it('ver a prévia não conta como exportação: nada entra na trilha', async () => {
    const n11 = (db.consultar('SELECT id FROM notas ORDER BY chave')[0] as any).id;
    const antes = (db.consultar('SELECT COUNT(*) AS n FROM auditoria')[0] as any).n;
    await req(`/api/notas/${n11}/xml-corrigido/previa`);
    expect((db.consultar('SELECT COUNT(*) AS n FROM auditoria')[0] as any).n).toBe(antes);
  });

  it('a lista diz a situação de cada nota: conferidos e itens sem CFOP', async () => {
    db.consultar(`UPDATE itens SET cfop_novo = NULL WHERE n_item = 2 AND nota_id IN (SELECT id FROM notas WHERE chave LIKE '%22')`);
    const notas: any[] = await (await req(`/api/empresas/${empresaId}/notas?competencia=2026-08`)).json() as any;
    const n22 = notas.find((n) => String(n.chave).endsWith('22'));
    const n11 = notas.find((n) => String(n.chave).endsWith('11'));
    expect(n22.itens_sem_cfop).toBe(1);
    expect(n11.itens_sem_cfop).toBe(0);
    expect(n11.itens_revisados).toBe(n11.total_itens);
  });

  it('o zip leva SÓ a nota 100% conferida; a outra fica de fora, com motivo, no LEIA-ME — e fica na trilha', async () => {
    const resp = await req(`/api/empresas/${empresaId}/xml-corrigidos.zip?competencia=2026-08`);
    expect(resp.status).toBe(200);
    expect(resp.headers.get('content-disposition')).toContain('xml-corrigidos-11222333000181-2026-08.zip');
    const arquivos = lerZip(new Uint8Array(await resp.arrayBuffer()));

    const nomes = [...arquivos.keys()].sort();
    expect(nomes).toHaveLength(2); // uma nota + LEIA-ME
    const xmlNome = nomes.find((n) => n.endsWith('-corrigido.xml'))!;
    expect(xmlNome.slice(0, 44).endsWith('11')).toBe(true);

    // O que está no zip é byte a byte o que o download individual entrega.
    const n11 = (db.consultar('SELECT id FROM notas ORDER BY chave')[0] as any).id;
    expect(arquivos.get(xmlNome)).toBe(await (await req(`/api/notas/${n11}/xml-corrigido`)).text());

    const leia = arquivos.get('LEIA-ME.txt')!;
    expect(leia).toMatch(/NESTE ARQUIVO: 1 nota/);
    expect(leia).toMatch(/FICARAM DE FORA: 1 nota/);
    expect(leia).toMatch(/1 de 3 itens conferidos/);

    const trilha = db.consultar(`SELECT valor_depois FROM auditoria WHERE acao = 'exportar' AND entidade = 'empresa'`) as any[];
    expect(trilha).toHaveLength(1);
    expect(trilha[0].valor_depois).toMatch(/2026-08 · 1 nota\(s\), 1 de fora/);
  });

  it('sem nenhuma nota 100% conferida o zip não sai vazio: recusa e diz por quê', async () => {
    db.consultar('UPDATE itens SET revisado = 0');
    const resp = await req(`/api/empresas/${empresaId}/xml-corrigidos.zip?competencia=2026-08`);
    expect(resp.status).toBe(422);
    const corpo: any = await resp.json();
    expect(corpo.erro).toMatch(/100% conferida/);
    expect(corpo.falhas).toHaveLength(2);
  });

  it('exige competência, sessão e permissão de exportar', async () => {
    expect((await req(`/api/empresas/${empresaId}/xml-corrigidos.zip`)).status).toBe(400);
    expect((await req(`/api/empresas/${empresaId}/xml-corrigidos.zip?competencia=2026-08`, '')).status).toBe(401);
  });
});

describe('importações: os lotes de 20 de um mesmo envio viram UMA importação', () => {
  /* "Veio uns 70 XML de uma vez. Seria interessante agrupar." A tela manda os
     arquivos em lotes de 20 com um id de envio; a lista precisa devolver o envio
     inteiro, com o resultado por arquivo — inclusive o aviso de evento. */

  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;

  let ck = '';
  let empresaId = '';
  const req = (c: string) =>
    app.fetch(new Request(`http://x${c}`, { headers: { Cookie: ck } }), ambiente());
  const subir = (arquivos: [string, string][], envio?: string) => {
    const fd = new FormData();
    for (const [nome, xml] of arquivos) fd.append('arquivos', new File([xml], nome, { type: 'text/xml' }));
    if (envio) fd.append('envio', envio);
    return app.fetch(new Request(`http://x/api/empresas/${empresaId}/importar`, {
      method: 'POST', body: fd, headers: { Cookie: ck },
    }), ambiente());
  };

  beforeEach(async () => {
    const l = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'contadora@alfacontabil.net', senha: 'uma frase de senha longa' }),
    }), ambiente());
    ck = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;
    empresaId = await repo.criarEmpresa({
      cnpj: '11222333000181', razaoSocial: 'RESTAURANTE PILOTO LTDA', uf: 'SC', perfil: 'industrializacao',
    });
  });

  it('dois lotes com o mesmo envio aparecem como uma importação só, somando os resultados e guardando o evento', async () => {
    const envio = 'envio-teste-0001';
    await subir([['a.xml', outraNota(XML, '11')], ['b.xml', outraNota(XML, '22')]], envio);
    await subir([['c.xml', outraNota(XML, '33')], ['NFe_Evento.xml', EVENTO], ['b.xml', outraNota(XML, '22')]], envio);
    // Um envio antigo, separado.
    await subir([['d.xml', outraNota(XML, '44')]]);

    const lista: any[] = await (await req(`/api/empresas/${empresaId}/importacoes`)).json() as any;
    expect(lista).toHaveLength(2);
    const grande = lista.find((i) => i.id === envio);
    expect(grande).toMatchObject({ arquivos: 5, importadas: 3, duplicadas: 1, eventos: 1, recusadas: 0, notas: 3 });
    expect(grande.lotes).toHaveLength(2);
    expect(grande.resultados.find((r: any) => r.status === 'evento').motivo).toMatch(/CANCELAMENTO/);
    // As notas sabem de qual lote vieram, e os lotes pertencem ao envio.
    const notas: any[] = await (await req(`/api/empresas/${empresaId}/notas`)).json() as any;
    expect(notas.filter((n) => grande.lotes.includes(n.lote_id))).toHaveLength(3);
  });

  it('envio inválido é ignorado, não recusado', async () => {
    const r = await subir([['a.xml', outraNota(XML, '11')]], 'x');
    expect(r.status).toBe(200);
    const lista: any[] = await (await req(`/api/empresas/${empresaId}/importacoes`)).json() as any;
    expect(lista).toHaveLength(1);
    expect(lista[0].id).not.toBe('x');
  });
});


describe('o mesmo produto em 5102 e em nota de ajuste 5949 — cada um aprende o seu CFOP', () => {
  /* Áudios da Taís, 22/09: "o mesmo pudim que veio 5102, esse fornecedor fez um
     ajuste e emitiu outra nota no 5949 (...) cada um tem que entrar de uma maneira
     (...) ele não poderia aprender a ser 1949 esse produto sempre."
     Caso real: The Sailor, NF 2987604 da OESA. */

  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;

  let ck = '';
  let empresaId = '';
  const req = (c: string, o: RequestInit = {}) =>
    app.fetch(new Request(`http://x${c}`, {
      ...o, headers: { 'content-type': 'application/json', Cookie: ck, ...(o.headers ?? {}) },
    }), ambiente());

  /** Nota do mesmo fornecedor, mesmos produtos, com outro CFOP de saída em todos os itens. */
  const comCfop = (sufixo: string, cfop: string) =>
    outraNota(XML, sufixo).replace(/<CFOP>\d{4}<\/CFOP>/g, `<CFOP>${cfop}</CFOP>`);

  const itensDa = (sufixo: string) =>
    db.consultar(`SELECT i.* FROM itens i JOIN notas n ON n.id = i.nota_id WHERE n.chave LIKE '%${sufixo}' ORDER BY i.n_item`) as any[];

  // 17/11: mudar o CFOP de um produto que já tem nota conferida com outro pede uma escolha.
  // Estes cenários são de antes da trava e contam a história "ela mudou de ideia e a nota
  // antiga ficou": por isso mandam sempre `manter` (as anteriores ficam como estão). Sem
  // divergência, o servidor ignora o campo. A trava em si é testada mais abaixo.
  const corrigir = async (itemId: string, cfop: string) =>
    req(`/api/itens/${itemId}`, { method: 'PATCH', body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor: cfop }], anteriores: 'manter' }) });

  beforeEach(async () => {
    const l = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'contadora@alfacontabil.net', senha: 'uma frase de senha longa' }),
    }), ambiente());
    ck = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;
    empresaId = await repo.criarEmpresa({
      cnpj: '11222333000181', razaoSocial: 'THE SAILOR TESTE', uf: 'SC', perfil: 'revenda',
    });
  });

  it('ensinar 1949 na nota de ajuste NÃO muda o que o produto recebe na próxima compra em 5102', async () => {
    // 1) compra normal em 5102: ela ensina 1101
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'compra.xml', conteudo: comCfop('11', '5102') }]);
    for (const i of itensDa('11')) await corrigir(i.id, '1101');

    // 2) nota de ajuste em 5949 com os mesmos produtos: ela ensina 1949
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'ajuste.xml', conteudo: comCfop('22', '5949') }]);
    for (const i of itensDa('22')) await corrigir(i.id, '1949');

    // 3) nova compra em 5102: tem de vir 1101, pela regra — não 1949
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'compra2.xml', conteudo: comCfop('33', '5102') }]);
    for (const i of itensDa('33')) {
      expect(i.cfop_novo, `item ${i.n_item} em 5102`).toBe('1101');
      expect(String(i.cfop_origem)).toMatch(/^regra:/);
    }

    // 4) novo ajuste em 5949: tem de vir 1949
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'ajuste2.xml', conteudo: comCfop('44', '5949') }]);
    for (const i of itensDa('44')) expect(i.cfop_novo, `item ${i.n_item} em 5949`).toBe('1949');
  });

  it('outro fornecedor, mesmo NCM, em 5102: a regra de NCM aprendida no ajuste não contamina', async () => {
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'ajuste.xml', conteudo: comCfop('22', '5949') }]);
    for (const i of itensDa('22')) await corrigir(i.id, '1949');

    // Mesmo NCM, OUTRO fornecedor, produto nunca visto, em 5102.
    const outroForn = comCfop('55', '5102')
      .replaceAll('83646984003044', '99888777000166')
      .replace(/<cProd>[^<]+<\/cProd>/g, (m, off) => `<cProd>NOVO${off}</cProd>`)
      .replace(/<cEAN>[^<]+<\/cEAN>/g, '<cEAN>SEM GTIN</cEAN>');
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'outro.xml', conteudo: outroForn }]);
    for (const i of itensDa('55')) expect(i.cfop_novo, `item ${i.n_item}`).not.toBe('1949');
  });

  it('descrição continua sendo do produto: ensinada no 5102, vale também na nota de ajuste', async () => {
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'compra.xml', conteudo: comCfop('11', '5102') }]);
    const i1 = itensDa('11')[0];
    await req(`/api/itens/${i1.id}`, { method: 'PATCH', body: JSON.stringify({ mudancas: [{ campo: 'descricao', valor: 'PUDIM MORANGO 520G' }] }) });
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'ajuste.xml', conteudo: comCfop('22', '5949') }]);
    expect(itensDa('22')[0].x_prod_novo).toBe('PUDIM MORANGO 520G');
  });

  it('13/10 (Filomena): duas alterações ao mesmo tempo na empresa nova não dão "já existe" nem desfazem o CFOP', async () => {
    /* Áudio da Taís: "dá uma mensagem dizendo 'esse produto já existe' e (...) tava 1102
       e eu coloco 1101 (...) bota 1102 de novo". Empresa nova = nenhuma regra ainda;
       duas gravações do mesmo produto/NCM/fornecedor chegando juntas tentavam criar a
       mesma regra duas vezes, a segunda batia na unicidade e o item não era salvo. */
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'compra.xml', conteudo: comCfop('11', '5102') }]);
    const itens = itensDa('11');
    const respostas = await Promise.all([
      ...itens.map((i) => corrigir(i.id, '1101')),
      corrigir(itens[0].id, '1101'),
    ]);
    for (const r of respostas) expect(r.status, await r.clone().text()).toBe(200);
    for (const i of itensDa('11')) expect(i.cfop_novo, `item ${i.n_item}`).toBe('1101');

    // E a regra existe uma vez só, com o valor dela.
    const regras = db.consultar(
      `SELECT nivel, chave, COUNT(*) AS n, MAX(valor) AS valor FROM regras
        WHERE empresa_id = ? AND campo = 'cfop' GROUP BY nivel, chave`, empresaId) as any[];
    expect(regras.length).toBeGreaterThan(0);
    for (const r of regras) expect([r.n, r.valor]).toEqual([1, '1101']);
  });

  it('13/10 (Filomena): setembro e outubro importados juntos — o que ela ensina em setembro chega em outubro ao abrir', async () => {
    /* Áudio da Taís: "tratei umas notas no mês de setembro. E agora eu tô a tratar o mês de
       outubro, e ele (...) tá a dar-me tudo como se fosse a primeira vez (...) palpite do
       perfil 1102, mas na verdade eu já tratei essas notas no mês anterior com 1101". */
    await importarArquivos(repo, r2 as any, empresaId, [
      { nome: 'setembro.xml', conteudo: comCfop('11', '5102') },
      { nome: 'outubro.xml', conteudo: comCfop('33', '5102') },
    ]);
    const [o1, o2, o3] = itensDa('33');
    // Em outubro, antes de tratar setembro: um item ela digitou (1556), outro só conferiu.
    await corrigir(o2.id, '1556');
    const notaOut = o1.nota_id;
    expect((await req(`/api/notas/${notaOut}/conferir`, { method: 'POST', body: JSON.stringify({ itens: [o3.id] }) })).status).toBe(200);
    // Ela trata setembro inteiro: 1101.
    for (const i of itensDa('11')) expect((await corrigir(i.id, '1101')).status).toBe(200);
    // Outubro continua com o palpite do perfil até alguém abrir a nota (o problema dela).
    expect(itensDa('33')[0]).toMatchObject({ cfop_novo: '1102', cfop_origem: 'perfil' });
    const trilhaAntes = db.consultar('SELECT COUNT(*) AS n FROM auditoria')[0];

    const aberta = await (await req(`/api/notas/${notaOut}`)).json() as any;
    const [a1, a2, a3] = aberta.itens;
    expect(a1).toMatchObject({ cfop_novo: '1101', revisado: 0 });
    expect(String(a1.cfop_origem)).toMatch(/^regra:/);
    expect(a1.procedencia.fonte).toBe('aprendida');
    // O que ela digitou e o que ela conferiu não mudam.
    expect(a2).toMatchObject({ cfop_novo: '1556', cfop_origem: 'manual' });
    expect(a3).toMatchObject({ cfop_novo: '1102', revisado: 1 });
    // O palpite atualizado não entra na trilha como se fosse alguém.
    expect(db.consultar('SELECT COUNT(*) AS n FROM auditoria')[0]).toEqual(trilhaAntes);
    // Abrir de novo não muda mais nada.
    await req(`/api/notas/${notaOut}`);
    expect(itensDa('33').map((i: any) => [i.cfop_novo, i.cfop_origem?.slice(0, 6)])).toEqual([['1101', 'regra:'], ['1556', 'manual'], ['1102', 'perfil']]);
  });

  it('13/10: "de onde veio isto" — a regra da linha e a nota que ensinou, mesmo quando veio de outro produto pelo NCM', async () => {
    /* Áudio da Taís: "ele aprendeu errado (...) veio dizendo que é 1556, mas na verdade era
       1101 (...) tem alguma forma de eu filtrar o produto para eu tentar achar, para trás,
       que nota que eu fiz?" */
    const deOnde = async (id: string) => (await (await req(`/api/itens/${id}/de-onde-veio`)).json()) as any;
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'agosto.xml', conteudo: comCfop('11', '5102') }]);
    const [a1] = itensDa('11');
    await corrigir(a1.id, '1556'); // o erro: era 1101
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'setembro.xml', conteudo: comCfop('33', '5102') }]);
    const [s1] = itensDa('33');
    expect(s1.cfop_novo).toBe('1556');

    let r = await deOnde(s1.id);
    expect(r.regra).toMatchObject({ nivel: 1, valor: '1556' });
    expect(r.decisoes.map((d: any) => [d.item_id, d.cfop_novo, d.numero])).toEqual([[a1.id, '1556', expect.any(String)]]);
    expect(r.decisoes[0]).toMatchObject({ nota_id: a1.nota_id, revisado_por_nome: 'Contadora' });

    // Outro produto do mesmo fornecedor, mesmo NCM, nunca visto: herda pelo NCM.
    const novo = comCfop('44', '5102')
      .replace(/<cProd>7891<\/cProd>/, '<cProd>NOVO1</cProd>')
      .replace(/<cEAN>7891000100103<\/cEAN>/, '<cEAN>SEM GTIN</cEAN>');
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'outubro.xml', conteudo: novo }]);
    const [o1] = itensDa('44');
    expect(o1.cfop_novo).toBe('1556');
    r = await deOnde(o1.id);
    expect([4, 6]).toContain(r.regra.nivel);
    expect(r.decisoes.map((d: any) => d.c_prod)).toContain('7891'); // a nota que ensinou é de OUTRO produto

    // Ela corrige agora: a regra passa a 1101 e a lista mostra as duas decisões, a mais recente primeiro.
    await corrigir(s1.id, '1101');
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'novembro.xml', conteudo: comCfop('55', '5102') }]);
    const [n1] = itensDa('55');
    r = await deOnde(n1.id);
    expect(r.regra).toMatchObject({ nivel: 1, valor: '1101' });
    expect(r.decisoes.map((d: any) => d.cfop_novo)).toEqual(['1101', '1556']);

    // Linha digitada não veio de regra.
    expect((await deOnde(s1.id)).regra).toBeNull();
    // Só leitura: não grava nada na trilha.
    const antes = db.consultar('SELECT COUNT(*) AS n FROM auditoria')[0];
    await deOnde(n1.id);
    expect(db.consultar('SELECT COUNT(*) AS n FROM auditoria')[0]).toEqual(antes);
  });

  it('13/10: a tratar em todas as empresas — só as que têm pendência, e some quando ela termina', async () => {
    /* Áudio da Taís: "uma lista das empresas que tem notas a tratar (...) antes de eu
       selecionar a empresa (...) às vezes eu tô me perdendo no que eu já fiz". */
    const pend = async () => ((await (await req('/api/pendencias')).json()) as any).empresas;
    expect(await pend()).toEqual([]);
    const outra = await repo.criarEmpresa({ cnpj: '04123046000159', razaoSocial: 'AAA OUTRA SEM NOTA', uf: 'SC', perfil: 'revenda' });
    await importarArquivos(repo, r2 as any, empresaId, [
      { nome: 'a.xml', conteudo: comCfop('11', '5102') },
      { nome: 'b.xml', conteudo: comCfop('33', '5102') },
    ]);
    let p = await pend();
    expect(p).toEqual([{ empresaId, razaoSocial: 'THE SAILOR TESTE', notas: 2, itens: 6, maisAntiga: expect.any(String) }]);
    expect(p.find((x: any) => x.empresaId === outra)).toBeUndefined();
    // Trata uma nota inteira e metade da outra.
    for (const i of itensDa('11')) await corrigir(i.id, '1101');
    await corrigir(itensDa('33')[0].id, '1101');
    expect(await pend()).toEqual([expect.objectContaining({ notas: 1, itens: 2 })]);
    // Nota cancelada não conta como pendência.
    db.consultar(`UPDATE notas SET cancelada_em = '2026-10-13T00:00:00Z' WHERE chave LIKE '%33'`);
    expect(await pend()).toEqual([]);
  });

  it('15/10 (Sprite): o que veio de OUTRO produto pelo NCM tem selo próprio, fica fora do "vieram certos" e avisa quando a regra mudou', async () => {
    /* Vídeo da Taís: Sprite em 1102 com "vocês ensinaram"; clicando, abria a Fanta em 1403. */
    const mesmoNcm = (sufixo: string) => comCfop(sufixo, '5102').replace('<NCM>34022000</NCM>', '<NCM>22021000</NCM>');
    const abrir = async (n: string) => (await (await req(`/api/notas/${n}`)).json()) as any;
    // 1) Ela trata o refrigerante (item 2) em 1102.
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'a.xml', conteudo: mesmoNcm('11') }]);
    expect((await corrigir(itensDa('11')[1].id, '1102')).status).toBe(200);
    // 2) Outra nota: o item 3, que ninguém tratou, tem o mesmo NCM e herda 1102 pelo NCM.
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'b.xml', conteudo: mesmoNcm('33') }]);
    const nota2 = itensDa('33')[0].nota_id;
    let n2 = await abrir(nota2);
    const p3 = n2.itens.find((i: any) => i.n_item === 3);
    expect(p3.cfop_novo).toBe('1102');
    expect(p3.procedencia).toMatchObject({ fonte: 'parecido' });
    expect(n2.itens.find((i: any) => i.n_item === 2).procedencia.fonte).toBe('aprendida'); // o próprio produto
    // 3) Ela confere o item 3 assim mesmo (1102)...
    expect((await req(`/api/notas/${nota2}/conferir`, { method: 'POST', body: JSON.stringify({ itens: [p3.id] }) })).status).toBe(200);
    // 4) ...e depois ensina 1403 para o refrigerante: a regra do NCM passa a 1403.
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'c.xml', conteudo: mesmoNcm('44') }]);
    expect((await corrigir(itensDa('44')[1].id, '1403')).status).toBe(200);
    // A linha conferida continua 1102, e agora a tela diz que a regra hoje é 1403.
    n2 = await abrir(nota2);
    expect(n2.itens.find((i: any) => i.n_item === 3)).toMatchObject({ cfop_novo: '1102', procedencia: { fonte: 'parecido', regraAgora: '1403' } });
    // E a janela "de onde veio" mostra a regra de NCM com as duas decisões.
    const d = await (await req(`/api/itens/${p3.id}/de-onde-veio`)).json() as any;
    expect([4, 6]).toContain(d.regra.nivel);
    expect(d.regra.valor).toBe('1403');
    expect(d.decisoes.map((x: any) => x.cfop_novo)).toEqual(expect.arrayContaining(['1403', '1102']));
  });

  it('27/10 (açúcar): NCM já conferido com CFOPs diferentes não empresta CFOP — a linha fica para ela, dizendo as opções', async () => {
    /* Italiana Garden Gastronomia: sachês de açúcar em 1556 e açúcar de 5 kg em 1101, mesmo NCM.
       O açúcar Alto Alegre (novo) chegou 1556, emprestado dos sachês, e ela achou que tinha
       tratado errado para trás. */
    const tudoMesmoNcm = (sufixo: string) => comCfop(sufixo, '5102')
      .replace('<NCM>18069000</NCM>', '<NCM>22021000</NCM>').replace('<NCM>34022000</NCM>', '<NCM>22021000</NCM>');
    const abrir = async (n: string) => (await (await req(`/api/notas/${n}`)).json()) as any;
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'a.xml', conteudo: tudoMesmoNcm('11') }]);
    const [a1, a2] = itensDa('11');
    expect((await corrigir(a1.id, '1101')).status).toBe(200);
    expect((await corrigir(a2.id, '1556')).status).toBe(200);
    // Nota nova: 1 e 2 vêm pela regra do próprio produto; o 3 (novo, mesmo NCM) fica vazio.
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'b.xml', conteudo: tudoMesmoNcm('33') }]);
    const [b1, b2, b3] = itensDa('33');
    expect(b1.cfop_novo).toBe('1101');
    expect(b2.cfop_novo).toBe('1556');
    expect(b3).toMatchObject({ cfop_novo: '', cfop_origem: 'ncm-dividido:1101,1556', confianca: 'nenhuma' });
    const n = await abrir(b3.nota_id);
    const l3 = n.itens.find((i: any) => i.n_item === 3);
    expect(l3.procedencia).toEqual({ fonte: 'dividido', opcoes: ['1101', '1556'] });
    expect(l3.alertas.map((a: any) => a.codigo)).toContain('cfop_ausente');
    // Não conta como "veio pronta".
    const lista = (await (await req(`/api/empresas/${empresaId}/notas`)).json()) as any[];
    expect(lista.find((x: any) => x.chave.endsWith('33'))).toMatchObject({ total_itens: 3, itens_prontos: 2 });
    // Ela escolhe; a próxima nota já vem com o dela, pela regra do próprio produto.
    expect((await corrigir(b3.id, '1556')).status).toBe(200);
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'c.xml', conteudo: tudoMesmoNcm('44') }]);
    const c3 = itensDa('44')[2];
    expect(c3.cfop_novo).toBe('1556');
    expect(String(c3.cfop_origem)).toMatch(/^regra:/);
  });

  it('27/10: NCM com um CFOP só continua emprestando; nota já importada perde o empréstimo quando o NCM fica dividido', async () => {
    const tudoMesmoNcm = (sufixo: string) => comCfop(sufixo, '5102')
      .replace('<NCM>18069000</NCM>', '<NCM>22021000</NCM>').replace('<NCM>34022000</NCM>', '<NCM>22021000</NCM>');
    const abrir = async (n: string) => (await (await req(`/api/notas/${n}`)).json()) as any;
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'a.xml', conteudo: tudoMesmoNcm('11') }]);
    const [a1, a2] = itensDa('11');
    await corrigir(a1.id, '1101');
    // Só um CFOP no NCM: os outros produtos herdam 1101 pelo NCM, como antes.
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'b.xml', conteudo: tudoMesmoNcm('33') }]);
    const b3 = itensDa('33')[2];
    expect(b3.cfop_novo).toBe('1101');
    expect((await abrir(b3.nota_id)).itens.find((i: any) => i.n_item === 3).procedencia.fonte).toBe('parecido');
    // Ela trata outro produto do mesmo NCM em 1556: o NCM ficou dividido.
    await corrigir(a2.id, '1556');
    // Ao abrir a nota já importada, o item 3 (não conferido, emprestado pelo NCM) fica vazio.
    const n = await abrir(b3.nota_id);
    expect(n.itens.find((i: any) => i.n_item === 3)).toMatchObject({
      cfop_novo: '', cfop_origem: 'ncm-dividido:1101,1556', procedencia: { fonte: 'dividido', opcoes: ['1101', '1556'] },
    });
    // O 2 ganhou regra do próprio produto (1556) e o 1 continua 1101.
    expect(n.itens.find((i: any) => i.n_item === 2).cfop_novo).toBe('1556');
    expect(n.itens.find((i: any) => i.n_item === 1).cfop_novo).toBe('1101');
  });

  it('27/10: o que alguém digitou ou já conferiu nunca é tirado pelo NCM dividido', async () => {
    const tudoMesmoNcm = (sufixo: string) => comCfop(sufixo, '5102')
      .replace('<NCM>18069000</NCM>', '<NCM>22021000</NCM>').replace('<NCM>34022000</NCM>', '<NCM>22021000</NCM>');
    const abrir = async (n: string) => (await (await req(`/api/notas/${n}`)).json()) as any;
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'a.xml', conteudo: tudoMesmoNcm('11') }]);
    const [a1, a2] = itensDa('11');
    await corrigir(a1.id, '1101');
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'b.xml', conteudo: tudoMesmoNcm('33') }]);
    const b3 = itensDa('33')[2];
    // Ela confere o item 3 como veio (1101, emprestado)...
    expect((await req(`/api/notas/${b3.nota_id}/conferir`, { method: 'POST', body: JSON.stringify({ itens: [b3.id] }) })).status).toBe(200);
    await corrigir(a2.id, '1556');
    // ...e ele continua 1101 depois que o NCM ficou dividido.
    expect((await abrir(b3.nota_id)).itens.find((i: any) => i.n_item === 3)).toMatchObject({ cfop_novo: '1101', revisado: 1 });
  });

  it('27/10 (auditoria): linha sem CFOP de entrada não ensina, não fica conferida, não sai no XML e deixa a nota pendente', async () => {
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'a.xml', conteudo: comCfop('11', '5102') }]);
    const [a1, a2, a3] = itensDa('11');
    const nota = a1.nota_id;
    // CFOP de saída não é aceito como entrada.
    expect((await corrigir(a1.id, '5102')).status).toBe(400);
    // Apagar o CFOP: grava vazio, a linha fica pendente e nenhuma regra vazia nasce.
    expect((await corrigir(a1.id, '')).status).toBe(200);
    expect(itensDa('11')[0]).toMatchObject({ cfop_novo: '', revisado: 0 });
    expect(db.consultar(`SELECT COUNT(*) AS n FROM regras WHERE campo = 'cfop' AND TRIM(valor) = ''`)[0]).toMatchObject({ n: 0 });
    // Fixar vazio é recusado.
    const fixarVazio = await req(`/api/itens/${a1.id}`, { method: 'PATCH', body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor: '' }], fixar: true }) });
    expect(fixarVazio.status).toBe(400);
    // Conferir a nota inteira não confere a linha sem CFOP.
    await corrigir(a2.id, '1101'); await corrigir(a3.id, '1556');
    expect((await req(`/api/notas/${nota}/conferir`, { method: 'POST', body: '{}' })).status).toBe(200);
    expect(itensDa('11').map((i: any) => i.revisado)).toEqual([0, 1, 1]);
    // A nota continua nas pendências e o XML dela não sai.
    const pend = (await (await req('/api/pendencias')).json()) as any;
    expect(pend.empresas).toEqual([expect.objectContaining({ empresaId, notas: 1, itens: 1 })]);
    const xml = await req(`/api/notas/${nota}/xml-corrigido`);
    expect(xml.status).toBe(422);
    expect(((await xml.json()) as any).erro).toContain('item 1');
    // Com o CFOP preenchido, sai.
    await corrigir(a1.id, '1101');
    expect((await req(`/api/notas/${nota}/xml-corrigido`)).status).toBe(200);
    expect(((await (await req('/api/pendencias')).json()) as any).empresas).toEqual([]);
  });

  it('27/10 (auditoria 1): corrigir a linha de produto com padrão fixado avisa qual é o padrão e não troca sozinho', async () => {
    const abrir = async (n: string) => (await (await req(`/api/notas/${n}`)).json()) as any;
    const regra1 = () => db.consultar(`SELECT valor, fixada, usos, acertos, erros FROM regras WHERE campo = 'cfop' AND nivel = 1 AND chave LIKE '%|7891#5102'`)[0] as any;
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'a.xml', conteudo: comCfop('11', '5102') }]);
    const a1 = itensDa('11')[0];
    const fixar = (id: string, cfop: string) =>
      req(`/api/itens/${id}`, { method: 'PATCH', body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor: cfop }], fixar: true }) });
    expect((await fixar(a1.id, '1101')).status).toBe(200);
    expect(regra1()).toMatchObject({ valor: '1101', fixada: 1 });
    // Nota nova: vem 1101 pelo padrão. Ela põe 1102 só nesta linha.
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'b.xml', conteudo: comCfop('33', '5102') }]);
    const b1 = itensDa('33')[0];
    expect(b1.cfop_novo).toBe('1101');
    const r = await corrigir(b1.id, '1102');
    expect(await r.json()).toEqual({ ok: true, padraoFixado: { valor: '1101' } });
    // O padrão continua 1101, e a nota mostra que a linha difere dele.
    expect(regra1()).toMatchObject({ valor: '1101', fixada: 1 });
    const l1 = (await abrir(b1.nota_id)).itens.find((i: any) => i.n_item === 1);
    expect(l1.cfop_novo).toBe('1102');
    expect(l1.alertas.map((a: any) => a.codigo)).toContain('difere-do-padrao');
    // Igual ao padrão: sem pergunta.
    expect(await (await corrigir(itensDa('33')[1].id, '1102')).json()).toEqual({ ok: true });
    // Ela escolhe trocar: o padrão passa a 1102, com o histórico zerado (era de outro valor).
    expect((await fixar(b1.id, '1102')).status).toBe(200);
    expect(regra1()).toMatchObject({ valor: '1102', fixada: 1, acertos: 0, erros: 0 });
    expect((await abrir(b1.nota_id)).itens.find((i: any) => i.n_item === 1).alertas.map((a: any) => a.codigo)).not.toContain('difere-do-padrao');
  });

  it('27/10 (auditoria 2 e 6): regra que muda de valor começa do zero; acerto do valor antigo não conta para o novo', async () => {
    const regra1 = () => db.consultar(`SELECT valor, usos, acertos, erros, confianca FROM regras WHERE campo = 'cfop' AND nivel = 1 AND chave LIKE '%|7891#5102'`)[0] as any;
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'a.xml', conteudo: comCfop('11', '5102') }]);
    await corrigir(itensDa('11')[0].id, '1101');
    // Nota 2: vem 1101 pela regra e ela confere: um acerto do 1101.
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'b.xml', conteudo: comCfop('33', '5102') }]);
    const b1 = itensDa('33')[0];
    expect(b1.cfop_novo).toBe('1101');
    await req(`/api/notas/${b1.nota_id}/conferir`, { method: 'POST', body: JSON.stringify({ itens: [b1.id] }) });
    expect(regra1().acertos).toBeGreaterThanOrEqual(1);
    // Nota 3: vem 1101 e ela corrige para 1102. A regra vira 1102 sem herdar os acertos do 1101.
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'c.xml', conteudo: comCfop('44', '5102') }]);
    const c1 = itensDa('44')[0];
    expect(c1.cfop_novo).toBe('1101');
    await corrigir(c1.id, '1102');
    const r = regra1();
    expect(r.valor).toBe('1102');
    expect(r.acertos).toBe(0);
    expect(r.erros).toBe(0);
    // Conferir uma linha que ainda mostra 1101 com a origem na regra (hoje 1102): é decisão
    // nova (a regra volta a 1101, a última vale), mas o "acerto" não vai para o 1102.
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'd.xml', conteudo: comCfop('55', '5102') }]);
    const d1 = itensDa('55')[0];
    expect(d1.cfop_novo).toBe('1102');
    db.consultar(`UPDATE itens SET cfop_novo = '1101' WHERE id = '${d1.id}'`);
    // 17/11: a nota 44 está conferida em 1102, então conferir 1101 aqui pede a escolha.
    await req(`/api/notas/${d1.nota_id}/conferir`, { method: 'POST', body: JSON.stringify({ itens: [d1.id], anteriores: 'manter' }) });
    expect(regra1()).toEqual({ valor: '1101', usos: 0, acertos: 0, erros: 0, confianca: 0.5 });
  });

  it('27/10 (auditoria 5): conferir com o CFOP que a tela mostrou — se a linha mudou por trás, aquela não é conferida', async () => {
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'a.xml', conteudo: comCfop('11', '5102') }]);
    const [a1, a2] = itensDa('11');
    const nota = a1.nota_id;
    db.consultar(`UPDATE itens SET cfop_novo = '1101', cfop_origem = 'regra:x' WHERE id IN ('${a1.id}', '${a2.id}')`);
    // A tela mostrava 1102 no item 1 (o valor mudou por trás) e 1101 no item 2.
    const r = await req(`/api/notas/${nota}/conferir`, {
      method: 'POST', body: JSON.stringify({ itens: [a1.id, a2.id], esperado: { [a1.id]: '1102', [a2.id]: '1101' } }),
    });
    expect(await r.json()).toEqual({ ok: true, conferidos: 1, divergentes: [{ itemId: a1.id, nItem: 1, agora: '1101', esperado: '1102' }] });
    expect(itensDa('11').map((i: any) => i.revisado)).toEqual([0, 1, 0]);
    // Sem "esperado", como antes.
    expect(((await (await req(`/api/notas/${nota}/conferir`, { method: 'POST', body: JSON.stringify({ itens: [a1.id] }) })).json()) as any).divergentes).toEqual([]);
    expect(itensDa('11')[0].revisado).toBe(1);
  });

  it('27/10 (auditoria): padrões do produto que não batem com a última conferência — lista, corrige o escolhido e deixa o fixado', async () => {
    const base = `/api/empresas/${empresaId}/regras/desencontradas`;
    const listar = async () => (await (await req(base)).json()) as any[];
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'a.xml', conteudo: comCfop('11', '5102') }]);
    const [a1, a2] = itensDa('11');
    await corrigir(a1.id, '1101');
    await req(`/api/itens/${a2.id}`, { method: 'PATCH', body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor: '1102' }], fixar: true }) });
    expect(await listar()).toEqual([]);
    // A regra do produto 1 ficou com uma decisão antiga (1556); a do 2, fixada, com 1403.
    db.consultar(`UPDATE regras SET valor = '1556', usos = 7, acertos = 5 WHERE campo = 'cfop' AND nivel IN (1, 2, 3) AND chave LIKE '%7891%'`);
    db.consultar(`UPDATE regras SET valor = '1403' WHERE campo = 'cfop' AND nivel = 1 AND chave LIKE '%|7892#5102'`);
    const lista = await listar();
    const do1 = lista.filter((x: any) => x.chave.includes('7891'));
    expect(do1.length).toBeGreaterThanOrEqual(2); // fornecedor + produto, e o EAN
    for (const x of do1) expect(x).toMatchObject({ valorRegra: '1556', decidido: '1101', fixada: false, nItem: 1, saida: '5102', outrasDecisoes: 0 });
    const do2 = lista.find((x: any) => x.chave.endsWith('|7892#5102'));
    expect(do2).toMatchObject({ valorRegra: '1403', decidido: '1102', fixada: true });
    // Pedido com valor que não é a última decisão: pula. O fixado: pula.
    const r = await req(`${base}/corrigir`, {
      method: 'POST',
      body: JSON.stringify({ regras: [
        { regraId: do1[0].regraId, valor: '1101' },
        ...do1.slice(1).map((x: any) => ({ regraId: x.regraId, valor: '1999' })),
        { regraId: do2.regraId, valor: '1102' },
      ] }),
    });
    const res = (await r.json()) as any;
    expect(res.corrigidas).toBe(1);
    expect(res.puladas.map((p: any) => p.motivo)).toEqual(expect.arrayContaining(['padrão fixado: troque pelo ☆ na nota', 'a última decisão agora é 1101']));
    const corrigida = db.consultar(`SELECT valor, usos, acertos, fixada FROM regras WHERE id = '${do1[0].regraId}'`)[0] as any;
    expect(corrigida).toEqual({ valor: '1101', usos: 0, acertos: 0, fixada: 0 });
    expect(db.consultar(`SELECT valor FROM regras WHERE id = '${do2.regraId}'`)[0]).toEqual({ valor: '1403' });
    // Fica na trilha, com de onde veio.
    const trilha = db.consultar(`SELECT valor_antes, valor_depois, origem FROM auditoria WHERE entidade = 'regra' AND entidade_id = '${do1[0].regraId}'`) as any[];
    expect(trilha).toEqual([{ valor_antes: '1556', valor_depois: '1101', origem: 'conferencia:nota 504711 item 1' }]);
    // A corrigida sai da lista.
    expect((await listar()).map((x: any) => x.regraId)).not.toContain(do1[0].regraId);
    // Nota cancelada não conta como decisão.
    db.consultar(`UPDATE notas SET cancelada_em = '2026-10-27T00:00:00Z'`);
    expect(await listar()).toEqual([]);
  });

  it('27/10 (auditoria): a última decisão é a conferência mais recente, e conta quantas foram diferentes', async () => {
    const listar = async () => (await (await req(`/api/empresas/${empresaId}/regras/desencontradas`)).json()) as any[];
    await importarArquivos(repo, r2 as any, empresaId, [
      { nome: 'a.xml', conteudo: comCfop('11', '5102') },
      { nome: 'b.xml', conteudo: comCfop('33', '5102') },
    ]);
    await corrigir(itensDa('11')[0].id, '1101');
    await corrigir(itensDa('33')[0].id, '1102');
    // A regra seguiu a última (1102): nada desencontrado.
    expect((await listar()).filter((x: any) => x.chave.includes('7891'))).toEqual([]);
    // Se a de 33 tivesse sido conferida ANTES da de 11, a última seria 1101.
    db.consultar(`UPDATE itens SET revisado_em = '2026-01-01T00:00:00.000Z' WHERE id = '${itensDa('33')[0].id}'`);
    const l = (await listar()).filter((x: any) => x.chave.includes('7891'));
    expect(l.length).toBeGreaterThan(0);
    for (const x of l) expect(x).toMatchObject({ valorRegra: '1102', decidido: '1101', decisoes: 2, outrasDecisoes: 1 });
  });

  it('15/10 (auditoria): produtos de um CFOP sem abrir nota, e o mesmo produto decidido com CFOPs diferentes', async () => {
    await importarArquivos(repo, r2 as any, empresaId, [
      { nome: 'a.xml', conteudo: comCfop('11', '5102') },
      { nome: 'b.xml', conteudo: comCfop('33', '5102') },
    ]);
    const comp = (db.consultar(`SELECT competencia FROM notas LIMIT 1`)[0] as any).competencia;
    const [a1, a2, a3] = itensDa('11');
    await corrigir(a1.id, '1101'); await corrigir(a2.id, '1102'); await corrigir(a3.id, '1102');
    const [b1, b2] = itensDa('33');
    // O mesmo produto do a1, agora 1102: divergência. Desde 17/11 a trava não deixa isso
    // nascer sem escolha; aqui é o dado antigo, de antes dela, posto direto no banco.
    await corrigir(b1.id, '1101');
    db.consultar(`UPDATE itens SET cfop_novo = '1102' WHERE id = '${b1.id}'`);
    await corrigir(b2.id, '1102'); // igual ao a2: não é divergência
    const base = `/api/empresas/${empresaId}`;
    // Por produto, só o 1101.
    const p1101 = await (await req(`${base}/relatorios/produtos?competencia=${comp}&cfop=1101`)).json() as any;
    expect(p1101.linhas).toHaveLength(1);
    expect(p1101.linhas[0].cfops).toBe('1101');
    expect(p1101.cfopsDoPeriodo.map((x: any) => x.cfop)).toEqual(expect.arrayContaining(['1101', '1102']));
    expect((await req(`${base}/relatorios/produtos?competencia=${comp}&cfop=11`)).status).toBe(400);
    const csv = await req(`${base}/relatorios/produtos?competencia=${comp}&cfop=1101&formato=csv`);
    expect(csv.headers.get('content-disposition')).toContain('-cfop-1101.csv');
    // Divergências: só o produto do item 1, com as duas decisões.
    const d = await (await req(`${base}/auditoria/divergencias?competencia=${comp}`)).json() as any;
    expect(d.grupos).toHaveLength(1);
    expect(d.grupos[0]).toMatchObject({ codigo: a1.c_prod, saida: '5102', cfops: { '1101': 1, '1102': 1 } });
    expect(d.grupos[0].itens.map((x: any) => x.itemId).sort()).toEqual([a1.id, b1.id].sort());
  });

  // ------------------------------------------------------------ 17/11: um produto, um CFOP
  /* Mateus, 17/11: "isso não pode acontecer de forma alguma". A Taís mudava o CFOP de um
     produto e as notas já conferidas ficavam com o de antes, sem aviso (12 produtos em 8
     empresas). Taís: "o mesmo produto na mesma empresa teria que ser a mesma coisa" e "o
     certo é o último, mas só de 01.11 pra frente". */
  const noMes = (sufixo: string, mes: string) => comCfop(sufixo, '5102').replace('<dhEmi>2026-08-14', `<dhEmi>2026-${mes}-14`);
  const digitar = (itemId: string, cfop: string, extra: Record<string, unknown> = {}) =>
    req(`/api/itens/${itemId}`, { method: 'PATCH', body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor: cfop }], ...extra }) });
  const conferirItens = (notaId: string, itens: string[], extra: Record<string, unknown> = {}) =>
    req(`/api/notas/${notaId}/conferir`, { method: 'POST', body: JSON.stringify({ itens, ...extra }) });
  const linha = (id: string) => db.consultar(`SELECT cfop_novo, cfop_origem, cfop_excecao, revisado FROM itens WHERE id = '${id}'`)[0] as any;
  /** A regra que não pode ser quebrada: decidido, não marcado, nota valendo → um CFOP por produto. */
  const produtosComDoisCfops = () => db.consultar(
    `SELECT n.emit_cnpj || '|' || UPPER(TRIM(i.c_prod)) || '|' || TRIM(COALESCE(i.cfop_original, '')) AS k, COUNT(DISTINCT TRIM(i.cfop_novo)) AS q
       FROM itens i JOIN notas n ON n.id = i.nota_id
      WHERE n.cancelada_em IS NULL AND n.estorno = 0 AND i.cfop_excecao = 0 AND TRIM(COALESCE(i.cfop_novo, '')) <> ''
        AND (i.revisado = 1 OR COALESCE(i.cfop_origem, '') LIKE 'manual%')
      GROUP BY 1 HAVING q > 1`) as any[];

  it('17/11 (um produto, um CFOP): digitar um CFOP diferente do que o produto já tem em nota conferida não grava sem escolha', async () => {
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'jun.xml', conteudo: noMes('11', '06') }]);
    const [a1] = itensDa('11');
    expect((await digitar(a1.id, '1102')).status).toBe(200); // primeira decisão: nada a comparar
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'ago1.xml', conteudo: noMes('33', '08') }]);
    const [b1] = itensDa('33');
    expect((await conferirItens(b1.nota_id, [b1.id])).status).toBe(200); // veio 1102 pela regra: igual, sem pergunta
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'ago2.xml', conteudo: noMes('44', '08') }]);
    const [c1, c2] = itensDa('44');

    // Ela muda de ideia na terceira nota: 409, com as duas anteriores, e NADA gravado.
    const r = await digitar(c1.id, '1101');
    expect(r.status).toBe(409);
    const corpo = await r.json() as any;
    expect(corpo).toMatchObject({ codigo: 'outro-cfop', mes: '2026-08' });
    expect(corpo.conflitos).toHaveLength(1);
    expect(corpo.conflitos[0]).toMatchObject({ itemId: c1.id, nItem: 1, cfop: '1101' });
    expect(corpo.conflitos[0].anteriores.map((x: any) => [x.itemId, x.cfop, x.competencia]).sort()).toEqual(
      [[a1.id, '1102', '2026-06'], [b1.id, '1102', '2026-08']].sort());
    expect(corpo.conflitos[0].anteriores[0]).toMatchObject({ quem: 'Contadora', numero: expect.any(String) });
    expect(linha(c1.id)).toMatchObject({ cfop_novo: '1102', revisado: 0 });
    expect(db.consultar(`SELECT valor FROM regras WHERE campo = 'cfop' AND nivel = 1 AND chave LIKE '%|7891#5102'`)).toEqual([{ valor: '1102' }]);
    // Outro produto da mesma nota, sem história com outro CFOP: grava normal.
    expect((await digitar(c2.id, '1556')).status).toBe(200);
    // Escolha que não existe: 400.
    expect((await digitar(c1.id, '1101', { anteriores: 'tanto faz' })).status).toBe(400);

    // "O certo é o último, mas só de 01.11 pra frente": troca as do mês para cá, deixa as antigas.
    expect((await digitar(c1.id, '1101', { anteriores: 'igualar', desde: '2026-08' })).status).toBe(200);
    expect(linha(c1.id)).toMatchObject({ cfop_novo: '1101', revisado: 1 });
    expect(linha(b1.id)).toMatchObject({ cfop_novo: '1101', cfop_origem: 'manual:igualado', cfop_excecao: 0, revisado: 1 });
    expect(linha(a1.id)).toMatchObject({ cfop_novo: '1102', cfop_excecao: 1, revisado: 1 });
    // Na trilha: a troca da nota de agosto e a marca da de junho, com quem fez.
    expect(db.consultar(`SELECT valor_antes, valor_depois, origem, usuario_email FROM auditoria WHERE entidade_id = '${b1.id}' AND campo = 'cfop'`))
      .toEqual([{ valor_antes: '1102', valor_depois: '1101', origem: 'manual:igualado', usuario_email: expect.stringContaining('@') }]);
    expect(db.consultar(`SELECT valor_depois FROM auditoria WHERE entidade_id = '${a1.id}' AND campo = 'cfop_excecao'`))
      .toEqual([{ valor_depois: 'fica 1102 de propósito; o produto passou a 1101' }]);
    expect(produtosComDoisCfops()).toEqual([]);
    // A auditoria não lista a que ela mandou deixar.
    expect(((await (await req(`/api/empresas/${empresaId}/auditoria/divergencias`)).json()) as any).grupos).toEqual([]);

    // Próxima nota: vem 1101 e confere sem pergunta (a de junho está marcada).
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'ago3.xml', conteudo: noMes('55', '08') }]);
    const [d1] = itensDa('55');
    expect(d1.cfop_novo).toBe('1101');
    expect((await conferirItens(d1.nota_id, [d1.id])).status).toBe(200);
    // Mexer na de junho é decisão nova: volta a ser comparada e perde a marca.
    const volta = await digitar(a1.id, '1556');
    expect(volta.status).toBe(409);
    expect(((await volta.json()) as any).conflitos[0].anteriores).toHaveLength(3);
    expect((await digitar(a1.id, '1101')).status).toBe(200);
    expect(linha(a1.id)).toMatchObject({ cfop_novo: '1101', cfop_excecao: 0 });
    expect(produtosComDoisCfops()).toEqual([]);
  });

  it('17/11 (um produto, um CFOP): conferir e aplicar na nota também param; trocar todas, deixar todas e o complemento', async () => {
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'a.xml', conteudo: noMes('11', '07') }]);
    const [a1, a2, a3] = itensDa('11');
    for (const i of [a1, a2, a3]) expect((await digitar(i.id, '1102')).status).toBe(200);
    // A nota antiga tem complemento escolhido (16/11): trocar o CFOP dela limpa.
    db.consultar(`UPDATE itens SET complemento = '002', complemento_origem = 'manual' WHERE id = '${a1.id}'`);

    // Conferir: a segunda nota chegou com outro CFOP na linha (palpite antigo, regra que mudou...).
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'b.xml', conteudo: noMes('33', '08') }]);
    const [b1, b2] = itensDa('33');
    db.consultar(`UPDATE itens SET cfop_novo = '1101', cfop_origem = 'perfil' WHERE id = '${b1.id}'`);
    let r = await conferirItens(b1.nota_id, [b1.id, b2.id]);
    expect(r.status).toBe(409);
    expect(((await r.json()) as any).conflitos.map((x: any) => x.itemId)).toEqual([b1.id]); // só o que diverge
    expect(itensDa('33').map((i: any) => i.revisado)).toEqual([0, 0, 0]); // nem o b2 foi conferido
    // Trocar todas (sem `desde`): a de julho passa a 1101, sem o complemento do CFOP antigo.
    r = await conferirItens(b1.nota_id, [b1.id, b2.id], { anteriores: 'igualar' });
    expect(await r.json()).toEqual({ ok: true, conferidos: 2, divergentes: [] });
    expect(db.consultar(`SELECT cfop_novo, complemento, cfop_origem FROM itens WHERE id = '${a1.id}'`))
      .toEqual([{ cfop_novo: '1101', complemento: null, cfop_origem: 'manual:igualado' }]);
    expect(db.consultar(`SELECT valor_antes, valor_depois FROM auditoria WHERE entidade_id = '${a1.id}' AND campo = 'complemento'`))
      .toEqual([{ valor_antes: '002', valor_depois: null }]);
    expect(produtosComDoisCfops()).toEqual([]);

    // Aplicar um CFOP na nota toda: os três produtos têm história com outro CFOP.
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'c.xml', conteudo: noMes('44', '08') }]);
    const c = itensDa('44');
    const aplicar = (extra: Record<string, unknown> = {}) =>
      req(`/api/notas/${c[0].nota_id}/aplicar-cfop`, { method: 'POST', body: JSON.stringify({ cfop: '1556', itens: c.map((i: any) => i.id), ...extra }) });
    r = await aplicar();
    expect(r.status).toBe(409);
    expect(((await r.json()) as any).conflitos).toHaveLength(3);
    expect(itensDa('44').map((i: any) => i.cfop_novo)).not.toContain('1556');
    // Deixar todas: nada muda nas anteriores, todas ficam marcadas, e a nota grava.
    expect((await aplicar({ anteriores: 'manter' })).status).toBe(200);
    expect(itensDa('44').map((i: any) => i.cfop_novo)).toEqual(['1556', '1556', '1556']);
    expect(itensDa('11').map((i: any) => [i.cfop_novo, i.cfop_excecao])).toEqual([['1101', 1], ['1102', 1], ['1102', 1]]);
    expect(produtosComDoisCfops()).toEqual([]);
  });

  it('17/11 (um produto, um CFOP): só a mesma empresa, nota valendo e o mesmo CFOP que veio; duas linhas iguais na mesma nota', async () => {
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'a.xml', conteudo: noMes('11', '07') }]);
    const [a1] = itensDa('11');
    await digitar(a1.id, '1102');
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'b.xml', conteudo: noMes('33', '08') }]);
    const [b1] = itensDa('33');
    const nota1 = a1.nota_id;

    // Outra empresa (Taís: "peça de carro é 1556 na Filomena e 1102 na mecânica"): não compara.
    const outra = await repo.criarEmpresa({ cnpj: '11444777000161', razaoSocial: 'MECANICA TESTE', uf: 'SC', perfil: 'revenda' });
    db.consultar(`UPDATE notas SET empresa_id = '${outra}' WHERE id = '${nota1}'`);
    expect((await digitar(b1.id, '1556')).status).toBe(200);
    db.consultar(`UPDATE notas SET empresa_id = '${empresaId}' WHERE id = '${nota1}'`);
    db.consultar(`UPDATE itens SET cfop_novo = '1102', cfop_origem = 'perfil', revisado = 0 WHERE id = '${b1.id}'`);

    // Nota cancelada não conta.
    db.consultar(`UPDATE notas SET cancelada_em = '2026-08-20T00:00:00Z' WHERE id = '${nota1}'`);
    expect((await digitar(b1.id, '1556')).status).toBe(200);
    db.consultar(`UPDATE notas SET cancelada_em = NULL WHERE id = '${nota1}'`);
    db.consultar(`UPDATE itens SET cfop_novo = '1102', cfop_origem = 'perfil', revisado = 0 WHERE id = '${b1.id}'`);

    // O mesmo produto numa nota de ajuste (5949) é outro par produto + operação (22/09): não compara.
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'c.xml', conteudo: comCfop('44', '5949') }]);
    const [c1] = itensDa('44');
    expect((await digitar(c1.id, '1556')).status).toBe(200);

    // Linha que ninguém decidiu (palpite) não segura ninguém: a nota 33 está só com o palpite.
    expect(linha(b1.id)).toMatchObject({ revisado: 0, cfop_origem: 'perfil' });

    // Duas linhas do mesmo produto na mesma nota, com CFOPs diferentes, conferidas juntas: recusa e explica.
    const dupla = noMes('55', '08').replace('<cProd>7892</cProd>', '<cProd>7891</cProd>');
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'd.xml', conteudo: dupla }]);
    const [d1, d2] = itensDa('55');
    db.consultar(`UPDATE itens SET cfop_novo = '1102', cfop_origem = 'perfil', revisado = 0 WHERE id = '${d1.id}'`);
    db.consultar(`UPDATE itens SET cfop_novo = '1101', cfop_origem = 'perfil', revisado = 0 WHERE id = '${d2.id}'`);
    const r = await conferirItens(d1.nota_id, [d1.id, d2.id]);
    expect(r.status).toBe(409);
    const corpo = await r.json() as any;
    expect(corpo.codigo).toBeUndefined();
    expect(corpo.erro).toContain('os itens 1 e 2 são o mesmo produto');
    expect(itensDa('55').map((i: any) => i.revisado)).toEqual([0, 0, 0]);
  });

  it('17/11 (um produto, um CFOP): em sequências sorteadas de digitar, conferir, aplicar e escolher, nunca sobra produto com dois CFOPs sem decisão', async () => {
    const meses = ['06', '07', '08', '08', '09', '09'];
    const sufixos = ['11', '22', '33', '44', '55', '66'];
    await importarArquivos(repo, r2 as any, empresaId, sufixos.map((sfx, k) => ({ nome: `${sfx}.xml`, conteudo: noMes(sfx, meses[k]!) })));
    const notas = sufixos.map((sfx) => itensDa(sfx));
    expect(notas.every((n) => n.length === 3)).toBe(true);
    // Sorteio com semente: se falhar, falha sempre igual.
    let semente = 20261117;
    const sorte = (n: number) => { // mulberry32
      semente = (semente + 0x6d2b79f5) >>> 0;
      let t = semente;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return (((t ^ (t >>> 14)) >>> 0) % n);
    };
    const CFOPS_TESTE = ['1101', '1102', '1556'];
    const escolhas = [{ anteriores: 'igualar' }, { anteriores: 'manter' }, { anteriores: 'igualar', desde: '2026-08' }, null];
    let perguntas = 0;
    for (let passo = 0; passo < 400; passo++) {
      const itens = notas[sorte(notas.length)]!;
      const item = itens[sorte(3)]!;
      const cfop = CFOPS_TESTE[sorte(3)]!;
      const acao = sorte(4);
      const fazer = (extra: Record<string, unknown> = {}) =>
        acao === 0 ? conferirItens(item.nota_id, [item.id], extra)
          : acao === 1 ? req(`/api/notas/${item.nota_id}/aplicar-cfop`, { method: 'POST', body: JSON.stringify({ cfop, itens: itens.map((i: any) => i.id), ...extra }) })
            : acao === 2 ? req(`/api/itens/${item.id}/desconferir`, { method: 'POST' })
              : digitar(item.id, cfop, extra);
      let r = await fazer();
      if (r.status === 409) {
        expect(((await r.json()) as any).codigo, `passo ${passo}`).toBe('outro-cfop');
        perguntas += 1;
        const escolha = escolhas[sorte(escolhas.length)];
        if (escolha) { r = await fazer(escolha); expect(r.status, `passo ${passo}`).toBe(200); }
      } else {
        expect(r.status, `passo ${passo}`).toBe(200);
      }
      expect(produtosComDoisCfops(), `depois do passo ${passo}`).toEqual([]);
    }
    expect(perguntas).toBeGreaterThan(15); // o sorteio de fato passou pela trava
  });

  it('15/10: "vieram prontas" conta só o que veio de regra do próprio produto (não a de NCM) e ainda vale', async () => {
    const lista = async () => (await (await req(`/api/empresas/${empresaId}/notas`)).json()) as any[];
    const mesmoNcm = (sufixo: string) => comCfop(sufixo, '5102').replace('<NCM>34022000</NCM>', '<NCM>22021000</NCM>');
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'a.xml', conteudo: mesmoNcm('11') }]);
    // Ela trata só os itens 1 e 2. O 3 (mesmo NCM do 2) fica sem decisão própria.
    const [a1, a2] = itensDa('11');
    await corrigir(a1.id, '1101'); await corrigir(a2.id, '1102');
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'b.xml', conteudo: mesmoNcm('33') }]);
    const nota = (await lista()).find((n: any) => n.chave.endsWith('33'));
    // 1 e 2 vieram de regra do próprio produto; o 3, do NCM (outro produto): não conta.
    expect(nota).toMatchObject({ total_itens: 3, itens_revisados: 0, itens_prontos: 2 });
    // Ela trata o item 3 numa terceira nota: agora todos vêm prontos.
    await corrigir(itensDa('11')[2].id, '1556');
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'c.xml', conteudo: mesmoNcm('44') }]);
    expect((await lista()).find((n: any) => n.chave.endsWith('44'))).toMatchObject({ total_itens: 3, itens_prontos: 3 });
  });

  it('15/10 (Fanta): o nome dado a um produto não passa para outro com o mesmo NCM, nem para o fornecedor inteiro', async () => {
    /* Cucina, 28/09: a Taís deu à Fanta o nome "FANTA LAR LATA"; Coca Zero, Sprites e o
       Guaraná de outro fornecedor (mesmo NCM 22021000) passaram a vir com esse nome. */
    const mesmoNcm = (sufixo: string) => comCfop(sufixo, '5102').replace('<NCM>34022000</NCM>', '<NCM>22021000</NCM>');
    const nomear = (itemId: string, nome: string, escopo?: string) => req(`/api/itens/${itemId}`, {
      method: 'PATCH', body: JSON.stringify({ mudancas: [{ campo: 'descricao', valor: nome }], ...(escopo ? { escopo } : {}) }),
    });
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'a.xml', conteudo: mesmoNcm('11') }]);
    expect((await nomear(itensDa('11')[1].id, 'FANTA LAR LATA')).status).toBe(200);
    // "Aplicar a todo o fornecedor" um nome também não vira regra do fornecedor.
    expect((await nomear(itensDa('11')[0].id, 'CHOCOLATE AO LEITE 200G', 'fornecedor')).status).toBe(200);
    // Próxima nota: o próprio produto vem com o nome dela; o outro do mesmo NCM, com o do fornecedor.
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'b.xml', conteudo: mesmoNcm('33') }]);
    const [b1, b2, b3] = itensDa('33');
    expect(b2.x_prod_novo).toBe('FANTA LAR LATA');
    expect(b3.x_prod_novo).toBe('DET LIQ NEUTRO 500ML');
    expect(b1.x_prod_novo).toBe('CHOC AO LEITE PT 200G');
    // Outro fornecedor, mesmo NCM: o nome do fornecedor dele.
    const outroFornecedor = mesmoNcm('44').replaceAll('83646984003044', '12345678000195').replace('<cProd>7892</cProd>', '<cProd>1003</cProd>');
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'c.xml', conteudo: outroFornecedor }]);
    expect(itensDa('44')[1].x_prod_novo).toBe('REFRIG COLA 2L');
    // Nenhuma regra de nome fora do próprio produto.
    expect(db.consultar(`SELECT nivel FROM regras WHERE campo = 'descricao' AND nivel NOT IN (1, 2, 3)`)).toEqual([]);
  });

  it('15/10 (Fanta): os nomes que vieram de outro produto voltam ao certo, com a trilha, e o conferido continua conferido', async () => {
    const mesmoNcm = (sufixo: string) => comCfop(sufixo, '5102').replace('<NCM>34022000</NCM>', '<NCM>22021000</NCM>');
    await importarArquivos(repo, r2 as any, empresaId, [
      { nome: 'a.xml', conteudo: mesmoNcm('11') }, { nome: 'b.xml', conteudo: mesmoNcm('33') }, { nome: 'c.xml', conteudo: mesmoNcm('44') },
    ]);
    // Ela ensinou o nome do próprio refrigerante (regra do produto, nível 1).
    await req(`/api/itens/${itensDa('11')[1].id}`, { method: 'PATCH', body: JSON.stringify({ mudancas: [{ campo: 'descricao', valor: 'REFRIGERANTE COLA 2L' }] }) });
    // Como estava em produção: regras de nome pelo NCM, gravadas pelo motor antigo e desligadas pela 0030.
    const legado = (id: string, nivel: number, chave: string) => db.consultar(
      `INSERT INTO regras (id, tenant_id, empresa_id, nivel, chave, campo, valor, usos, acertos, erros, erros_seguidos, confianca, ativa, suspeita, criada_em)
       VALUES (?, 'alfa', ?, ?, ?, 'descricao', 'FANTA LAR LATA', 1, 0, 0, 0, 0.5, 0, 0, '2026-09-28T14:59:13.000Z')`, id, empresaId, nivel, chave);
    legado('r-ncm4', 4, '83646984003044|22021000');
    legado('r-ncm6', 6, '22021000');
    const [, b2, b3] = itensDa('33');
    const [, , c3] = itensDa('44');
    // b2: o próprio refrigerante, não conferido, com o nome vindo do NCM.
    db.consultar(`UPDATE itens SET x_prod_novo = 'FANTA LAR LATA', x_prod_origem = 'regra:r-ncm6', confianca = 'media' WHERE id = ?`, b2.id);
    // b3: o detergente, já conferido (01/10) com o nome da Fanta.
    db.consultar(`UPDATE itens SET x_prod_novo = 'FANTA LAR LATA', x_prod_origem = 'regra:r-ncm4', revisado = 1, revisado_por = 'u1', revisado_em = '2026-10-01T17:14:06.000Z' WHERE id = ?`, b3.id);
    // c3: alguém DIGITOU esse nome: não entra na correção.
    db.consultar(`UPDATE itens SET x_prod_novo = 'FANTA LAR LATA', x_prod_origem = 'manual' WHERE id = ?`, c3.id);
    const cfopsAntes = db.consultar(`SELECT id, cfop_novo, cfop_origem FROM itens ORDER BY id`);

    const base = `/api/empresas/${empresaId}/nomes-de-outro-produto`;
    const previa = await (await req(base)).json() as any;
    expect(previa.trocamNome).toBe(2);
    const porItem = Object.fromEntries(previa.itens.map((x: any) => [x.itemId, x]));
    expect(porItem[b2.id]).toMatchObject({ nomeAtual: 'FANTA LAR LATA', nomeCerto: 'REFRIGERANTE COLA 2L', comoFica: 'nome ensinado para o próprio produto', conferido: false });
    expect(porItem[b3.id]).toMatchObject({ nomeAtual: 'FANTA LAR LATA', nomeCerto: 'DET LIQ NEUTRO 500ML', comoFica: 'nome do fornecedor', conferido: true });
    expect(porItem[c3.id]).toBeUndefined();
    // A prévia não muda nada.
    expect(db.consultar(`SELECT x_prod_novo FROM itens WHERE id = ?`, b3.id)).toEqual([{ x_prod_novo: 'FANTA LAR LATA' }]);

    const r = await (await req(`${base}/corrigir`, { method: 'POST', body: '{}' })).json() as any;
    expect(r).toMatchObject({ ok: true, itens: 2, nomesTrocados: 2 });
    const item = (id: string) => db.consultar(`SELECT x_prod_novo, x_prod_origem, revisado, revisado_em FROM itens WHERE id = ?`, id)[0] as any;
    expect(item(b2.id)).toMatchObject({ x_prod_novo: 'REFRIGERANTE COLA 2L', revisado: 0 });
    expect(item(b2.id).x_prod_origem).toMatch(/^regra:/);
    expect(item(b3.id)).toMatchObject({ x_prod_novo: 'DET LIQ NEUTRO 500ML', x_prod_origem: 'importacao', revisado: 1, revisado_em: '2026-10-01T17:14:06.000Z' });
    expect(item(c3.id)).toMatchObject({ x_prod_novo: 'FANTA LAR LATA', x_prod_origem: 'manual' });
    expect(db.consultar(`SELECT id, cfop_novo, cfop_origem FROM itens ORDER BY id`)).toEqual(cfopsAntes);
    // Cada troca na trilha, com o nome de antes; a cadeia continua inteira.
    const t = await (await req(`/api/itens/${b3.id}/trilha`)).json() as any[];
    expect(t.find((e: any) => e.origem === 'correcao:nome-de-outro-produto')).toMatchObject({ campo: 'descricao', valor_antes: 'FANTA LAR LATA', valor_depois: 'DET LIQ NEUTRO 500ML' });
    expect((await new Auditoria(db as any, SEED).verificarCadeia('alfa')).ok).toBe(true);
    // As regras dela continuam no banco (desligadas), e rodar de novo não acha mais nada.
    expect(db.consultar(`SELECT id, ativa FROM regras WHERE id IN ('r-ncm4', 'r-ncm6') ORDER BY id`)).toEqual([{ id: 'r-ncm4', ativa: 0 }, { id: 'r-ncm6', ativa: 0 }]);
    expect((await (await req(base)).json() as any).itens).toEqual([]);
  });

  it('15/10 (verificação): todo nome tratado ou foi digitado ou veio de regra do próprio produto; o resto aparece como erro', async () => {
    const mesmoNcm = (sufixo: string) => comCfop(sufixo, '5102').replace('<NCM>34022000</NCM>', '<NCM>22021000</NCM>');
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'a.xml', conteudo: mesmoNcm('11') }]);
    const nomear = (id: string, nome: string) =>
      req(`/api/itens/${id}`, { method: 'PATCH', body: JSON.stringify({ mudancas: [{ campo: 'descricao', valor: nome }] }) });
    const [a1, a2, a3] = itensDa('11');
    await nomear(a1.id, 'CHOCOLATE AO LEITE 200G'); // digitado, parecido com o do fornecedor
    await nomear(a2.id, 'REFRIGERANTE COLA 2L');    // digitado; vira regra do próprio produto
    await nomear(a3.id, '1');                       // digitado, nada a ver com o do fornecedor
    // Na nota b, o refrigerante vem com o nome ensinado (regra do próprio produto).
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'b.xml', conteudo: mesmoNcm('33') }]);
    const [b1, b2, b3] = itensDa('33');
    expect(b2.x_prod_novo).toBe('REFRIGERANTE COLA 2L');
    // Erros fabricados: regra que não existe, regra de CFOP, regra de nome de OUTRO produto.
    const regraCfop = (db.consultar(`SELECT id FROM regras WHERE campo = 'cfop' LIMIT 1`)[0] as any)?.id
      ?? (await corrigir(a1.id, '1101'), (db.consultar(`SELECT id FROM regras WHERE campo = 'cfop' LIMIT 1`)[0] as any).id);
    const regraDoA2 = (db.consultar(`SELECT id FROM regras WHERE campo = 'descricao' AND nivel = 1 AND valor = 'REFRIGERANTE COLA 2L'`)[0] as any).id;
    db.consultar(`UPDATE itens SET x_prod_novo = 'QUALQUER', x_prod_origem = 'regra:nao-existe' WHERE id = ?`, b1.id);
    db.consultar(`UPDATE itens SET x_prod_novo = 'QUALQUER', x_prod_origem = ? WHERE id = ?`, `regra:${regraCfop}`, b3.id);
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'c.xml', conteudo: mesmoNcm('44') }]);
    const [c1] = itensDa('44');
    db.consultar(`UPDATE itens SET x_prod_novo = 'REFRIGERANTE COLA 2L', x_prod_origem = ? WHERE id = ?`, `regra:${regraDoA2}`, c1.id);

    const v = await (await req(`/api/empresas/${empresaId}/nomes/verificacao`)).json() as any;
    expect(v.digitados).toBe(3);
    expect(v.doProprioProduto).toBe(3); // b2, e c2 e c3 (nota c, com os nomes que ela ensinou)
    const motivos = Object.fromEntries(v.erros.map((e: any) => [e.itemId, e.motivo]));
    expect(motivos[b1.id]).toBe('a regra que deu o nome não existe mais');
    expect(motivos[b3.id]).toMatch(/regra de cfop/);
    expect(motivos[c1.id]).toBe('a regra que deu o nome é de outro código ou fornecedor');
    expect(v.erros).toHaveLength(3);
    // O "1" que ela digitou e a linha que herdou esse nome do próprio produto.
    expect(v.paraConferir.map((x: any) => x.itemId).sort()).toEqual([a3.id, itensDa('44')[2].id].sort());
    expect(v.comNomeTratado).toBe(9);
  });

  it('15/10 (tela nova em teste): com o cabeçalho da v2 nada é gravado e abrir a nota não muda palpite', async () => {
    const v2 = { 'X-Tela': 'v2-teste' };
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'a.xml', conteudo: comCfop('11', '5102') }]);
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'b.xml', conteudo: comCfop('33', '5102') }]);
    const [a1] = itensDa('11');
    const [b1] = itensDa('33');
    const antes = db.consultar(`SELECT id, cfop_novo, cfop_origem, x_prod_novo, revisado FROM itens ORDER BY id`);
    const trilhaAntes = (db.consultar(`SELECT COUNT(*) AS n FROM auditoria`)[0] as any).n;
    // Gravar pela v2 em teste: recusado antes de qualquer rota.
    const tentativas = [
      req(`/api/itens/${a1.id}`, { method: 'PATCH', headers: v2, body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor: '1556' }] }) }),
      req(`/api/notas/${a1.nota_id}/conferir`, { method: 'POST', headers: v2, body: '{}' }),
      req(`/api/itens/${a1.id}/desconferir`, { method: 'POST', headers: v2 }),
      req(`/api/notas/${a1.nota_id}/aplicar-cfop`, { method: 'POST', headers: v2, body: JSON.stringify({ cfop: '1556', itens: [a1.id] }) }),
      req(`/api/notas/${a1.nota_id}`, { method: 'DELETE', headers: v2 }),
      req(`/api/empresas/${empresaId}/nomes-de-outro-produto/corrigir`, { method: 'POST', headers: v2, body: '{}' }),
    ];
    for (const r of await Promise.all(tentativas)) {
      expect(r.status).toBe(403);
      expect(await r.json()).toMatchObject({ modoTeste: true });
    }
    expect(db.consultar(`SELECT id, cfop_novo, cfop_origem, x_prod_novo, revisado FROM itens ORDER BY id`)).toEqual(antes);
    expect((db.consultar(`SELECT COUNT(*) AS n FROM auditoria`)[0] as any).n).toBe(trilhaAntes);
    // Pela tela de sempre ela ensina 1101 no item da nota a...
    expect((await corrigir(a1.id, '1101')).status).toBe(200);
    // ...e a nota b, aberta pela v2 em teste, fica como estava (leitura funciona normalmente).
    const lida = await req(`/api/notas/${b1.nota_id}`, { headers: v2 });
    expect(lida.status).toBe(200);
    expect((await lida.json() as any).itens.find((i: any) => i.id === b1.id).cfop_novo).toBe(b1.cfop_novo);
    expect((db.consultar(`SELECT cfop_novo FROM itens WHERE id = ?`, b1.id)[0] as any).cfop_novo).toBe(b1.cfop_novo);
    // Pela tela de sempre, abrir atualiza o palpite, como antes.
    await req(`/api/notas/${b1.nota_id}`);
    expect((db.consultar(`SELECT cfop_novo FROM itens WHERE id = ?`, b1.id)[0] as any).cfop_novo).toBe('1101');
  });

  it('13/10: a mesma regra criada por duas gravações simultâneas não estoura a unicidade, e a fixada continua mandando', async () => {
    const criar = (valor: string, fixada = false) => [{ tipo: 'criar' as const, nivel: 4 as const, chave: '83646984003044|04039000#5102', campo: 'cfop' as const, valor, fixada }];
    // As duas leem "não existe" antes de qualquer uma gravar - é a corrida do D1.
    await Promise.all([repo.aplicarAprendizado(empresaId, criar('1101')), repo.aplicarAprendizado(empresaId, criar('1102'))]);
    const ler = () => db.consultar(`SELECT valor, fixada FROM regras WHERE empresa_id = ? AND nivel = 4`, empresaId) as any[];
    expect(ler()).toHaveLength(1);

    await repo.aplicarAprendizado(empresaId, criar('1101', true));
    await Promise.all([repo.aplicarAprendizado(empresaId, criar('1556')), repo.aplicarAprendizado(empresaId, criar('1556'))]);
    expect(ler()).toEqual([{ valor: '1101', fixada: 1 }]);

    // Os caminhos em lote (conferir e "salvar padrão de todos") também.
    const lote = (valor: string) => [{ acao: criar(valor)[0]!, valor }];
    await Promise.all([repo.aprenderEmLote(empresaId, lote('1102') as any), repo.aprenderEmLote(empresaId, lote('1102') as any)]);
    expect(ler()).toEqual([{ valor: '1101', fixada: 1 }]);
  });
});

describe('migração 0012: regras de CFOP refeitas com o CFOP de saída na chave', () => {
  /* Simula o banco de produção de 22/09: regras no formato antigo (sem '#'), uma
     delas fixada, e itens que a Taís conferiu — o pudim em 5102 (1101) e o mesmo
     pudim numa nota de ajuste em 5949 (1949). Aplica a 0012 de novo e confere. */
  const SQL_0012 = readFileSync(new URL('../migrations/0012_regra_cfop_por_operacao.sql', import.meta.url), 'utf8');

  it('as antigas ficam inativas (não somem), as novas nascem por operação, e a fixada continua fixada', async () => {
    const empresaId = await repo.criarEmpresa({ cnpj: '11222333000181', razaoSocial: 'SAILOR', uf: 'SC', perfil: 'revenda' });
    const comCfop = (s: string, c: string) => outraNota(XML, s).replace(/<CFOP>\d{4}<\/CFOP>/g, `<CFOP>${c}</CFOP>`);
    await importarArquivos(repo, r2 as any, empresaId, [
      { nome: 'compra.xml', conteudo: comCfop('11', '5102') },
      { nome: 'ajuste.xml', conteudo: comCfop('22', '5949') },
      { nome: 'palpite.xml', conteudo: comCfop('33', '5102') },
    ]);
    const nota = (s: string) => (db.consultar(`SELECT id FROM notas WHERE chave LIKE '%${s}'`)[0] as any).id;
    // Ela conferiu a compra (1101) no dia 17 e o ajuste (1949) no dia 18. A nota ...33 ficou no palpite, sem ninguém olhar.
    db.consultar(`UPDATE itens SET cfop_novo='1101', revisado=1, revisado_em='2026-09-17T10:00:00Z', cfop_origem='manual' WHERE nota_id=?`, nota('11'));
    db.consultar(`UPDATE itens SET cfop_novo='1949', revisado=1, revisado_em='2026-09-18T10:00:00Z', cfop_origem='manual' WHERE nota_id=?`, nota('22'));
    db.consultar(`UPDATE itens SET cfop_novo='1556', revisado=0, cfop_origem='perfil' WHERE nota_id=?`, nota('33'));

    // O estado antigo: regras sem o CFOP de saída. A última gravação (o ajuste) venceu.
    db.consultar(`DELETE FROM regras`);
    const item1 = db.consultar(`SELECT * FROM itens WHERE nota_id=? AND n_item=1`, nota('11'))[0] as any;
    const antigaBase = `83646984003044|${String(item1.c_prod).toUpperCase()}`;
    db.consultar(`INSERT INTO regras (id, tenant_id, empresa_id, nivel, chave, campo, valor, usos, acertos, confianca, criada_em, fixada, fixada_em)
                  VALUES ('velha-fix','alfa',?,1,?,'cfop','1101',2,2,0.75,'2026-09-17',1,'2026-09-17T10:00:00Z')`, empresaId, antigaBase);
    db.consultar(`INSERT INTO regras (id, tenant_id, empresa_id, nivel, chave, campo, valor, usos, acertos, confianca, criada_em)
                  VALUES ('velha-ncm','alfa',?,6,?,'cfop','1949',1,1,0.66,'2026-09-18')`, empresaId, String(item1.ncm));
    db.consultar(`INSERT INTO regras (id, tenant_id, empresa_id, nivel, chave, campo, valor, criada_em)
                  VALUES ('desc','alfa',?,1,?,'descricao','PUDIM','2026-09-18')`, empresaId, antigaBase);
    const itensAntes = JSON.stringify(db.consultar('SELECT * FROM itens ORDER BY id'));

    (db as any).db.exec(SQL_0012);

    // Nada do trabalho dela mudou.
    expect(JSON.stringify(db.consultar('SELECT * FROM itens ORDER BY id'))).toBe(itensAntes);
    // As antigas de CFOP ficam, inativas. A de descrição não é tocada.
    expect((db.consultar(`SELECT ativa FROM regras WHERE id='velha-ncm'`)[0] as any).ativa).toBe(0);
    expect((db.consultar(`SELECT ativa FROM regras WHERE id='velha-fix'`)[0] as any).ativa).toBe(0);
    expect((db.consultar(`SELECT ativa FROM regras WHERE id='desc'`)[0] as any).ativa).toBe(1);

    const nova = (nivel: number, chave: string) =>
      db.consultar(`SELECT * FROM regras WHERE ativa=1 AND campo='cfop' AND nivel=? AND chave=?`, nivel, chave)[0] as any;
    // Produto: uma regra por operação.
    expect(nova(1, `${antigaBase}#5102`)).toMatchObject({ valor: '1101', fixada: 1, fixada_em: '2026-09-17T10:00:00Z' });
    expect(nova(1, `${antigaBase}#5949`)).toMatchObject({ valor: '1949', fixada: 0 });
    // NCM de qualquer fornecedor: o 1949 fica preso ao 5949.
    expect(nova(6, `${item1.ncm}#5949`).valor).toBe('1949');
    expect(nova(6, `${item1.ncm}#5102`).valor).toBe('1101');
    // Palpite que ninguém conferiu não virou regra.
    expect(db.consultar(`SELECT * FROM regras WHERE ativa=1 AND campo='cfop' AND valor='1556'`)).toHaveLength(0);

    // E o motor, com as regras refeitas, sugere certo numa nota nova de cada tipo.
    await importarArquivos(repo, r2 as any, empresaId, [
      { nome: 'compra2.xml', conteudo: comCfop('44', '5102') },
      { nome: 'ajuste2.xml', conteudo: comCfop('55', '5949') },
    ]);
    const cfopDe = (s: string) => (db.consultar(`SELECT cfop_novo FROM itens WHERE nota_id=? ORDER BY n_item`, nota(s)) as any[]).map((i) => i.cfop_novo);
    expect(new Set(cfopDe('44'))).toEqual(new Set(['1101']));
    expect(new Set(cfopDe('55'))).toEqual(new Set(['1949']));
  });
});

describe('migração 0028: regras de ICMS por regime — o Presumido volta ao que era antes de 13/10', () => {
  /* 13/10: a Taís trocou regras pensando no Simples e mudou para todas as empresas.
     A 0028 separa por regime e reconstrói o Presumido pela trilha de auditoria. */
  const SQL_0018 = readFileSync(new URL('../migrations/0018_regras_icms.sql', import.meta.url), 'utf8');
  const SQL_0028 = readFileSync(new URL('../migrations/0028_regras_icms_por_regime.sql', import.meta.url), 'utf8');

  it('Presumido e Simples por fora como antes de 13/10 (com quem mudou antes), Simples tudo em Outras, trilha intacta', () => {
    const exec = (sql: string) => (db as any).db.exec(sql);
    exec('DROP TABLE regras_icms');
    exec(SQL_0018); // a tabela antiga, com os 30 da planilha
    const trilha = (quando: string, quem: string, cfop: string, antes: string | null, depois: string) => db.consultar(
      `INSERT INTO auditoria (tenant_id, quando, usuario_id, acao, entidade, entidade_id, campo, valor_antes, valor_depois, origem, hash)
       VALUES ('alfa', ?, ?, ?, 'regra_icms', ?, 'regra', ?, ?, 'manual', 'h')`, quando, quem, antes ? 'alterar' : 'criar', cfop, antes, depois);
    const gravar = (cfop: string, regra: string, quando: string, quem: string) => db.consultar(
      `INSERT INTO regras_icms (tenant_id, cfop, regra, atualizado_em, atualizado_por) VALUES ('alfa', ?, ?, ?, ?)
       ON CONFLICT (tenant_id, cfop) DO UPDATE SET regra = excluded.regra, atualizado_em = excluded.atualizado_em, atualizado_por = excluded.atualizado_por`,
      cfop, regra, quando, quem);
    // 29/09: a Bruna pôs o 1556 em Outras (vale, é de antes).
    gravar('1556', 'outras', '2026-09-29T14:52:00.000Z', 'u-bruna'); trilha('2026-09-29T14:52:00.000Z', 'u-bruna', '1556', 'manter', 'outras');
    // 13/10: a Taís mexe pensando no Simples.
    gravar('1117', 'outras', '2026-10-13T17:30:10.000Z', 'u1'); trilha('2026-10-13T17:30:10.000Z', 'u1', '1117', 'manter', 'outras');
    gravar('1102', 'outras', '2026-10-13T17:30:20.000Z', 'u1'); trilha('2026-10-13T17:30:20.000Z', 'u1', '1102', 'manter', 'outras');
    gravar('1102', 'manter', '2026-10-13T17:31:00.000Z', 'u1'); trilha('2026-10-13T17:31:00.000Z', 'u1', '1102', 'outras', 'manter');
    gravar('1556', 'manter', '2026-10-13T17:32:00.000Z', 'u1'); trilha('2026-10-13T17:32:00.000Z', 'u1', '1556', 'outras', 'manter');
    gravar('1933', 'outras', '2026-10-13T17:33:00.000Z', 'u1'); trilha('2026-10-13T17:33:00.000Z', 'u1', '1933', null, 'outras');
    const trilhaAntes = JSON.stringify(db.consultar('SELECT * FROM auditoria ORDER BY id'));

    exec(SQL_0028);

    const regra = (grupo: string, cfop: string) => db.consultar(
      `SELECT regra, atualizado_em, atualizado_por FROM regras_icms WHERE tenant_id = 'alfa' AND grupo = ? AND cfop = ?`, grupo, cfop)[0] as any;
    expect(regra('presumido', '1117')).toEqual({ regra: 'manter', atualizado_em: '2026-09-28T00:00:00.000Z', atualizado_por: null });
    expect(regra('presumido', '1102')).toEqual({ regra: 'manter', atualizado_em: '2026-09-28T00:00:00.000Z', atualizado_por: null });
    expect(regra('presumido', '1556')).toEqual({ regra: 'outras', atualizado_em: '2026-09-29T14:52:00.000Z', atualizado_por: 'u-bruna' });
    expect(regra('presumido', '1403')).toMatchObject({ regra: 'outras', atualizado_por: null });
    expect(regra('presumido', '1933')).toMatchObject({ regra: 'outras' }); // criado em 13/10: fica
    for (const cfop of ['1117', '1102', '1556', '1403', '1933', '1101']) {
      expect(regra('simples_fora', cfop), cfop).toEqual(regra('presumido', cfop));
      expect(regra('simples', cfop).regra, cfop).toBe('outras');
    }
    const n = (grupo: string) => (db.consultar(`SELECT COUNT(*) AS n FROM regras_icms WHERE grupo = ?`, grupo)[0] as any).n;
    expect([n('presumido'), n('simples'), n('simples_fora')]).toEqual([31, 31, 31]);
    expect(JSON.stringify(db.consultar('SELECT * FROM auditoria ORDER BY id'))).toBe(trilhaAntes);
  });
});

describe('migração 0030: regras de nome que não são do próprio produto ficam desligadas, não apagadas', () => {
  const SQL_0030 = readFileSync(new URL('../migrations/0030_nome_so_do_proprio_produto.sql', import.meta.url), 'utf8');
  it('desliga descrição dos níveis 4, 5 e 6; o resto continua como estava', () => {
    db.consultar(`INSERT INTO empresas (id, tenant_id, cnpj, razao_social, criado_em) VALUES ('e1', 'alfa', '11222333000181', 'CUCINA TESTE', '2026-09-01')`);
    const regra = (id: string, nivel: number, campo: string) => db.consultar(
      `INSERT INTO regras (id, tenant_id, empresa_id, nivel, chave, campo, valor, usos, acertos, erros, erros_seguidos, confianca, ativa, suspeita, criada_em)
       VALUES (?, 'alfa', 'e1', ?, ?, ?, 'X', 1, 0, 0, 0, 0.5, 1, 0, '2026-09-28')`, id, nivel, `k${id}`, campo);
    regra('d1', 1, 'descricao'); regra('d3', 3, 'descricao'); regra('d4', 4, 'descricao'); regra('d5', 5, 'descricao'); regra('d6', 6, 'descricao');
    regra('c4', 4, 'cfop'); regra('c6', 6, 'cfop');
    (db as any).db.exec(SQL_0030);
    expect(db.consultar(`SELECT id, ativa FROM regras ORDER BY id`)).toEqual([
      { id: 'c4', ativa: 1 }, { id: 'c6', ativa: 1 },
      { id: 'd1', ativa: 1 }, { id: 'd3', ativa: 1 }, { id: 'd4', ativa: 0 }, { id: 'd5', ativa: 0 }, { id: 'd6', ativa: 0 },
    ]);
  });
});

describe('migração 0014: o "é sempre assim" que só tinha aparecido em nota de ajuste volta para a compra', () => {
  /* Conferência em produção, 22/09: na Sailor, touca e luva da OESA fixadas em 1556 e
     canela em 1101 só tinham vindo numa nota de ajuste 5949, lançada 1949. A 0012
     refez "#5949 = 1949" e o padrão fixado dela sumiu da compra normal. */
  const SQL_0012 = readFileSync(new URL('../migrations/0012_regra_cfop_por_operacao.sql', import.meta.url), 'utf8');
  const SQL_0014 = readFileSync(new URL('../migrations/0014_fixadas_voltam_na_compra.sql', import.meta.url), 'utf8');

  it('recria o fixado em #5102, não toca no ajuste nem em decisão dela numa compra, e a próxima compra vem com o padrão', async () => {
    const empresaId = await repo.criarEmpresa({ cnpj: '11222333000181', razaoSocial: 'SAILOR', uf: 'SC', perfil: 'revenda' });
    const comCfop = (s: string, c: string) => outraNota(XML, s).replace(/<CFOP>\d{4}<\/CFOP>/g, `<CFOP>${c}</CFOP>`);
    await importarArquivos(repo, r2 as any, empresaId, [
      { nome: 'ajuste.xml', conteudo: comCfop('22', '5949') },
      { nome: 'compra.xml', conteudo: comCfop('11', '5102') },
    ]);
    const nota = (s: string) => (db.consultar(`SELECT id FROM notas WHERE chave LIKE '%${s}'`)[0] as any).id;
    const itens = db.consultar(`SELECT * FROM itens WHERE nota_id=? ORDER BY n_item`, nota('22')) as any[];
    const base = (i: any) => `83646984003044|${String(i.c_prod).toUpperCase()}`;
    // Ajuste lançado 1949 por ela. Na compra, só o item 2 foi decidido por ela (1102); o resto é palpite.
    db.consultar(`UPDATE itens SET cfop_novo='1949', revisado=1, revisado_em='2026-09-18T10:00:00Z', cfop_origem='manual' WHERE nota_id=?`, nota('22'));
    db.consultar(`UPDATE itens SET cfop_novo='1101', revisado=0, cfop_origem='perfil' WHERE nota_id=?`, nota('11'));
    db.consultar(`UPDATE itens SET cfop_novo='1102', revisado=1, revisado_em='2026-09-19T10:00:00Z', cfop_origem='manual' WHERE nota_id=? AND n_item=2`, nota('11'));
    // Estado de antes da 0012: os itens 1 e 2 fixados (sem o CFOP de saída na chave).
    db.consultar(`DELETE FROM regras`);
    db.consultar(`INSERT INTO regras (id, tenant_id, empresa_id, nivel, chave, campo, valor, usos, acertos, confianca, criada_em, fixada, fixada_por, fixada_em)
                  VALUES ('fix-1','alfa',?,1,?,'cfop','1556',2,2,0.75,'2026-09-15','1',?,'2026-09-15T10:00:00Z')`, empresaId, base(itens[0]), 'u1');
    db.consultar(`INSERT INTO regras (id, tenant_id, empresa_id, nivel, chave, campo, valor, usos, acertos, confianca, criada_em, fixada, fixada_em)
                  VALUES ('fix-2','alfa',?,1,?,'cfop','1556',2,2,0.75,'2026-09-15','1','2026-09-15T10:00:00Z')`, empresaId, base(itens[1]));
    const itensAntes = JSON.stringify(db.consultar('SELECT * FROM itens ORDER BY id'));

    (db as any).db.exec(SQL_0012);
    const regra = (chave: string) => db.consultar(`SELECT * FROM regras WHERE ativa=1 AND campo='cfop' AND nivel=1 AND chave=?`, chave)[0] as any;
    expect(regra(`${base(itens[0])}#5102`)).toBeUndefined();  // o problema visto em produção

    (db as any).db.exec(SQL_0014);
    (db as any).db.exec(SQL_0014);                              // rodar de novo não duplica nem muda nada

    expect(JSON.stringify(db.consultar('SELECT * FROM itens ORDER BY id'))).toBe(itensAntes);
    expect(regra(`${base(itens[0])}#5102`)).toMatchObject({ valor: '1556', fixada: 1, fixada_por: 'u1', fixada_em: '2026-09-15T10:00:00Z' });
    expect(regra(`${base(itens[0])}#5949`)).toMatchObject({ valor: '1949', fixada: 0 });      // o ajuste continua 1949
    expect(regra(`${base(itens[1])}#5102`)).toMatchObject({ valor: '1102' });                 // decisão dela numa compra vence
    expect(db.consultar(`SELECT * FROM regras WHERE chave LIKE '%#5102' AND nivel=1 AND chave=?`, `${base(itens[0])}#5102`)).toHaveLength(1);
    expect((db.consultar(`SELECT ativa, observacao FROM regras WHERE id='fix-1'`)[0] as any)).toMatchObject({ ativa: 0 });
    expect((db.consultar(`SELECT observacao FROM regras WHERE id='fix-1'`)[0] as any).observacao).toContain('[0014]');
    expect((db.consultar(`SELECT observacao FROM regras WHERE id='fix-2'`)[0] as any).observacao).not.toContain('[0014]');

    // A próxima compra normal traz o padrão fixado dela, e diz de onde veio.
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'compra2.xml', conteudo: comCfop('44', '5102') }]);
    const novo = db.consultar(`SELECT * FROM itens WHERE nota_id=? AND n_item=1`, nota('44'))[0] as any;
    expect(novo.cfop_novo).toBe('1556');
    const origem = String(novo.cfop_origem).slice('regra:'.length);
    expect((db.consultar(`SELECT fixada FROM regras WHERE id=?`, origem)[0] as any).fixada).toBe(1);
  });
});

describe('relatório no formato do livro de entradas: valor contábil, ICMS e analítico por CFOP', () => {
  /* Áudios da Taís, 22/09: o total do relatório (R$ 10.351,25) não fechava com o de
     "Notas recebidas" (R$ 10.393,68) — R$ 42,43 de frete e outras despesas de duas
     notas. E "só um CFOP fechou": ela precisa abrir o CFOP e ver as notas, com ICMS. */

  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;

  let ck = '';
  let empresaId = '';
  const req = (c: string) => app.fetch(new Request(`http://x${c}`, { headers: { Cookie: ck } }), ambiente());
  const json = async (c: string) => (await req(c)).json() as Promise<any>;

  /** Como a nota da SOS: frete 19,98 e outras 3,86 no item 1, e o vNF inclui os dois. */
  const comFrete = (sufixo: string) =>
    outraNota(XML, sufixo)
      .replace('<vProd>85.00</vProd>', '<vProd>85.00</vProd><vFrete>19.98</vFrete><vOutro>3.86</vOutro>')
      .replace('<vNF>289.00</vNF>', '<vNF>312.84</vNF>');

  beforeEach(async () => {
    const l = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'contadora@alfacontabil.net', senha: 'uma frase de senha longa' }),
    }), ambiente());
    ck = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;
    empresaId = await repo.criarEmpresa({ cnpj: '11222333000181', razaoSocial: 'SAILOR', uf: 'SC', perfil: 'industrializacao' });
    await importarArquivos(repo, r2 as any, empresaId, [
      { nome: 'a.xml', conteudo: comFrete('11') },
      { nome: 'b.xml', conteudo: outraNota(XML, '22') },
    ]);
    // Ela tratou: na nota ...11 o item 1 foi para 1556; o resto ficou 1101.
    db.consultar(`UPDATE itens SET cfop_novo = '1101'`);
    db.consultar(`UPDATE itens SET cfop_novo = '1556' WHERE n_item = 1 AND nota_id = (SELECT id FROM notas WHERE chave LIKE '%11')`);
  });

  it('o total do relatório por CFOP fecha com o total das notas (vNF) — o caso dos R$ 42,43 da Sailor', async () => {
    const r = await json(`/api/empresas/${empresaId}/relatorios/cfop?competencia=2026-08`);
    const somaVNF = (db.consultar(`SELECT SUM(valor_total) AS v FROM notas`)[0] as any).v;
    expect(r.totais.valorContabil).toBeCloseTo(somaVNF, 2);
    expect(r.totais.valorContabil).toBeCloseTo(289 + 312.84, 2);
    expect(r.totais.valor).toBeCloseTo(289 * 2, 2); // só produtos: a diferença é exatamente frete + outras
    expect(r.totais.valorContabil - r.totais.valor).toBeCloseTo(23.84, 2);
    // O frete caiu no CFOP do item que o carrega.
    const l1556 = r.linhas.find((l: any) => l.cfop === '1556');
    expect(l1556).toMatchObject({ notas: 1, itens: 1 });
    expect(l1556.valorContabil).toBeCloseTo(85 + 23.84, 2);
    expect(l1556.icms).toBeCloseTo(15.3, 2);
    expect(r.totais.icms).toBeCloseTo((15.3 + 6.91) * 2, 2);
    expect(r.totais.notas).toBe(2);
  });

  it('clicar no CFOP: as notas dele, somando só os itens daquele CFOP', async () => {
    const r = await json(`/api/empresas/${empresaId}/relatorios/notas?competencia=2026-08&cfop=1101`);
    expect(r.notas).toHaveLength(2);
    const comDois = r.notas.find((n: any) => n.itens === 2);   // a nota ...11: um item foi para 1556
    expect(comDois.valorContabil).toBeCloseTo(165.6 + 38.4, 2);
    expect(comDois.valorNota).toBeCloseTo(312.84, 2);             // a nota inteira, para ela ver que há outro CFOP
    const soma = r.notas.reduce((s: number, n: any) => s + n.valorContabil, 0);
    const sint = await json(`/api/empresas/${empresaId}/relatorios/cfop?competencia=2026-08`);
    expect(soma).toBeCloseTo(sint.linhas.find((l: any) => l.cfop === '1101').valorContabil, 2);
  });

  it('planilha analítica: um item por linha, filtrável por CFOP, e o total bate com o sintético', async () => {
    const resp = await req(`/api/empresas/${empresaId}/relatorios/analitico?competencia=2026-08&cfop=1556&formato=csv`);
    expect(resp.headers.get('content-disposition')).toContain('relatorio-analitico-11222333000181-2026-08-cfop-1556.csv');
    const linhas = (await resp.text()).trim().split('\r\n');
    expect(linhas[0]).toContain('Número;Série;Fornecedor');
    expect(linhas[0]).toContain('Valor contábil;Base de cálculo ICMS;ICMS');
    expect(linhas).toHaveLength(3); // cabeçalho + 1 item + TOTAL
    expect(linhas[1]).toContain(';1556;');
    expect(linhas[1]).toContain(';19,98;');       // frete na coluna dele
    expect(linhas[1]).toContain(';108,84;');      // valor contábil do item
    const todos = (await (await req(`/api/empresas/${empresaId}/relatorios/analitico?competencia=2026-08&formato=csv`)).text()).trim().split('\r\n');
    expect(todos).toHaveLength(1 + 6 + 1);
  });

  it('notas importadas antes desta versão: os valores são lidos do XML guardado, sem tocar no original', async () => {
    const antes = await json(`/api/empresas/${empresaId}/relatorios/cfop?competencia=2026-08`);
    db.consultar(`UPDATE itens SET v_frete = NULL, v_outro = NULL, v_icms = NULL, valor_contabil = NULL, valores_lidos = 0`);
    const xmlAntes = JSON.stringify([...r2.objetos.entries()]);
    expect(r2.objetos.size).toBe(2);
    const depois = await json(`/api/empresas/${empresaId}/relatorios/cfop?competencia=2026-08`);
    expect(depois.totais).toEqual(antes.totais);
    expect(db.consultar(`SELECT * FROM itens WHERE valores_lidos = 0`)).toHaveLength(0);
    expect(JSON.stringify([...r2.objetos.entries()])).toBe(xmlAntes);
  });

  // ---- tela de tratamento (áudios de 22/09, 15h23–15h30): valor contábil por item e total por CFOP da nota
  const idDa = (sufixo: string) =>
    (db.consultar(`SELECT id FROM notas WHERE chave LIKE '%${sufixo}'`)[0] as any).id as string;

  it('abrir a nota: cada item traz o valor contábil, e o rodapé soma por CFOP só daquela nota', async () => {
    const r = await json(`/api/notas/${idDa('11')}`);
    const item1 = r.itens.find((i: any) => i.n_item === 1);
    expect(item1.valor_total).toBeCloseTo(85, 2);          // a coluna "Valor" continua sendo o produto
    expect(item1.valor_contabil).toBeCloseTo(108.84, 2);   // ao lado: produto + frete + outras
    const t = r.totaisCfop;
    expect(t.linhas.map((l: any) => l.cfop)).toEqual(['1101', '1556']);
    const l1556 = t.linhas.find((l: any) => l.cfop === '1556');
    expect(l1556).toMatchObject({ itens: 1 });
    expect(l1556.valor).toBeCloseTo(85, 2);
    expect(l1556.valorContabil).toBeCloseTo(108.84, 2);
    expect(t.linhas.find((l: any) => l.cfop === '1101').valorContabil).toBeCloseTo(204, 2);
    expect(t.totais.valor).toBeCloseTo(289, 2);
    expect(t.totais.valorContabil).toBeCloseTo(312.84, 2);  // fecha com o vNF
    expect(t.valorNota).toBeCloseTo(312.84, 2);
    expect(t.diferenca).toBe(0);
    expect(t.valoresLidos).toBe(true);
  });

  it('o rodapé da nota usa a mesma conta do relatório por CFOP', async () => {
    const nota = (await json(`/api/notas/${idDa('11')}`)).totaisCfop;
    const outra = (await json(`/api/notas/${idDa('22')}`)).totaisCfop;
    const rel = await json(`/api/empresas/${empresaId}/relatorios/cfop?competencia=2026-08`);
    for (const l of rel.linhas) {
      const soma = [nota, outra].flatMap((t: any) => t.linhas).filter((x: any) => x.cfop === l.cfop)
        .reduce((s: number, x: any) => s + x.valorContabil, 0);
      expect(soma).toBeCloseTo(l.valorContabil, 2);
    }
  });

  it('trocar o CFOP de um item move o valor dele no rodapé', async () => {
    const id = idDa('11');
    const item2 = (db.consultar(`SELECT id FROM itens WHERE nota_id = '${id}' AND n_item = 2`)[0] as any).id;
    const resp = await app.fetch(new Request(`http://x/api/itens/${item2}`, {
      method: 'PATCH', headers: { Cookie: ck, 'content-type': 'application/json' },
      body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor: '1556' }] }),
    }), ambiente());
    expect(resp.status).toBe(200);
    const t = (await json(`/api/notas/${id}`)).totaisCfop;
    expect(t.linhas.find((l: any) => l.cfop === '1556').itens).toBe(2);
    expect(t.totais.valorContabil).toBeCloseTo(312.84, 2);  // o total da nota não muda
  });

  it('nota importada antes desta versão: abrir lê frete e despesas do XML guardado, sem mexer no que ela fez', async () => {
    const id = idDa('11');
    db.consultar(`UPDATE itens SET revisado = 1 WHERE nota_id = '${id}' AND n_item = 1`);
    db.consultar(`UPDATE itens SET v_frete = NULL, v_outro = NULL, valor_contabil = NULL, valores_lidos = 0 WHERE nota_id = '${id}'`);
    const decisoes = () => JSON.stringify(db.consultar(`SELECT n_item, cfop_novo, x_prod_novo, revisado, cfop_origem FROM itens WHERE nota_id = '${id}' ORDER BY n_item`));
    const antes = decisoes();
    const trilha = (db.consultar(`SELECT COUNT(*) AS n FROM auditoria`)[0] as any).n;
    const xml = JSON.stringify([...r2.objetos.entries()]);
    const r = await json(`/api/notas/${id}`);
    expect(r.itens.find((i: any) => i.n_item === 1).valor_contabil).toBeCloseTo(108.84, 2);
    expect(r.totaisCfop.diferenca).toBe(0);
    expect(db.consultar(`SELECT * FROM itens WHERE nota_id = '${id}' AND valores_lidos = 0`)).toHaveLength(0);
    expect(decisoes()).toBe(antes);
    expect((db.consultar(`SELECT COUNT(*) AS n FROM auditoria`)[0] as any).n).toBe(trilha);
    expect(JSON.stringify([...r2.objetos.entries()])).toBe(xml);
  });

  it('sem o XML original guardado: a tela avisa que o valor contábil está incompleto, e não inventa frete', async () => {
    const id = idDa('11');
    db.consultar(`UPDATE notas SET r2_original = NULL WHERE id = '${id}'`);
    db.consultar(`UPDATE itens SET v_frete = NULL, v_outro = NULL, valor_contabil = NULL, valores_lidos = 0 WHERE nota_id = '${id}'`);
    const r = await json(`/api/notas/${id}`);
    expect(r.totaisCfop.valoresLidos).toBe(false);
    expect(r.totaisCfop.totais.valorContabil).toBeCloseTo(289, 2);   // cai para o valor do produto
    expect(r.totaisCfop.diferenca).toBeCloseTo(23.84, 2);             // e a diferença fica à mostra
  });

  it('CFOP malformado é recusado, e "notas" exige o CFOP', async () => {
    expect((await req(`/api/empresas/${empresaId}/relatorios/notas?competencia=2026-08`)).status).toBe(400);
    expect((await req(`/api/empresas/${empresaId}/relatorios/analitico?competencia=2026-08&cfop=x1'`)).status).toBe(400);
  });
});

describe('25/09: PDF da nota, regime e responsáveis da empresa', () => {
  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;
  let ck = '';
  const req = (c: string, o: RequestInit = {}) =>
    app.fetch(new Request(`http://x${c}`, {
      ...o, headers: { 'content-type': 'application/json', Cookie: ck, ...(o.headers ?? {}) },
    }), ambiente());
  const json = async (c: string, o: RequestInit = {}) => (await req(c, o)).json() as Promise<any>;
  const subir = async (empresaId: string, xml: string) => {
    const fd = new FormData();
    fd.append('arquivos', new File([xml], 'n.xml', { type: 'text/xml' }));
    const r = await app.fetch(new Request(`http://x/api/empresas/${empresaId}/importar`, { method: 'POST', body: fd, headers: { Cookie: ck } }), ambiente());
    return (await r.json()) as any;
  };
  let empresaId = '';
  beforeEach(async () => {
    const l = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'contadora@alfacontabil.net', senha: 'uma frase de senha longa' }),
    }), ambiente());
    ck = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;
    empresaId = (await json('/api/empresas', {
      // Sem liberar para todos (22/10): estes testes partem de empresa sem ninguém vinculado.
      method: 'POST', body: JSON.stringify({ cnpj: '11222333000181', razaoSocial: 'ITALIANA', uf: 'SC', perfil: 'revenda', regime: 'simples', liberarParaTodos: false }),
    })).id;
  });

  it('PDF da nota: DANFE do XML original, com chave, código de barras e itens do fornecedor', async () => {
    await subir(empresaId, XML);
    const nota = (db.consultar('SELECT id FROM notas')[0] as any).id;
    // Trata um item: o DANFE continua mostrando o que o fornecedor emitiu.
    const itens = (await json(`/api/notas/${nota}`)).itens;
    await req(`/api/itens/${itens[0].id}`, { method: 'PATCH', body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor: '1556' }, { campo: 'descricao', valor: 'NOME TRATADO' }] }) });
    const r = await req(`/api/notas/${nota}/danfe`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('text/html');
    const html = await r.text();
    expect(html).toContain('DANFE');
    expect(html).toContain(CHAVE_ORIGINAL.replace(/(\d{4})(?=\d)/g, '$1 '));
    expect(html).toContain('<svg');
    expect(html).toContain('A. ANGELONI &amp; CIA LTDA');
    expect(html).toContain('<title>NF-e 504767 - A. ANGELONI &amp; CIA LTDA</title>');
    expect(html).toContain('289,00');
    expect(html).not.toContain('NOME TRATADO');
    expect(html).not.toContain('1556');
    expect(html).not.toContain('NOTA CANCELADA');
    // Cancelada no sistema: sai com o carimbo.
    await req(`/api/notas/${nota}/cancelada`, { method: 'POST', body: JSON.stringify({ cancelada: true, motivo: 'teste' }) });
    expect(await (await req(`/api/notas/${nota}/danfe`)).text()).toContain('NOTA CANCELADA');
    // Sem login, não abre.
    const semLogin = await app.fetch(new Request(`http://x/api/notas/${nota}/danfe`), ambiente());
    expect(semLogin.status).toBe(401);
  });

  it('ler a sessão é UMA ida ao banco (antes eram 4, ~0,5 s em toda tela)', async () => {
    let idas = 0;
    const oPrepare = (db as any).prepare.bind(db);
    const oBatch = (db as any).batch.bind(db);
    (db as any).prepare = (sql: string) => {
      const st = oPrepare(sql);
      for (const m of ['all', 'run', 'first'] as const) {
        const o = st[m]?.bind(st);
        if (o) st[m] = (...a: any[]) => { idas += 1; return o(...a); };
      }
      return st;
    };
    (db as any).batch = (cs: any[]) => { idas += 1; return oBatch(cs); };
    try {
      const r = await req('/api/eu');
      expect(r.status).toBe(200);
      expect(idas).toBe(1);
    } finally {
      (db as any).prepare = oPrepare;
      (db as any).batch = oBatch;
    }
    // E continua recusando sessão revogada.
    db.consultar('UPDATE sessoes SET revogada = 1');
    expect((await req('/api/eu')).status).toBe(401);
  });

  it('28/09: marcar produto "não fechou", filtrar só eles e baixar a planilha só deles', async () => {
    await subir(empresaId, outraNota(XML, '61'));
    const comp = '2026-08';
    const base = `/api/empresas/${empresaId}/relatorios/produtos?competencia=${comp}`;
    let rel = await json(base);
    expect(rel.naoFecharam).toBe(0);
    const refri = rel.linhas.find((l: any) => /REFRIG/.test(l.descricao));
    const marca = (descricao: string, unidade: string, naoFechou: boolean, competencia = comp) =>
      req(`/api/empresas/${empresaId}/relatorios/produtos/marca`, {
        method: 'PUT', body: JSON.stringify({ competencia, descricao, unidade, naoFechou }),
      });
    // Maiúscula/espaço diferentes caem na mesma linha.
    expect(((await (await marca(` ${refri.descricao.toLowerCase()} `, refri.unidade, true)).json()) as any).mudou).toBe(true);
    expect(((await (await marca(refri.descricao, refri.unidade, true)).json()) as any).mudou).toBe(false);
    rel = await json(base);
    expect(rel.naoFecharam).toBe(1);
    const marcada = rel.linhas.find((l: any) => l.descricao === refri.descricao);
    expect(marcada).toMatchObject({ naoFechou: true, naoFechouPor: 'Contadora' });
    expect(rel.linhas.filter((l: any) => l.naoFechou)).toHaveLength(1);
    // Só os que não fecharam: tela e planilha.
    const so = await json(`${base}&soNaoFechou=1`);
    expect(so.linhas).toHaveLength(1);
    expect(so.totais.valor).toBe(refri.valor);
    const csv = await (await req(`${base}&soNaoFechou=1&formato=csv`)).text();
    expect(csv).toContain(refri.descricao);
    expect(csv).not.toMatch(/CHOC/);
    // Outro mês não herda a marca.
    expect((await json(`/api/empresas/${empresaId}/relatorios/produtos?competencia=2026-07`)).naoFecharam).toBe(0);
    // Fica na trilha, e desmarcar volta.
    expect(db.consultar(`SELECT * FROM auditoria WHERE campo = 'produto_nao_fechou'`)).toHaveLength(1);
    await marca(refri.descricao, refri.unidade, false);
    expect((await json(base)).naoFecharam).toBe(0);
    expect(db.consultar(`SELECT * FROM auditoria WHERE campo = 'produto_nao_fechou'`)).toHaveLength(2);
    // Competência precisa ser um mês.
    expect((await marca(refri.descricao, refri.unidade, true, '2026')).status).toBe(400);
    // Apagar a empresa leva as marcas junto.
    await marca(refri.descricao, refri.unidade, true);
    const cnpj = (await json('/api/empresas')).find((e: any) => e.id === empresaId).cnpj;
    await req(`/api/empresas/${empresaId}?confirmar=${cnpj}`, { method: 'DELETE' });
    expect(db.consultar('SELECT * FROM produtos_nao_fecharam')).toHaveLength(0);
  });

  it('29/09: nota de ESTORNO (entrada emitida por terceiro) fica fora das entradas e aparece em destaque', async () => {
    await subir(empresaId, outraNota(XML, '74'));
    const r = await subir(empresaId, outraNota(XML, '75', [['<tpNF>1</tpNF>', '<tpNF>0</tpNF>']]));
    expect(r.importadas).toBe(1);
    expect(r.arquivos[0].estorno).toBe(true);
    expect(r.arquivos[0].motivo).toMatch(/ESTORNO/);
    const n75 = db.consultar(`SELECT tp_nf, estorno FROM notas WHERE numero = '504775'`)[0] as any;
    expect(n75).toMatchObject({ tp_nf: '0', estorno: 1 });
    expect((db.consultar(`SELECT tp_nf, estorno FROM notas WHERE numero = '504774'`)[0] as any)).toMatchObject({ tp_nf: '1', estorno: 0 });
    const base = `/api/empresas/${empresaId}/relatorios`;
    const cfop = await json(`${base}/cfop?competencia=2026-08`);
    expect(cfop.totais.notas).toBe(1);
    expect(cfop.estornos.map((e: any) => e.numero)).toEqual(['504775']);
    expect((await json(`${base}/produtos?competencia=2026-08`)).estornos).toHaveLength(1);
    const an = await json(`${base}/analitico?competencia=2026-08`);
    expect(new Set(an.linhas.map((l: any) => l.numero))).toEqual(new Set(['504774']));
    expect(an.estornos).toHaveLength(1);
    // no período sem ele, a lista vem vazia
    expect((await json(`${base}/cfop?competencia=2026-08&ate=2026-08-01`)).estornos).toHaveLength(0);
    // a lista de notas traz a marca, para a tela destacar
    const lista = await json(`/api/empresas/${empresaId}/notas`);
    expect((lista.notas ?? lista).find((n: any) => n.numero === '504775').estorno).toBe(1);
  });

  it('29/09: entrada emitida pela PRÓPRIA empresa não é estorno', async () => {
    const propria = outraNota(XML, '76', [
      ['<tpNF>1</tpNF>', '<tpNF>0</tpNF>'],
      ['<emit><CNPJ>83646984003044</CNPJ>', '<emit><CNPJ>11222333000181</CNPJ>'],
      ['<dest><CNPJ>11222333000181</CNPJ>', '<dest><CNPJ>83646984003044</CNPJ>'],
    ]);
    const r = await subir(empresaId, propria);
    expect(r.importadas).toBe(1);
    expect(r.arquivos[0].estorno).toBeUndefined();
    expect((db.consultar(`SELECT estorno FROM notas WHERE numero = '504776'`)[0] as any).estorno).toBe(0);
  });

  it('29/09: período de emissão nos relatórios — de/até recorta CFOP, produto, analítico e notas do CFOP', async () => {
    const em = (d: string): [string, string] => ['<dhEmi>2026-08-14T09:31:00-03:00</dhEmi>', `<dhEmi>2026-08-${d}T09:31:00-03:00</dhEmi>`];
    await subir(empresaId, outraNota(XML, '71', [em('05')]));
    await subir(empresaId, outraNota(XML, '72', [em('15')]));
    await subir(empresaId, outraNota(XML, '73', [em('25')]));
    const base = `/api/empresas/${empresaId}/relatorios`;
    const tudo = await json(`${base}/cfop?competencia=2026-08`);
    const ate20 = await json(`${base}/cfop?competencia=2026-08&de=2026-08-01&ate=2026-08-20`);
    expect(ate20.periodo).toEqual({ de: '2026-08-01', ate: '2026-08-20' });
    expect(ate20.totais.notas).toBe(2);
    expect(tudo.totais.notas).toBe(3);
    expect(ate20.totais.valorContabil).toBeCloseTo((tudo.totais.valorContabil * 2) / 3, 2);
    // só "de", e as duas pontas contam
    expect((await json(`${base}/cfop?competencia=2026-08&de=2026-08-15`)).totais.notas).toBe(2);
    expect((await json(`${base}/cfop?competencia=2026-08&ate=2026-08-05`)).totais.notas).toBe(1);
    // os outros relatórios seguem o mesmo recorte
    const lin = (await json(`${base}/analitico?competencia=2026-08&de=2026-08-10&ate=2026-08-20`)).linhas;
    expect(new Set(lin.map((l: any) => l.numero))).toEqual(new Set(['504772']));
    const cfop = tudo.linhas[0].cfop;
    expect((await json(`${base}/notas?competencia=2026-08&cfop=${cfop}&ate=2026-08-15`)).notas).toHaveLength(2);
    const prod = await json(`${base}/produtos?competencia=2026-08&de=2026-08-20`);
    expect(prod.totais.valor).toBeCloseTo((await json(`${base}/produtos?competencia=2026-08`)).totais.valor / 3, 2);
    // planilha leva o período no nome do arquivo
    const r = await req(`${base}/cfop?competencia=2026-08&de=2026-08-01&ate=2026-08-20&formato=csv`);
    expect(r.headers.get('content-disposition')).toContain('-emissao-2026-08-01-a-2026-08-20.csv');
    // data errada ou invertida é recusada
    expect((await req(`${base}/cfop?competencia=2026-08&de=01/08/2026`)).status).toBe(400);
    expect((await req(`${base}/cfop?competencia=2026-08&de=2026-08-20&ate=2026-08-01`)).status).toBe(400);
  });

  it('28/09: regras de ICMS — CFOP em "outras" sai com base e ICMS zerados e o valor em Outras', async () => {
    // Desde 13/10 a regra é por regime; aqui, a coluna do Presumido.
    db.consultar(`UPDATE empresas SET regime = 'presumido' WHERE id = ?`, empresaId);
    await subir(empresaId, outraNota(XML, '62'));
    const nota = (db.consultar('SELECT id FROM notas')[0] as any).id;
    const itens = (await json(`/api/notas/${nota}`)).itens;
    // Dá base e ICMS aos itens para a regra ter o que zerar.
    db.consultar(`UPDATE itens SET v_bc_icms = valor_total, v_icms = ROUND(valor_total * 0.17, 2) WHERE nota_id = '${nota}'`);
    const aplicar = (cfop: string, ids: string[]) => req(`/api/notas/${nota}/aplicar-cfop`, { method: 'POST', body: JSON.stringify({ cfop, itens: ids }) });
    await aplicar('1949', [itens[0].id]);
    await aplicar('1102', [itens[1].id, itens[2].id]);
    const base = `/api/empresas/${empresaId}/relatorios/cfop?competencia=2026-08`;
    let rel = await json(base);
    const l1949 = rel.linhas.find((l: any) => l.cfop === '1949');
    const l1102 = rel.linhas.find((l: any) => l.cfop === '1102');
    expect(l1949).toMatchObject({ regra: 'outras', baseIcms: 0, icms: 0 });
    expect(l1949.outras).toBe(l1949.valorContabil);
    expect(l1949.baseIcmsXml).toBeGreaterThan(0);
    expect(l1102).toMatchObject({ regra: 'manter', outras: 0 });
    expect(l1102.baseIcms).toBeGreaterThan(0);
    expect(rel.totais.outras).toBe(l1949.valorContabil);
    expect(rel.totais.baseIcms).toBe(l1102.baseIcms);
    // As notas do CFOP seguem a mesma regra.
    const notas = await json(`/api/empresas/${empresaId}/relatorios/notas?competencia=2026-08&cfop=1949`);
    expect(notas.regra).toBe('outras');
    expect(notas.notas[0]).toMatchObject({ baseIcms: 0, icms: 0, outras: notas.notas[0].valorContabil });
    // O relatório "Por nota" (analítico em JSON) traz as regras para a tela aplicar item a item.
    const analitico = await json(`/api/empresas/${empresaId}/relatorios/analitico?competencia=2026-08`);
    expect(analitico.regras['1949']).toBe('outras');
    expect(analitico.regras['1102']).toBe('manter');
    expect(analitico.canceladas).toBe(0);
    expect(analitico.linhas.map((l: any) => l.n_item)).toEqual([1, 2, 3]);
    // Trocar a regra muda o relatório na hora; nada é gravado no item.
    expect((await req('/api/regras-icms/1102', { method: 'PUT', body: JSON.stringify({ regra: 'outras', grupo: 'presumido' }) })).status).toBe(200);
    rel = await json(base);
    expect(rel.linhas.find((l: any) => l.cfop === '1102')).toMatchObject({ regra: 'outras', baseIcms: 0, icms: 0 });
    expect(db.consultar(`SELECT COUNT(*) AS n FROM itens WHERE v_bc_icms > 0`)[0].n).toBe(3);
    expect(db.consultar(`SELECT * FROM auditoria WHERE entidade = 'regra_icms'`)).toHaveLength(1);
    // A lista vem da planilha dela (30 CFOPs), uma vez por regime.
    const lista = (await json('/api/regras-icms')).regras;
    expect(lista).toHaveLength(90);
    const de = (grupo: string, cfop: string) => lista.find((r: any) => r.grupo === grupo && r.cfop === cfop).regra;
    expect(de('presumido', '1556')).toBe('manter');
    expect(de('presumido', '1403')).toBe('outras');
    expect(de('simples', '1101')).toBe('outras');
    expect(de('simples_fora', '1101')).toBe('manter');
    // CFOP de saída não entra; regra ou regime desconhecido é recusado; sem regime também.
    expect((await req('/api/regras-icms/5102', { method: 'PUT', body: JSON.stringify({ regra: 'outras', grupo: 'presumido' }) })).status).toBe(400);
    expect((await req('/api/regras-icms/1102', { method: 'PUT', body: JSON.stringify({ regra: 'zerar', grupo: 'presumido' }) })).status).toBe(400);
    expect((await req('/api/regras-icms/1102', { method: 'PUT', body: JSON.stringify({ regra: 'outras', grupo: 'real' }) })).status).toBe(400);
    expect((await req('/api/regras-icms/1102', { method: 'PUT', body: JSON.stringify({ regra: 'outras' }) })).status).toBe(400);
  });

  it('13/10: a regra de ICMS é a do regime da empresa — mexer no Simples não muda o Presumido', async () => {
    /* Áudio da Taís: "as minhas empresas do presumido, eu tenho que manter a alíquota,
       e as minhas empresas do simples, eu tenho que deixar em outras (...) eu mudei
       tudo agora e vi que mudou tudo pra todos". */
    await subir(empresaId, outraNota(XML, '64'));
    const nota = (db.consultar('SELECT id FROM notas')[0] as any).id;
    db.consultar(`UPDATE itens SET v_bc_icms = valor_total, v_icms = ROUND(valor_total * 0.17, 2) WHERE nota_id = '${nota}'`);
    const itens = (await json(`/api/notas/${nota}`)).itens;
    await req(`/api/notas/${nota}/aplicar-cfop`, { method: 'POST', body: JSON.stringify({ cfop: '1102', itens: itens.map((i: any) => i.id) }) });
    const base = `/api/empresas/${empresaId}/relatorios/cfop?competencia=2026-08`;
    const regra1102 = async () => (await json(base)).linhas.find((l: any) => l.cfop === '1102').regra;
    const regime = (r: string | null) => db.consultar(`UPDATE empresas SET regime = ? WHERE id = ?`, r, empresaId);

    // Como começa: Presumido, Lucro Real e sem regime mantêm; Simples (integral, híbrido
    // e o antigo sem classificar) vai para Outras; Simples por fora começa igual ao Presumido.
    for (const [r, esperado] of [['presumido', 'manter'], ['real', 'manter'], [null, 'manter'], ['simples_integral', 'outras'],
      ['simples_hibrido', 'outras'], ['simples', 'outras'], ['simples_fora', 'manter']] as const) {
      regime(r);
      expect(await regra1102(), String(r)).toBe(esperado);
    }
    // Mudar a coluna do Simples por fora não mexe no Presumido nem no Simples.
    expect((await req('/api/regras-icms/1102', { method: 'PUT', body: JSON.stringify({ regra: 'outras', grupo: 'simples_fora' }) })).status).toBe(200);
    expect(await regra1102()).toBe('outras');
    regime('presumido');
    expect(await regra1102()).toBe('manter');
    // Mudar a do Simples não mexe no Presumido nem no Simples por fora.
    expect((await req('/api/regras-icms/1102', { method: 'PUT', body: JSON.stringify({ regra: 'manter', grupo: 'simples' }) })).status).toBe(200);
    expect(await regra1102()).toBe('manter');
    regime('simples_integral');
    expect(await regra1102()).toBe('manter');
    regime('simples_fora');
    expect(await regra1102()).toBe('outras');
    // Cada troca fica na trilha, com o regime.
    expect((db.consultar(`SELECT campo FROM auditoria WHERE entidade = 'regra_icms' ORDER BY id`) as any[]).map((a) => a.campo))
      .toEqual(['regra:simples_fora', 'regra:simples']);
  });

  it('28/09: total por CFOP da nota traz base e ICMS (somando os itens)', async () => {
    await subir(empresaId, outraNota(XML, '63'));
    const nota = (db.consultar('SELECT id FROM notas')[0] as any).id;
    db.consultar(`UPDATE itens SET v_bc_icms = valor_total, v_icms = ROUND(valor_total * 0.12, 2), valores_lidos = 1 WHERE nota_id = '${nota}'`);
    const t = (await json(`/api/notas/${nota}`)).totaisCfop;
    const itens = db.consultar(`SELECT v_bc_icms, v_icms FROM itens WHERE nota_id = '${nota}'`) as any[];
    const soma = (k: string) => Math.round(itens.reduce((a, i) => a + Number(i[k]), 0) * 100) / 100;
    expect(t.totais.baseIcms).toBe(soma('v_bc_icms'));
    expect(t.totais.icms).toBe(soma('v_icms'));
    expect(t.linhas.reduce((a: number, l: any) => a + l.icms, 0)).toBeCloseTo(soma('v_icms'), 2);
  });

  it('regime: grava no cadastro e na edição, e aparece na lista', async () => {
    let e = (await json('/api/empresas')).find((x: any) => x.id === empresaId);
    expect(e.regime).toBe('simples');
    await req(`/api/empresas/${empresaId}`, { method: 'PATCH', body: JSON.stringify({ regime: 'simples_hibrido' }) });
    expect((await json('/api/empresas')).find((x: any) => x.id === empresaId).regime).toBe('simples_hibrido');
    await req(`/api/empresas/${empresaId}`, { method: 'PATCH', body: JSON.stringify({ regime: 'presumido' }) });
    e = (await json('/api/empresas')).find((x: any) => x.id === empresaId);
    expect(e.regime).toBe('presumido');
  });

  it('responsáveis: mais de uma pessoa por empresa, quem vê tudo vem travado', async () => {
    for (const [id, nome] of [['u2', 'Auxiliar'], ['u3', 'Analista']]) {
      await db.prepare('INSERT INTO usuarios (id, tenant_id, email, nome, senha_hash, criado_em) VALUES (?,?,?,?,?,?)')
        .bind(id, 'alfa', `${id}@alfacontabil.net`, nome, 'x', new Date().toISOString()).run();
      await db.prepare('INSERT INTO usuario_papeis (usuario_id, papel_id) VALUES (?,?)').bind(id, 'papel-operador').run();
    }
    await db.prepare('INSERT INTO sessoes (id, usuario_id, criada_em, expira_em, revogada) VALUES (?,?,?,?,0)')
      .bind('s-u2', 'u2', new Date().toISOString(), new Date(Date.now() + 3600e3).toISOString()).run().catch(() => undefined);
    let r = await json(`/api/empresas/${empresaId}/responsaveis`);
    const por = (id: string) => r.usuarios.find((u: any) => u.id === id);
    expect(por('u1')).toMatchObject({ todas: true });
    expect(por('u2')).toMatchObject({ vinculado: false, todas: false });

    expect((await json(`/api/empresas/${empresaId}/responsaveis`, { method: 'PUT', body: JSON.stringify({ usuarios: ['u2', 'u3'] }) })).mudou).toBe(2);
    r = await json(`/api/empresas/${empresaId}/responsaveis`);
    expect(por('u2').vinculado && por('u3').vinculado).toBe(true);
    // O mesmo vínculo da tela de usuário.
    expect((await json('/api/usuarios/u2')).empresas).toEqual([empresaId]);
    // Tirar um não mexe no outro, e fica na trilha.
    await req(`/api/empresas/${empresaId}/responsaveis`, { method: 'PUT', body: JSON.stringify({ usuarios: ['u3'] }) });
    expect(db.consultar(`SELECT usuario_id FROM usuario_empresas WHERE empresa_id = '${empresaId}'`)).toEqual([{ usuario_id: 'u3' }]);
    expect(db.consultar(`SELECT campo FROM auditoria WHERE entidade = 'empresa' AND campo = 'responsaveis'`)).toHaveLength(2);
    // Mudar o vínculo não desloga a pessoa (09/11): o acesso é relido a cada requisição.
    expect(db.consultar(`SELECT revogada FROM sessoes WHERE id = 's-u2'`)).toEqual([{ revogada: 0 }]);
    // Usuário de fora do escritório não entra.
    expect((await req(`/api/empresas/${empresaId}/responsaveis`, { method: 'PUT', body: JSON.stringify({ usuarios: ['zzz'] }) })).status).toBe(404);
    // Sem permissão de editar usuários, não altera.
    db.consultar(`DELETE FROM papel_permissoes WHERE papel_id = 'papel-admin' AND permissao = 'usuarios.editar'`);
    const l = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'contadora@alfacontabil.net', senha: 'uma frase de senha longa' }),
    }), ambiente());
    ck = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;
    expect((await req(`/api/empresas/${empresaId}/responsaveis`, { method: 'PUT', body: JSON.stringify({ usuarios: [] }) })).status).toBe(403);
  });
});


describe('29/09: certificados A1 da captura no SAT — a chave vai para o cofre e nunca fica aqui', () => {
  const CONTA = 'conta-teste';
  const ambiente = (extra: Record<string, unknown> = {}) => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
    CF_ACCOUNT_ID: CONTA, CF_API_TOKEN: 'token-teste', ...extra,
  }) as never;

  /** A1 sintético: autoassinado, "ICP-Brasil" só no nome. Nunca um certificado real. */
  function pfxSintetico(cn: string, senha: string, validoAte = new Date(Date.now() + 200 * 86400000)): Uint8Array {
    const chaves = forge.pki.rsa.generateKeyPair(1024);
    const cert = forge.pki.createCertificate();
    cert.publicKey = chaves.publicKey;
    cert.serialNumber = String(Math.floor(Math.random() * 1e12));
    cert.validity.notBefore = new Date(Date.now() - 86400000);
    cert.validity.notAfter = validoAte;
    const nome = [{ name: 'commonName', value: cn }, { name: 'organizationName', value: 'ICP-Brasil' }];
    cert.setSubject(nome);
    cert.setIssuer([{ name: 'commonName', value: 'AC TESTE' }, { name: 'organizationName', value: 'ICP-Brasil' }]);
    cert.sign(chaves.privateKey, forge.md.sha256.create());
    const p12 = forge.pkcs12.toPkcs12Asn1(chaves.privateKey, [cert], senha, { algorithm: '3des' });
    return forge.util.binary.raw.decode(forge.asn1.toDer(p12).getBytes());
  }

  let ck = '';
  let chamadasCloudflare: { metodo: string; url: string; corpo: any }[] = [];
  beforeEach(async () => {
    const l = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'contadora@alfacontabil.net', senha: 'uma frase de senha longa' }),
    }), ambiente());
    ck = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;
    chamadasCloudflare = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, init: any) => {
      chamadasCloudflare.push({ metodo: init?.method ?? 'GET', url: String(url), corpo: init?.body ? JSON.parse(init.body) : null });
      if (init?.method === 'DELETE') return new Response(JSON.stringify({ success: true }), { status: 200 });
      return new Response(JSON.stringify({ success: true, result: { id: 'cf-cert-123' } }), { status: 200 });
    });
  });
  afterEach(() => vi.restoreAllMocks());

  const enviar = (pfx: Uint8Array, senha: string, minhaSenha = 'uma frase de senha longa', extra: Record<string, unknown> = {}) => {
    const fd = new FormData();
    fd.append('arquivo', new File([pfx], 'alfa.pfx'));
    fd.append('senha', senha);
    fd.append('minhaSenha', minhaSenha);
    fd.append('nome', 'Escritório ALFA');
    return app.fetch(new Request('http://x/api/certificados', { method: 'POST', body: fd, headers: { Cookie: ck } }), ambiente(extra));
  };

  it('lê o e-CNPJ, manda chave e certificado para a Cloudflare e guarda só os dados que se pode mostrar', async () => {
    const r = await enviar(pfxSintetico('ALFA CONTABILIDADE LTDA:12345678000195', 'senha-do-a1'), 'senha-do-a1');
    expect(r.status).toBe(200);
    const j: any = await r.json();
    expect(j).toMatchObject({ ok: true, titular: 'ALFA CONTABILIDADE LTDA', documento: '12345678000195', tipo: 'e-CNPJ', cloudflareId: 'cf-cert-123' });
    expect(JSON.stringify(j)).not.toMatch(/PRIVATE KEY/);
    // Para a Cloudflare foram a chave e o certificado, na conta certa.
    expect(chamadasCloudflare).toHaveLength(1);
    expect(chamadasCloudflare[0]!.url).toBe(`https://api.cloudflare.com/client/v4/accounts/${CONTA}/mtls_certificates`);
    expect(chamadasCloudflare[0]!.corpo.private_key).toMatch(/BEGIN RSA PRIVATE KEY/);
    expect(chamadasCloudflare[0]!.corpo.certificates).toMatch(/BEGIN CERTIFICATE/);
    // No nosso banco, nada da chave.
    const linhas = db.consultar('SELECT * FROM certificados');
    expect(linhas).toHaveLength(1);
    expect(JSON.stringify(linhas)).not.toMatch(/PRIVATE KEY|BEGIN/);
    expect(JSON.stringify(db.consultar('SELECT * FROM auditoria'))).not.toMatch(/PRIVATE KEY|senha-do-a1/);
    const lista: any = await (await app.fetch(new Request('http://x/api/certificados', { headers: { Cookie: ck } }), ambiente())).json();
    expect(lista.configurado).toBe(true);
    expect(lista.certificados[0]).toMatchObject({ nome: 'Escritório ALFA', tipo: 'e-CNPJ', cloudflare_id: 'cf-cert-123' });
    // O mesmo certificado de novo é recusado.
    // (serial igual só acontece reenviando o mesmo arquivo)
  });

  it('recusa senha errada, sua senha errada, certificado vencido e cofre não configurado', async () => {
    const pfx = pfxSintetico('ISA CONTADORA:12345678909', 'certa');
    expect((await enviar(pfx, 'errada')).status).toBe(400);
    expect(((await (await enviar(pfx, 'errada')).json()) as any).erro).toMatch(/Senha do certificado incorreta/);
    expect((await enviar(pfx, 'certa', 'nao-e-minha-senha')).status).toBe(400);
    const vencido = pfxSintetico('ISA CONTADORA:12345678909', 'certa', new Date(Date.now() - 86400000));
    expect(((await (await enviar(vencido, 'certa')).json()) as any).erro).toMatch(/venceu/);
    expect((await enviar(pfx, 'certa', undefined, { CF_API_TOKEN: undefined })).status).toBe(503);
    expect(chamadasCloudflare).toHaveLength(0);
    // e-CPF passa
    const ok: any = await (await enviar(pfx, 'certa')).json();
    expect(ok).toMatchObject({ tipo: 'e-CPF', documento: '12345678909' });
    expect((await enviar(pfx, 'certa')).status).toBe(409);
  });

  it('remover tira do cofre e da lista, pedindo a senha de quem age', async () => {
    const j: any = await (await enviar(pfxSintetico('ALFA:12345678000195', 's'), 's')).json();
    const rem = (senha: string) => app.fetch(new Request(`http://x/api/certificados/${j.id}`, {
      method: 'DELETE', headers: { Cookie: ck, 'content-type': 'application/json' }, body: JSON.stringify({ minhaSenha: senha }),
    }), ambiente());
    expect((await rem('errada')).status).toBe(400);
    expect((await rem('uma frase de senha longa')).status).toBe(200);
    expect(chamadasCloudflare.at(-1)).toMatchObject({ metodo: 'DELETE', url: expect.stringContaining('/mtls_certificates/cf-cert-123') });
    const lista: any = await (await app.fetch(new Request('http://x/api/certificados', { headers: { Cookie: ck } }), ambiente())).json();
    expect(lista.certificados).toHaveLength(0);
  });

  it('só quem tem certificados.gerenciar', async () => {
    db.consultar("DELETE FROM papel_permissoes WHERE permissao = 'certificados.gerenciar'");
    const r = await app.fetch(new Request('http://x/api/certificados', { headers: { Cookie: ck } }), ambiente());
    expect(r.status).toBe(403);
  });
});

describe('30/09: busca de notas na SEF/SC, manual e por período', async () => {
  const { gzipSync } = await import('node:zlib');
  const sefsc = await import('../src/captura/sefsc');
  const { esquecerOperacao } = await import('../src/captura/captura');

  const CF_ID = '7329489b-4f2c-488b-9ccc-ca85af32f441';
  const BINDING = 'MTLS_7329489b_4f2c_488b_9ccc_ca85af32f441';
  const H = 3600_000;

  const WSDL = `<?xml version="1.0" encoding="utf-8"?><wsdl:definitions xmlns:s="http://www.w3.org/2001/XMLSchema" xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/" xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/" targetNamespace="${sefsc.NS_DIST}">
    <wsdl:types><s:schema elementFormDefault="qualified" targetNamespace="${sefsc.NS_DIST}">
      <s:element name="NfeDownloadContab"><s:complexType><s:sequence><s:element minOccurs="0" maxOccurs="1" name="pXml"><s:complexType mixed="true"><s:sequence><s:any /></s:sequence></s:complexType></s:element></s:sequence></s:complexType></s:element>
      <s:element name="NfeDownloadContabResponse"><s:complexType><s:sequence><s:element minOccurs="0" maxOccurs="1" name="NfeDownloadContabResult"><s:complexType mixed="true"><s:sequence><s:any /></s:sequence></s:complexType></s:element></s:sequence></s:complexType></s:element>
    </s:schema></wsdl:types>
    <wsdl:portType name="NfeDownloadSoap"><wsdl:operation name="NfeDownloadContab"><wsdl:input message="tns:x"/></wsdl:operation></wsdl:portType>
    <wsdl:binding name="NfeDownloadSoap"><wsdl:operation name="NfeDownloadContab"><soap:operation soapAction="${sefsc.NS_DIST}/NfeDownloadContab" style="document" /></wsdl:operation></wsdl:binding>
  </wsdl:definitions>`;

  const semXmlDecl = (x: string) => x.replace(/^<\?xml[^>]*\?>\s*/, '').replace(/<!--[\s\S]*?-->\s*/g, '');
  const NOTA = semXmlDecl(XML); // emitida em 14/07/2026
  const NOTA_AGOSTO = semXmlDecl(outraNota(XML, '0099')); // 14/08/2026
  const CHAVE_AGOSTO = CHAVE_ORIGINAL.slice(0, 40) + '0099';
  const cancelamento = semXmlDecl(EVENTO).replaceAll('42260711222333000181550010000001231000000019', CHAVE_ORIGINAL);
  const manifestacao = cancelamento.replaceAll('110111', '210200');

  const lote = (docs: string[]) => `<loteDistNFeSC versao="2.00">${docs.join('')}</loteDistNFeSC>`;
  function retorno(cStat: string, xMotivo: string, extra: { lote?: string; ult?: string; qt?: number } = {}): string {
    const comp = extra.lote ? gzipSync(Buffer.from(extra.lote, 'utf8')).toString('base64') : '';
    const ret = `<retDistNFeSC versao="2.00" xmlns="${sefsc.NS_DIST}"><tpAmb>1</tpAmb><cStat>${cStat}</cStat><xMotivo>${xMotivo}</xMotivo><dhResp>2026-10-01T09:00:00Z</dhResp>`
      + (extra.ult ? `<ultNuNSURet>${extra.ult}</ultNuNSURet>` : '')
      + (extra.qt !== undefined ? `<qtDfeRet>${extra.qt}</qtDfeRet>` : '')
      + (comp ? `<loteDistComp>${comp}</loteDistComp>` : '') + '</retDistNFeSC>';
    return `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><NfeDownloadContabResponse xmlns="${sefsc.NS_DIST}"><NfeDownloadContabResult>${ret}</NfeDownloadContabResult></NfeDownloadContabResponse></soap:Body></soap:Envelope>`;
  }

  let chamadas: { metodo: string; url: string; corpo: string; soapAction: string | null }[];
  let respostas: (() => Response | Promise<Response>)[];
  let empresaId: string;
  let certId: string;
  let ck = '';
  const binding = {
    fetch: async (url: string, init?: RequestInit) => {
      const metodo = init?.method ?? 'GET';
      chamadas.push({ metodo, url, corpo: String(init?.body ?? ''), soapAction: new Headers(init?.headers).get('SOAPAction') });
      if (metodo === 'GET') return new Response(WSDL, { status: 200 });
      const prox = respostas.shift();
      if (!prox) throw new Error('teste: chamada à SEF que não era esperada');
      return prox();
    },
  };
  const amb = (extra: Record<string, unknown> = {}) => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao', [BINDING]: binding, ...extra,
  }) as never;
  const chamar = (url: string, corpo?: unknown, extra?: Record<string, unknown>) => app.fetch(new Request(`http://x${url}`, {
    method: corpo === undefined ? 'GET' : 'POST',
    headers: { Cookie: ck, 'content-type': 'application/json' },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  }), amb(extra));
  const consultar = async (de: string, ate: string, extra?: Record<string, unknown>) =>
    (await (await chamar(`/api/empresas/${empresaId}/sef/consultar`, { de, ate }, extra)).json()) as any;
  const estado = () => db.consultar<any>('SELECT * FROM captura_empresas')[0];
  const posts = () => chamadas.filter((c) => c.metodo === 'POST');
  /** A SEF só é consultada de novo depois da liberação: o teste adianta o relógio mexendo na liberação. */
  const liberar = () => db.consultar("UPDATE captura_empresas SET proxima_consulta = '2000-01-01T00:00:00Z'");

  beforeEach(async () => {
    esquecerOperacao();
    chamadas = [];
    respostas = [];
    empresaId = await repo.criarEmpresa({ cnpj: '11.222.333/0001-81', razaoSocial: 'MERCADO PILOTO LTDA', uf: 'SC', perfil: 'revenda' });
    certId = await repo.gravarCertificado({
      nome: 'Isa', titular: 'ISA CONTADORA', documento: '12345678909', tipo: 'e-CPF', emissor: 'AC TESTE', serial: 's1',
      validoDe: '2026-04-15T00:00:00Z', validoAte: '2099-04-15T11:58:26Z', cloudflareId: CF_ID,
    });
    const l = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'contadora@alfacontabil.net', senha: 'uma frase de senha longa' }),
    }), amb());
    ck = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;
  });

  it('o pedido segue o boletim: destinatário, NSU, sem espaço entre as tags', () => {
    const p = sefsc.montarPedido(sefsc.documentoLimpo('11.222.333/0001-81')!, '0');
    expect(p).toBe(`<distNFeSC versao="2.00" xmlns="${sefsc.NS_DIST}"><tpAmb>1</tpAmb><verAplic>AlfaFiscal 1.0</verAplic><cUF>42</cUF><CNPJ>11222333000181</CNPJ><solRel><indXML>1</indXML><indAtor>2</indAtor><ultNuNSU>0</ultNuNSU></solRel></distNFeSC>`);
    expect(sefsc.documentoLimpo('123.456.789-09')).toEqual({ tag: 'CPF', valor: '12345678909' });
    expect(sefsc.documentoLimpo('12.ABC.345/01DE-35')).toEqual({ tag: 'CNPJ', valor: '12ABC34501DE35' });
    expect(sefsc.documentoLimpo('123')).toBeNull();
  });

  it('lê o WSDL: operação, SOAPAction e se o parâmetro é XML ou texto', () => {
    expect(sefsc.lerWsdl(WSDL)).toEqual({
      namespace: sefsc.NS_DIST, metodo: 'NfeDownloadContab', soapAction: `${sefsc.NS_DIST}/NfeDownloadContab`,
      parametro: 'pXml', parametroTexto: false,
    });
    const texto = WSDL.replace(/name="pXml"><s:complexType mixed="true"><s:sequence><s:any \/><\/s:sequence><\/s:complexType><\/s:element>/, 'name="nfeDadosMsg" type="s:string" />');
    expect(sefsc.lerWsdl(texto)).toMatchObject({ parametro: 'nfeDadosMsg', parametroTexto: true });
    expect(sefsc.montarEnvelope(sefsc.lerWsdl(texto)!, '<a>1</a>')).toContain('<nfeDadosMsg>&lt;a&gt;1&lt;/a&gt;</nfeDadosMsg>');
    expect(sefsc.lerWsdl('<html>erro</html>')).toBeNull();
  });

  it('lê o retorno dentro do envelope, escapado ou não, e explica a falha SOAP', () => {
    expect(sefsc.lerRetorno(retorno('117', 'Nenhum DF-e localizado', { ult: '9' }))).toMatchObject({ cStat: '117', ultNuNSURet: '9', loteDistComp: null });
    const escapado = retorno('657', 'Bloqueio').replace(/<retDistNFeSC[\s\S]*<\/retDistNFeSC>/, (m) => m.replace(/</g, '&lt;').replace(/>/g, '&gt;'));
    expect(sefsc.lerRetorno(escapado)).toMatchObject({ cStat: '657', xMotivo: 'Bloqueio' });
    expect(() => sefsc.lerRetorno('<soap:Envelope><soap:Body><soap:Fault><faultstring>Server was unable to process request</faultstring></soap:Fault></soap:Body></soap:Envelope>'))
      .toThrow(/a SEF recusou a chamada: Server was unable/);
  });

  it('as esperas da SEF: lote cheio segue, o resto espera 12 horas, reprocessamento 1 hora', () => {
    expect(sefsc.esperaDepois('118', 50, 0).ms).toBe(0);
    expect(sefsc.esperaDepois('118', 49, 0).ms).toBe(12 * H);
    expect(sefsc.esperaDepois('117', 0, 0).ms).toBe(12 * H);
    expect(sefsc.esperaDepois('110', 0, 0).ms).toBe(1 * H);
    expect(sefsc.esperaDepois('657', 0, 0)).toEqual({ ms: 12 * H, erro: true });
    expect(sefsc.esperaDepois('8002', 0, 0)).toEqual({ ms: 12 * H, erro: true });
  });

  it('consultar baixa para a caixa e mostra só o período; nada entra na lista de notas', async () => {
    respostas.push(() => new Response(retorno('118', 'DF-e localizados', {
      ult: '4', qt: 4,
      lote: lote([
        `<distNFeSC NSU="1" chAcesso="${CHAVE_ORIGINAL}">${NOTA}</distNFeSC>`,
        `<distNFeSC NSU="2" chAcesso="${CHAVE_AGOSTO}">${NOTA_AGOSTO}</distNFeSC>`,
        `<distNFeSC NSU="3">${cancelamento}</distNFeSC>`,
        `<distNFeSC NSU="4">${manifestacao}</distNFeSC>`,
      ]),
    })));
    const r = await consultar('2026-08-01', '2026-08-31');
    expect(r.download).toMatchObject({ consultou: true, documentos: 4, erro: null, temMais: false });

    // O pedido que saiu
    expect(chamadas.map((c) => c.metodo)).toEqual(['GET', 'POST']);
    expect(chamadas[0]!.url).toBe(`${sefsc.URL_SEF_SC}?WSDL`);
    const p = posts()[0]!;
    expect(p.soapAction).toBe(`"${sefsc.NS_DIST}/NfeDownloadContab"`);
    expect(p.corpo).toContain('<NfeDownloadContab xmlns="http://www.satnfe.sef.sc.gov.br/ws/distribuicao-v2"><pXml><distNFeSC');
    expect(p.corpo).toContain('<CNPJ>11222333000181</CNPJ>');
    expect(p.corpo).toContain('<indAtor>2</indAtor><ultNuNSU>0</ultNuNSU>');
    expect(p.corpo).not.toMatch(/>\s+</);

    // Só agosto na lista; nada importado
    expect(r.notas).toEqual([expect.objectContaining({ chave: CHAVE_AGOSTO, numero: '50470099', noSistema: false, cancelada: false })]);
    expect(r.notas[0].fornecedor).toBeTruthy();
    expect(r.notas[0].valor).toBeGreaterThan(0);
    expect(db.consultar('SELECT * FROM notas')).toHaveLength(0);
    expect(db.consultar('SELECT * FROM captura_caixa')).toHaveLength(4);

    // Ponteiro andou e a SEF só libera daqui a 12 horas
    expect(estado()).toMatchObject({ ult_nsu: '4', ultimo_cstat: '118', ultimo_erro: null, certificado_id: certId });
    expect(Date.parse(estado().proxima_consulta) - Date.now()).toBeGreaterThan(11.9 * H);
  });

  it('outro período dentro das 12 horas usa a caixa, sem chamar a SEF', async () => {
    respostas.push(() => new Response(retorno('118', 'ok', { ult: '2', qt: 2, lote: lote([
      `<distNFeSC NSU="1" chAcesso="${CHAVE_ORIGINAL}">${NOTA}</distNFeSC>`,
      `<distNFeSC NSU="2" chAcesso="${CHAVE_AGOSTO}">${NOTA_AGOSTO}</distNFeSC>`,
    ]) })));
    await consultar('2026-08-01', '2026-08-31');
    const r = await consultar('2026-07-01', '2026-07-31');
    expect(posts()).toHaveLength(1);
    expect(r.download).toMatchObject({ consultou: false, erro: null });
    expect(r.download.frase).toMatch(/só libera uma nova consulta/);
    expect(r.download.liberadaEm).toBe(estado().proxima_consulta);
    expect(r.notas.map((n: any) => n.chave)).toEqual([CHAVE_ORIGINAL]);
  });

  it('importar as escolhidas: entram como envio da SEF, e o cancelamento que veio junto é aplicado', async () => {
    respostas.push(() => new Response(retorno('118', 'ok', { ult: '3', qt: 3, lote: lote([
      `<distNFeSC NSU="1" chAcesso="${CHAVE_ORIGINAL}">${NOTA}</distNFeSC>`,
      `<distNFeSC NSU="2" chAcesso="${CHAVE_AGOSTO}">${NOTA_AGOSTO}</distNFeSC>`,
      `<distNFeSC NSU="3">${cancelamento}</distNFeSC>`,
    ]) })));
    const r = await consultar('2026-07-01', '2026-08-31');
    expect(r.notas.find((n: any) => n.chave === CHAVE_ORIGINAL).cancelada).toBe(true);

    const imp: any = await (await chamar(`/api/empresas/${empresaId}/sef/importar`, { chaves: [CHAVE_ORIGINAL, CHAVE_AGOSTO], envio: 'envio-teste-1' })).json();
    expect(imp).toMatchObject({ importadas: 2, recusadas: 0, canceladas: 1 });
    const notas = db.consultar<any>('SELECT chave, cancelada_em FROM notas ORDER BY chave');
    expect(notas).toHaveLength(2);
    expect(notas.find((n) => n.chave === CHAVE_ORIGINAL).cancelada_em).toBeTruthy();
    expect(notas.find((n) => n.chave === CHAVE_AGOSTO).cancelada_em).toBeNull();
    const lotes = db.consultar<any>("SELECT * FROM lotes_importacao WHERE origem = 'sefaz'");
    expect(lotes.some((l) => l.envio_id === 'envio-teste-1' && l.importadas === 2)).toBe(true);

    // Na próxima consulta, as duas aparecem como já no sistema; importar de novo não duplica
    const de2 = await consultar('2026-07-01', '2026-08-31');
    expect(de2.notas.every((n: any) => n.noSistema)).toBe(true);
    const outra: any = await (await chamar(`/api/empresas/${empresaId}/sef/importar`, { chaves: [CHAVE_AGOSTO] })).json();
    expect(outra).toMatchObject({ importadas: 0, duplicadas: 1 });
  });

  it('cancelamento que chega depois é aplicado na nota que já estava no sistema', async () => {
    respostas.push(() => new Response(retorno('118', 'ok', { ult: '1', qt: 1, lote: lote([`<distNFeSC NSU="1" chAcesso="${CHAVE_ORIGINAL}">${NOTA}</distNFeSC>`]) })));
    await consultar('2026-07-01', '2026-07-31');
    await chamar(`/api/empresas/${empresaId}/sef/importar`, { chaves: [CHAVE_ORIGINAL] });
    liberar();
    respostas.push(() => new Response(retorno('118', 'ok', { ult: '2', qt: 1, lote: lote([`<distNFeSC NSU="2">${cancelamento}</distNFeSC>`]) })));
    const r = await consultar('2026-07-01', '2026-07-31');
    expect(posts()[1]!.corpo).toContain('<ultNuNSU>1</ultNuNSU>');
    expect(r.canceladasAplicadas).toBe(1);
    expect(db.consultar<any>('SELECT cancelada_em FROM notas')[0].cancelada_em).toBeTruthy();
    // Aplicado uma vez só
    liberar();
    respostas.push(() => new Response(retorno('117', 'nada', { ult: '2' })));
    expect((await consultar('2026-07-01', '2026-07-31')).canceladasAplicadas).toBe(0);
  });

  it('lote cheio: cada requisição traz um lote e diz que tem mais; a seguinte continua na hora', async () => {
    for (let k = 0; k < 3; k++) {
      const docs = Array.from({ length: k < 2 ? 50 : 10 }, (_, i) => `<distNFeSC NSU="${k * 50 + i + 1}">${manifestacao}</distNFeSC>`);
      respostas.push(() => new Response(retorno('118', 'ok', { ult: String(k * 50 + docs.length), qt: docs.length, lote: lote(docs) })));
    }
    const r1 = await consultar('2026-07-01', '2026-07-31');
    expect(posts()).toHaveLength(1);
    expect(r1.download).toMatchObject({ consultou: true, documentos: 50, temMais: true });
    // Liberada na hora para continuar
    expect(Date.parse(estado().proxima_consulta)).toBeLessThanOrEqual(Date.now());
    const r2 = await consultar('2026-07-01', '2026-07-31');
    expect(posts()[1]!.corpo).toContain('<ultNuNSU>50</ultNuNSU>');
    expect(r2.download).toMatchObject({ documentos: 50, temMais: true });
    const r3 = await consultar('2026-07-01', '2026-07-31');
    expect(r3.download).toMatchObject({ documentos: 10, temMais: false });
    expect(estado().ult_nsu).toBe('110');
    expect(Date.parse(estado().proxima_consulta) - Date.now()).toBeGreaterThan(11.9 * H);
    expect(db.consultar('SELECT * FROM captura_caixa')).toHaveLength(110);
    // Um arquivo no R2 por lote, não um por documento (eram 50 gravações por lote).
    expect(db.consultar('SELECT DISTINCT r2_chave FROM captura_caixa')).toHaveLength(3);
  });

  it('certificado que não está ligado ao Worker: não chama a SEF, não gasta a liberação e diz o que falta', async () => {
    const r = await consultar('2026-07-01', '2026-07-31', { [BINDING]: undefined });
    expect(chamadas).toHaveLength(0);
    expect(r.download).toMatchObject({ consultou: false, erro: expect.stringMatching(/cofre da Cloudflare, que não serve para a SEF/) });
    expect(estado()).toBeUndefined();
  });

  it('rejeição da SEF (contabilista sem vínculo) espera 12 horas e diz o motivo', async () => {
    respostas.push(() => new Response(retorno('8002', 'Rejeição: Requisitante não é Contabilista do CNPJ/CPF informado')));
    const r = await consultar('2026-07-01', '2026-07-31');
    expect(r.download.erro).toMatch(/não está cadastrado na SEF como contabilista/);
    expect(estado()).toMatchObject({ ultimo_cstat: '8002', ult_nsu: '0' });
    expect(Date.parse(estado().proxima_consulta) - Date.now()).toBeGreaterThan(11.9 * H);
  });

  it('sem conexão (TLS): libera de novo em 10 minutos', async () => {
    const caiu = { fetch: async () => { throw new Error('TLS handshake failed'); } };
    const r = await consultar('2026-07-01', '2026-07-31', { [BINDING]: caiu });
    expect(r.download.erro).toMatch(/não consegui conectar na SEF: TLS handshake failed/);
    const espera = Date.parse(estado().proxima_consulta) - Date.now();
    expect(espera).toBeGreaterThan(9 * 60_000);
    expect(espera).toBeLessThan(11 * 60_000);
  });

  it('dois cliques ao mesmo tempo consultam a SEF uma vez só', async () => {
    respostas.push(() => new Response(retorno('117', 'nada')));
    await Promise.all([consultar('2026-07-01', '2026-07-31'), consultar('2026-07-01', '2026-07-31')]);
    expect(posts()).toHaveLength(1);
  });

  it('com mais de um certificado, a tela recebe a lista e se cada um está pronto para a busca', async () => {
    await repo.gravarCertificado({
      nome: 'Alfa', titular: 'ALFA', documento: '12345678000195', tipo: 'e-CNPJ', emissor: 'AC', serial: 's2',
      validoDe: '2026-01-01T00:00:00Z', validoAte: '2099-01-01T00:00:00Z', cloudflareId: 'outro-id',
    });
    const info: any = await (await chamar(`/api/empresas/${empresaId}/sef`)).json();
    expect(info.certificados.map((c: any) => [c.nome, c.ligado])).toEqual(expect.arrayContaining([['Isa', true], ['Alfa', false]]));
    expect(JSON.stringify(info)).not.toMatch(/cloudflare_id|7329489b/);
  });

  it('permissões: buscar é de quem importa; testar e histórico, do administrador', async () => {
    const ok: any = await (await chamar('/api/captura/testar', { certificadoId: certId })).json();
    expect(ok).toMatchObject({ ok: true, detalhe: expect.stringMatching(/Conectou na SEF.*NfeDownloadContab/) });
    expect(chamadas.map((c) => c.metodo)).toEqual(['GET']);
    // As sondagens sem certificado usam o fetch global: aqui ele é simulado, o teste não sai para a rede.
    const fetchGlobal = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('<h1>403.7 certificado exigido</h1>', { status: 403 }));
    const recusado: any = await (await chamar('/api/captura/testar', { certificadoId: certId }, {
      [BINDING]: { fetch: async () => new Response('<html>403 - Forbidden: Access is denied.</html>', { status: 403 }) },
    })).json();
    expect(recusado).toMatchObject({ ok: false, detalhe: expect.stringMatching(/respondeu 403.*Access is denied/) });
    // Na falha, diz onde falha: sem certificado e na raiz do site (fetch global simulado)
    expect(recusado.diagnostico).toHaveLength(3);
    expect(recusado.diagnostico[2]).toMatch(/^com certificado, raiz do site: 403/);
    expect(recusado.diagnostico[0]).toMatch(/^sem certificado, descrição do serviço: 403 .*403\.7 certificado exigido/);
    expect(fetchGlobal).toHaveBeenCalledTimes(2);
    fetchGlobal.mockRestore();

    db.consultar("DELETE FROM papel_permissoes WHERE permissao = 'captura.gerenciar'");
    expect((await chamar('/api/captura')).status).toBe(403);
    expect((await chamar(`/api/empresas/${empresaId}/sef`)).status).toBe(200);
    db.consultar("DELETE FROM papel_permissoes WHERE permissao = 'notas.importar'");
    expect((await chamar(`/api/empresas/${empresaId}/sef/consultar`, { de: '2026-07-01', ate: '2026-07-31' })).status).toBe(403);
    expect(chamadas.filter((c) => c.metodo === 'POST')).toHaveLength(0);
  });

  it('com dois certificados, descobre qual a SEF aceita para a empresa e grava', async () => {
    // Alfa (e-CNPJ) vem primeiro na lista (vale mais), mas não é contabilista desta empresa.
    const ALFA_CF = 'alfa-cf-id';
    const alfaId = await repo.gravarCertificado({
      nome: 'Alfa', titular: 'ALFA CONTABILIDADE', documento: '12345678000195', tipo: 'e-CNPJ', emissor: 'AC', serial: 's-alfa',
      validoDe: '2026-01-01T00:00:00Z', validoAte: '2099-12-31T00:00:00Z', cloudflareId: ALFA_CF,
    });
    const quem: string[] = [];
    const bindingAlfa = {
      fetch: async (url: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') return new Response(WSDL, { status: 200 });
        quem.push('Alfa');
        return new Response(retorno('8002', 'Rejeição: Requisitante não é Contabilista do CNPJ/CPF informado'));
      },
    };
    const extra = { MTLS_alfa_cf_id: bindingAlfa };
    respostas.push(() => { quem.push('Isa'); return new Response(retorno('117', 'nada', { ult: '0' })); });
    const r = await consultar('2026-07-01', '2026-07-31', extra);
    expect(quem).toEqual(['Alfa', 'Isa']);
    expect(r.download).toMatchObject({ consultou: true, erro: null, certificado: 'Isa' });
    expect(estado()).toMatchObject({ certificado_id: certId, ultimo_cstat: '117' });
    expect(estado().certificado_confirmado_em).toBeTruthy();
    const info: any = await (await chamar(`/api/empresas/${empresaId}/sef`)).json();
    expect(info.estado.certificadoConfirmado).toBe(certId);

    // Da próxima vez, vai direto no da Isa.
    liberar();
    respostas.push(() => { quem.push('Isa'); return new Response(retorno('117', 'nada', { ult: '0' })); });
    await consultar('2026-07-01', '2026-07-31', extra);
    expect(quem).toEqual(['Alfa', 'Isa', 'Isa']);

    // Escolhido à mão: só ele, sem tentar o outro.
    liberar();
    const soAlfa = await chamar(`/api/empresas/${empresaId}/sef/consultar`, { de: '2026-07-01', ate: '2026-07-31', certificadoId: alfaId }, extra);
    expect(((await soAlfa.json()) as any).download.erro).toMatch(/não está cadastrado na SEF como contabilista/);
    expect(quem).toEqual(['Alfa', 'Isa', 'Isa', 'Alfa']);
  });

  it('se nenhum certificado for aceito, diz isso e a empresa fica sem certificado confirmado', async () => {
    await repo.gravarCertificado({
      nome: 'Alfa', titular: 'ALFA', documento: '12345678000195', tipo: 'e-CNPJ', emissor: 'AC', serial: 's-alfa2',
      validoDe: '2026-01-01T00:00:00Z', validoAte: '2099-12-31T00:00:00Z', cloudflareId: 'alfa-cf-id',
    });
    const recusa = { fetch: async (_u: string, init?: RequestInit) => (init?.method ?? 'GET') === 'GET'
      ? new Response(WSDL) : new Response(retorno('8002', 'Rejeição: Requisitante não é Contabilista')) };
    respostas.push(() => new Response(retorno('8002', 'Rejeição: Requisitante não é Contabilista')));
    const r = await consultar('2026-07-01', '2026-07-31', { MTLS_alfa_cf_id: recusa });
    expect(r.download.erro).toMatch(/Nenhum dos certificados guardados \(.*Isa.*\) está cadastrado na SEF como contabilista desta empresa/);
    expect(estado().certificado_confirmado_em).toBeNull();
  });

  it('o histórico mostra quem consultou e o resultado', async () => {
    respostas.push(() => new Response(retorno('117', 'nada', { ult: '0' })));
    await consultar('2026-07-01', '2026-07-31');
    const h: any = await (await chamar('/api/captura')).json();
    expect(h.buscas).toEqual([expect.objectContaining({ razao_social: 'MERCADO PILOTO LTDA', usuario_nome: 'Contadora', cstat: '117', documentos: 0 })]);
  });

  // ---------------------------------------------------------------- busca automática (01/10)
  const automatica = (corpo: unknown) => chamar(`/api/empresas/${empresaId}/sef/automatica`, corpo);
  const rodar = async () => (await import('../src/captura/captura')).executarBuscaAutomatica(amb() as any);

  it('04/11 (Taís): empresa nova já entra com a busca automática ligada, desde o dia 01 do mês do cadastro (05/11)', async () => {
    const r = await chamar('/api/empresas', { cnpj: '04123046000159', razaoSocial: 'EMPRESA NOVA DO FIM DE SEMANA LTDA', perfil: 'revenda' });
    expect(r.status).toBe(201);
    const { id, buscaAutomaticaDesde } = (await r.json()) as any;
    const hoje = `${new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 8)}01`;
    expect(buscaAutomaticaDesde).toBe(hoje);
    const info: any = await (await chamar(`/api/empresas/${id}/sef`)).json();
    expect(info.automatica).toMatchObject({ ligada: true, desde: hoje, ligadaPor: 'Contadora' });
    // Fica na trilha como qualquer "Ligar busca automática".
    expect(db.consultar<any>(`SELECT valor_depois FROM auditoria WHERE entidade = 'captura' AND entidade_id = '${id}'`))
      .toEqual([{ valor_depois: `ligada desde ${hoje}` }]);
  });

  it('busca automática: baixa quando a SEF libera e importa sozinha só as notas a partir da data, em nome de quem ligou', async () => {
    expect((await automatica({ ligada: true })).status).toBe(400);
    expect((await automatica({ ligada: true, desde: '2026-08-01' })).status).toBe(200);

    respostas.push(() => new Response(retorno('118', 'ok', { ult: '2', qt: 2, lote: lote([
      `<distNFeSC NSU="1" chAcesso="${CHAVE_ORIGINAL}">${NOTA}</distNFeSC>`,
      `<distNFeSC NSU="2" chAcesso="${CHAVE_AGOSTO}">${NOTA_AGOSTO}</distNFeSC>`,
    ]) })));
    // A SEF está liberada: baixa e, na mesma rodada (10/11, Taís: "pode puxar tudo as notas de
    // uma vez"), importa o que é de 01/08 em diante. Antes só importava numa rodada seguinte.
    expect((await rodar())?.resultado).toMatch(/A SEF mandou 2 documento\(s\); Importou 1 nota/);
    expect(posts()).toHaveLength(1);
    const notas = db.consultar<any>('SELECT chave, origem, criado_por FROM notas');
    expect(notas).toEqual([expect.objectContaining({ chave: CHAVE_AGOSTO, origem: 'sefaz-auto' })]);
    const contadora = db.consultar<any>("SELECT id FROM usuarios WHERE email = 'contadora@alfacontabil.net'")[0].id;
    expect(notas[0].criado_por).toBe(contadora);
    expect(db.consultar<any>("SELECT envio_id FROM lotes_importacao WHERE origem = 'sefaz-auto'")[0].envio_id).toMatch(/^auto-\d{4}-\d{2}-\d{2}-/);

    // Rodada seguinte: a SEF só libera daqui a 12 h e não há nada a importar.
    // A nota de julho segue na caixa para a busca manual.
    expect(await rodar()).toBeNull();
    expect(posts()).toHaveLength(1);
    const manual = await consultar('2026-07-01', '2026-07-31');
    expect(manual.notas).toEqual([expect.objectContaining({ chave: CHAVE_ORIGINAL, noSistema: false })]);

    const info: any = await (await chamar(`/api/empresas/${empresaId}/sef`)).json();
    expect(info.automatica).toMatchObject({ ligada: true, desde: '2026-08-01', ligadaPor: 'Contadora' });
    expect(info.automatica.resultado).toMatch(/Importou 1 nota/);
    const imp: any = await (await chamar(`/api/empresas/${empresaId}/importacoes`)).json();
    expect(JSON.stringify(imp)).toContain('sefaz-auto');

    // No registro aparece "Busca automática", não quem ligou (a busca à mão continua com o nome da
    // pessoa: teste "o histórico mostra quem consultou").
    const h: any = await (await chamar('/api/captura')).json();
    expect(h.buscas.map((b: any) => b.usuario_nome)).toEqual(['Busca automática']);
    const trilha = db.consultar<any>("SELECT usuario_email, usuario_id FROM auditoria WHERE request_id LIKE 'sef-auto-%'");
    expect(trilha.length).toBeGreaterThan(0);
    expect(trilha.every((t) => t.usuario_email === 'Busca automática' && t.usuario_id === contadora)).toBe(true);
  });

  it('busca automática: cancelada e emitida pela própria empresa ficam na caixa, sem tentar de novo', async () => {
    await automatica({ ligada: true, desde: '2026-07-01' });
    const cancelaAgosto = semXmlDecl(EVENTO).replaceAll('42260711222333000181550010000001231000000019', CHAVE_AGOSTO);
    respostas.push(() => new Response(retorno('118', 'ok', { ult: '3', qt: 3, lote: lote([
      `<distNFeSC NSU="1" chAcesso="${CHAVE_ORIGINAL}">${NOTA}</distNFeSC>`,
      `<distNFeSC NSU="2" chAcesso="${CHAVE_AGOSTO}">${NOTA_AGOSTO}</distNFeSC>`,
      `<distNFeSC NSU="3">${cancelaAgosto}</distNFeSC>`,
    ]) })));
    // Uma nota "emitida pela empresa" (saída) já na caixa: o índice da caixa diz quem emitiu.
    const PROPRIA = '42260711222333000181550010000009991000009990';
    db.consultar(`INSERT INTO captura_caixa (tenant_id, empresa_id, nsu, chave, tipo, dh_emi, emit_cnpj, r2_chave, recebido_em)
      SELECT tenant_id, id, '0', '${PROPRIA}', 'nota', '2026-07-10T10:00:00-03:00', '11222333000181', 'x', '2026-07-11' FROM empresas WHERE id = '${empresaId}'`);
    // Baixa e importa na mesma rodada: a do fornecedor entra; a cancelada e a da própria empresa ficam.
    expect((await rodar())?.resultado).toMatch(/A SEF mandou 3 documento\(s\); Importou 1 nota\(s\); 2 ficaram na caixa/);
    expect(db.consultar('SELECT chave FROM notas')).toEqual([{ chave: CHAVE_ORIGINAL }]);
    const caixa = db.consultar<any>("SELECT chave, auto_recusada FROM captura_caixa WHERE tipo = 'nota' AND auto_recusada IS NOT NULL ORDER BY chave");
    expect(Object.fromEntries(caixa.map((c) => [c.chave, c.auto_recusada]))).toEqual({
      [PROPRIA]: 'emitida pela própria empresa', [CHAVE_AGOSTO]: 'cancelada na SEF',
    });
    expect(await rodar()).toBeNull();
  });

  it('busca automática: numa rodada passa de 20 notas (10/11, as notas ficavam paradas na caixa)', async () => {
    await automatica({ ligada: true, desde: '2026-07-01' });
    // SEF fechada para esta empresa: a rodada só trabalha a caixa.
    db.consultar(`UPDATE captura_empresas SET proxima_consulta = '2099-01-01T00:00:00Z' WHERE empresa_id = '${empresaId}'`);
    for (let i = 0; i < 25; i++) {
      const chave = `4226071122233300018155001${String(i).padStart(9, '0')}1000000000`.slice(0, 44);
      db.consultar(`INSERT INTO captura_caixa (tenant_id, empresa_id, nsu, chave, tipo, dh_emi, emit_cnpj, r2_chave, recebido_em)
        SELECT tenant_id, id, '${100 + i}', '${chave}', 'nota', '2026-07-10T10:00:00-03:00', '11222333000181', 'x', '2026-07-11' FROM empresas WHERE id = '${empresaId}'`);
    }
    expect((await rodar())?.resultado).toMatch(/^25 ficaram na caixa/);
    expect(db.consultar<any>("SELECT COUNT(*) AS n FROM captura_caixa WHERE auto_recusada IS NOT NULL")[0].n).toBe(25);
    expect(await rodar()).toBeNull();
  });

  it('busca automática: desligada, ou com quem ligou desativado, não consulta a SEF', async () => {
    expect(await rodar()).toBeNull(); // nunca ligada
    await automatica({ ligada: true, desde: '2026-10-01' });
    await automatica({ ligada: false });
    expect(await rodar()).toBeNull();
    expect((await (await chamar(`/api/empresas/${empresaId}/sef`)).json() as any).automatica).toMatchObject({ ligada: false, desde: '2026-10-01' });

    await automatica({ ligada: true, desde: '2026-10-01' });
    db.consultar("UPDATE usuarios SET ativo = 0 WHERE email = 'contadora@alfacontabil.net'");
    expect((await rodar())?.resultado).toMatch(/Parada: quem ligou/);
    expect(posts()).toHaveLength(0);
    db.consultar("UPDATE usuarios SET ativo = 1 WHERE email = 'contadora@alfacontabil.net'");
  });

  // ---------------------------------------------------------------- mês completo / sem movimento (13/10)
  it('consulta que termina sem ter mais marca até onde a SEF entregou; o painel diz mês a mês', async () => {
    const infoAntes: any = await (await chamar(`/api/empresas/${empresaId}/sef`)).json();
    expect(infoAntes.meses).toEqual([]);
    expect(infoAntes.cobertura).toBeNull();

    respostas.push(() => new Response(retorno('117', 'Nenhum DF-e localizado', { ult: '0' })));
    const r = await consultar('2026-08-01', '2026-08-31');
    expect(estado().sef_completo_em).toBeTruthy();
    const doisDiasAtras = new Date(Date.now() - 3 * H - 48 * H).toISOString().slice(0, 10);
    expect(r.cobertura).toMatchObject({ ate: doisDiasAtras });

    const info: any = await (await chamar(`/api/empresas/${empresaId}/sef`)).json();
    // Dois meses antes da primeira consulta: completo e, sem nota nenhuma, sem movimento.
    expect(info.meses[0]).toMatchObject({ completo: true, semMovimento: true, noSistema: 0, naCaixa: 0 });
    // O mês de hoje nunca está completo.
    expect(info.meses.at(-1)).toMatchObject({ completo: false, semMovimento: false });
  });

  it('consulta que deu erro não marca o mês como completo', async () => {
    respostas.push(() => new Response(retorno('8002', 'Rejeição: Requisitante não é Contabilista')));
    await consultar('2026-08-01', '2026-08-31');
    expect(estado().sef_completo_em).toBeNull();
  });

  it('busca automática continua quando quem ligou vira responsável de outra empresa (13/10)', async () => {
    await automatica({ ligada: true, desde: '2026-10-01' });
    const outra = await repo.criarEmpresa({ cnpj: '12.345.678/0001-95', razaoSocial: 'EMPRESA NOVA', uf: 'SC', perfil: 'revenda', liberarParaTodos: false });
    db.consultar("INSERT INTO usuario_empresas (usuario_id, empresa_id) VALUES ('u1', ?)", outra);
    respostas.push(() => new Response(retorno('117', 'nada', { ult: '0' })));
    const r = await rodar();
    expect(r?.resultado).not.toMatch(/Parada/);
    expect(posts()).toHaveLength(1);
    // E na tela ela continua vendo as duas empresas.
    const lista: any = await (await chamar('/api/empresas')).json();
    expect(lista.map((e: any) => e.razao_social).sort()).toEqual(['EMPRESA NOVA', 'MERCADO PILOTO LTDA']);
  });

  it('busca automática ligada: dá para mudar a data de início', async () => {
    await automatica({ ligada: true, desde: '2026-10-01' });
    await automatica({ ligada: true, desde: '2026-08-01' });
    const info: any = await (await chamar(`/api/empresas/${empresaId}/sef`)).json();
    expect(info.automatica).toMatchObject({ ligada: true, desde: '2026-08-01' });
    expect(db.consultar<any>("SELECT valor_antes, valor_depois FROM auditoria WHERE campo = 'busca_automatica' ORDER BY id").at(-1))
      .toEqual({ valor_antes: 'ligada desde 2026-10-01', valor_depois: 'ligada desde 2026-08-01' });
  });
});

describe('01/10: intermediário da busca na SEF (a Cloudflare não renegocia TLS)', async () => {
  const { gzipSync } = await import('node:zlib');
  const sefsc = await import('../src/captura/sefsc');
  const { esquecerOperacao } = await import('../src/captura/captura');
  const PONTE = 'https://sef-alfa.teste';
  const TOKEN = 'token-da-ponte-com-mais-de-32-caracteres';

  function pfxSintetico(cn: string, senha: string, serial = String(Math.floor(Math.random() * 1e12))): Uint8Array {
    const chaves = forge.pki.rsa.generateKeyPair(1024);
    const cert = forge.pki.createCertificate();
    cert.publicKey = chaves.publicKey;
    cert.serialNumber = serial;
    cert.validity.notBefore = new Date(Date.now() - 86400000);
    cert.validity.notAfter = new Date(Date.now() + 200 * 86400000);
    cert.setSubject([{ name: 'commonName', value: cn }, { name: 'organizationName', value: 'ICP-Brasil' }]);
    cert.setIssuer([{ name: 'commonName', value: 'AC TESTE' }, { name: 'organizationName', value: 'ICP-Brasil' }]);
    cert.sign(chaves.privateKey, forge.md.sha256.create());
    const p12 = forge.pkcs12.toPkcs12Asn1(chaves.privateKey, [cert], senha, { algorithm: '3des' });
    return forge.util.binary.raw.decode(forge.asn1.toDer(p12).getBytes());
  }

  const WSDL = `<wsdl:definitions targetNamespace="${sefsc.NS_DIST}"><s:element name="NfeDownloadContab"><s:complexType><s:sequence><s:element name="pXml"><s:complexType mixed="true"><s:sequence><s:any /></s:sequence></s:complexType></s:element></s:sequence></s:complexType></s:element><wsdl:operation name="NfeDownloadContab"><soap:operation soapAction="${sefsc.NS_DIST}/NfeDownloadContab" /></wsdl:operation></wsdl:definitions>`;
  const NOTA = XML.replace(/^<\?xml[^>]*\?>\s*/, '');
  const RET = `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><NfeDownloadContabResponse xmlns="${sefsc.NS_DIST}"><NfeDownloadContabResult><retDistNFeSC versao="2.00" xmlns="${sefsc.NS_DIST}"><cStat>118</cStat><xMotivo>ok</xMotivo><ultNuNSURet>1</ultNuNSURet><qtDfeRet>1</qtDfeRet><loteDistComp>${gzipSync(Buffer.from(`<loteDistNFeSC versao="2.00"><distNFeSC NSU="1" chAcesso="${CHAVE_ORIGINAL}">${NOTA}</distNFeSC></loteDistNFeSC>`)).toString('base64')}</loteDistComp></retDistNFeSC></NfeDownloadContabResult></NfeDownloadContabResponse></soap:Body></soap:Envelope>`;

  let ck = '';
  let chamadas: { metodo: string; url: string; auth: string | null; soap: string | null; corpo: any }[] = [];
  let empresaId = '';
  const amb = (extra: Record<string, unknown> = {}) => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
    SEF_PONTE_URL: PONTE, SEF_PONTE_TOKEN: TOKEN, ...extra,
  }) as never;
  const chamar = (url: string, init: RequestInit = {}, extra?: Record<string, unknown>) =>
    app.fetch(new Request(`http://x${url}`, { ...init, headers: { Cookie: ck, ...(init.headers as any) } }), amb(extra));
  const enviar = (pfx: Uint8Array, senha: string) => {
    const fd = new FormData();
    fd.append('arquivo', new File([pfx], 'isa.pfx'));
    fd.append('senha', senha);
    fd.append('minhaSenha', 'uma frase de senha longa');
    fd.append('nome', 'Isa');
    return chamar('/api/certificados', { method: 'POST', body: fd });
  };

  beforeEach(async () => {
    esquecerOperacao();
    chamadas = [];
    empresaId = await repo.criarEmpresa({ cnpj: '11.222.333/0001-81', razaoSocial: 'MERCADO PILOTO LTDA', uf: 'SC', perfil: 'revenda' });
    const l = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'contadora@alfacontabil.net', senha: 'uma frase de senha longa' }),
    }), amb());
    ck = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (u: any, init: any) => {
      const url = String(u);
      const h = new Headers(init?.headers);
      const corpo = typeof init?.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) : init?.body ?? null;
      chamadas.push({ metodo: init?.method ?? 'GET', url, auth: h.get('authorization'), soap: h.get('soapaction'), corpo });
      if (!url.startsWith(PONTE)) return new Response('inesperado', { status: 599 });
      if (url.includes('/certificados/')) return new Response('{"ok":true}', { status: 200 });
      if (url.endsWith('?WSDL')) return new Response(WSDL, { status: 200 });
      return new Response(RET, { status: 200 });
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it('o certificado vai para o intermediário, com o token, e não para a Cloudflare', async () => {
    const r = await enviar(pfxSintetico('ISA CONTADORA:12345678909', 's'), 's');
    expect(r.status).toBe(200);
    const j: any = await r.json();
    expect(chamadas).toHaveLength(1);
    expect(chamadas[0]).toMatchObject({ metodo: 'POST', url: `${PONTE}/certificados/${j.id}`, auth: `Bearer ${TOKEN}` });
    expect(chamadas[0]!.corpo.key).toMatch(/PRIVATE KEY/);
    expect(chamadas[0]!.corpo.cert).toMatch(/BEGIN CERTIFICATE/);
    const linhas = db.consultar<any>('SELECT * FROM certificados');
    expect(linhas).toEqual([expect.objectContaining({ guardado_em: 'ponte', cloudflare_id: '' })]);
    expect(JSON.stringify(linhas)).not.toMatch(/PRIVATE KEY/);
    const lista: any = await (await chamar('/api/certificados')).json();
    expect(lista).toMatchObject({ configurado: true, certificados: [expect.objectContaining({ guardado_em: 'ponte' })] });
  });

  it('o mesmo certificado que estava no cofre da Cloudflare substitui o antigo; de novo, recusa', async () => {
    const pfx = pfxSintetico('ISA CONTADORA:12345678909', 's', '424242');
    const antigo = await repo.gravarCertificado({
      nome: 'Isa', titular: 'ISA CONTADORA', documento: '12345678909', tipo: 'e-CPF', emissor: 'AC TESTE',
      serial: '0679b2', validoDe: '2026-01-01T00:00:00Z', validoAte: '2099-01-01T00:00:00Z', cloudflareId: 'cf-velho',
    });
    // o serial que o forge grava é o hex do que foi pedido
    db.consultar("UPDATE certificados SET serial = ? WHERE id = ?", forge.pki.certificateFromPem(
      forge.pki.certificateToPem((forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(forge.util.binary.raw.encode(pfx)), 's')
        .getBags({ bagType: forge.pki.oids.certBag! })[forge.pki.oids.certBag!]![0]!.cert)!)).serialNumber, antigo);
    expect((await enviar(pfx, 's')).status).toBe(200);
    const ativos = db.consultar<any>('SELECT guardado_em FROM certificados WHERE removido_em IS NULL');
    expect(ativos).toEqual([{ guardado_em: 'ponte' }]);
    expect((await enviar(pfx, 's')).status).toBe(409);
  });

  it('a busca passa pelo intermediário: descrição do serviço e consulta, com o certificado certo', async () => {
    const j: any = await (await enviar(pfxSintetico('ISA CONTADORA:12345678909', 's'), 's')).json();
    chamadas = [];
    const r: any = await (await chamar(`/api/empresas/${empresaId}/sef/consultar`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ de: '2026-07-01', ate: '2026-07-31' }),
    })).json();
    expect(r.download).toMatchObject({ consultou: true, documentos: 1, erro: null });
    expect(r.notas).toEqual([expect.objectContaining({ chave: CHAVE_ORIGINAL, noSistema: false })]);
    expect(chamadas.map((c) => `${c.metodo} ${c.url}`)).toEqual([`GET ${PONTE}/sef/${j.id}?WSDL`, `POST ${PONTE}/sef/${j.id}`]);
    expect(chamadas.every((c) => c.auth === `Bearer ${TOKEN}`)).toBe(true);
    expect(chamadas[1]!.soap).toBe(`"${sefsc.NS_DIST}/NfeDownloadContab"`);
    expect(String(chamadas[1]!.corpo)).toContain('<CNPJ>11222333000181</CNPJ>');
    const teste: any = await (await chamar('/api/captura/testar', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ certificadoId: j.id }),
    })).json();
    expect(teste).toMatchObject({ ok: true });
  });

  it('remover apaga do intermediário', async () => {
    const j: any = await (await enviar(pfxSintetico('ISA CONTADORA:12345678909', 's'), 's')).json();
    const r = await chamar(`/api/certificados/${j.id}`, {
      method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ minhaSenha: 'uma frase de senha longa' }),
    });
    expect(r.status).toBe(200);
    expect(chamadas.at(-1)).toMatchObject({ metodo: 'DELETE', url: `${PONTE}/certificados/${j.id}`, auth: `Bearer ${TOKEN}` });
  });

  it('sem o token configurado, o certificado da ponte não busca e a tela diz o motivo', async () => {
    const j: any = await (await enviar(pfxSintetico('ISA CONTADORA:12345678909', 's'), 's')).json();
    chamadas = [];
    const r: any = await (await chamar(`/api/empresas/${empresaId}/sef/consultar`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ de: '2026-07-01', ate: '2026-07-31' }),
    }, { SEF_PONTE_TOKEN: undefined })).json();
    expect(r.download.erro).toMatch(/intermediário da busca na SEF não está configurado/);
    expect(chamadas).toHaveLength(0);
    expect(j.id).toBeTruthy();
  });
});

describe('02/10: conferência do relatório por produto com o Questor', async () => {
  const { relatorioQuestorSintetico, paginasDoPdf } = await import('./pdf-sintetico');
  let empresaId: string;
  let ck = '';
  const amb = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;
  const enviar = async (pdf: Uint8Array, id = empresaId) => {
    const r = await app.fetch(new Request(`http://x/api/empresas/${id}/relatorios/produtos/questor`, {
      method: 'POST', headers: { Cookie: ck, 'content-type': 'application/json' },
      body: JSON.stringify({ paginas: await paginasDoPdf(pdf) }),
    }), amb());
    return { status: r.status, corpo: (await r.json()) as any };
  };
  const pdf = (o: Partial<Parameters<typeof relatorioQuestorSintetico>[0]> = {}) => relatorioQuestorSintetico({
    empresa: 'MERCADO PILOTO LTDA', cnpj: '11.222.333/0001-81', de: '01/07/2026', ate: '31/07/2026',
    produtos: [
      ['1', '1806.90.00', 'CHOC AO LEITE PT 200G', '10,00', '85,00'],
      ['2', '2202.10.00', 'REFRIG COLA 2L', '12,00', '140,00'],
      ['3', '3402.20.00', 'DET LIQ NEUTRO 500ML', '24,00', '64,00'],
    ],
    total: '289,00',
    ...o,
  });

  beforeEach(async () => {
    empresaId = await repo.criarEmpresa({ cnpj: '11.222.333/0001-81', razaoSocial: 'MERCADO PILOTO LTDA', uf: 'SC', perfil: 'revenda' });
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'nota.xml', conteudo: XML }]);
    const l = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'contadora@alfacontabil.net', senha: 'uma frase de senha longa' }),
    }), amb());
    ck = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;
  });

  it('lê o PDF, compara com o mês do PDF e aponta a diferença e a pista', async () => {
    const { status, corpo } = await enviar(pdf());
    expect(status).toBe(200);
    expect(corpo.competencia).toBe('2026-07');
    expect(corpo.questor).toMatchObject({ cnpj: '11222333000181', produtos: 3, total: 289 });
    expect(corpo.totais).toMatchObject({ questor: 289, nosso: 289, diferenca: 0, ok: 1, diferencas: 2, soQuestor: 0, soAlfa: 0 });
    const difs = corpo.grupos.filter((g: any) => g.situacao === 'diferenca').map((g: any) => [g.nossos[0].descricao, g.diferenca]);
    expect(difs).toEqual([['DET LIQ NEUTRO 500ML', 25.6], ['REFRIG COLA 2L', -25.6]]);
    expect(corpo.pistas[0]).toMatch(/DET LIQ NEUTRO 500ML está R\$ 25,60 a mais no Questor e REFRIG COLA 2L R\$ 25,60 a menos/);
    // Nada fica guardado: nem o PDF, nem a conferência.
    expect(db.consultar("SELECT * FROM auditoria WHERE entidade LIKE '%questor%'")).toHaveLength(0);
  });

  it('recusa relatório de outra empresa, de período que não é o mês fechado, e mês sem notas', async () => {
    const outra = await enviar(pdf({ cnpj: '49.721.215/0001-90', empresa: 'OUTRA EMPRESA LTDA' }));
    expect(outra.status).toBe(400);
    expect(outra.corpo.erro).toMatch(/é de outra empresa \(CNPJ 49\.721\.215\/0001-90, OUTRA EMPRESA LTDA -Matriz\), não de MERCADO PILOTO LTDA/);
    const meio = await enviar(pdf({ de: '01/07/2026', ate: '20/07/2026' }));
    expect(meio.corpo.erro).toMatch(/de 01\/07\/2026 a 20\/07\/2026\. A conferência é por mês fechado/);
    const vazio = await enviar(pdf({ de: '01/08/2026', ate: '31/08/2026' }));
    expect(vazio.corpo.erro).toMatch(/Não há notas de 08\/2026/);
    const soma = await enviar(pdf({ total: '300,00' }));
    expect(soma.corpo.erro).toMatch(/A leitura não fechou/);
  });
});

describe('09/10: antecipação e DIFAL — lista, marca e relatório para o cliente', async () => {
  let empresaId: string;
  let ck = '';
  const amb = (extra: Record<string, unknown> = {}) => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao', ...extra,
  }) as never;
  const chamar = (url: string, metodo = 'GET', corpo?: unknown, extra: Record<string, unknown> = {}) => app.fetch(new Request(`http://x${url}`, {
    method: metodo, headers: { Cookie: ck, 'content-type': 'application/json' },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  }), amb(extra));
  const lista = async (tipo: string) => (await (await chamar(`/api/empresas/${empresaId}/apuracao/${tipo}?competencia=2026-07`)).json()) as any;
  const itens = () => db.consultar<any>('SELECT id, n_item FROM itens ORDER BY n_item');

  beforeEach(async () => {
    empresaId = await repo.criarEmpresa({ cnpj: '11.222.333/0001-81', razaoSocial: 'MERCADO PILOTO LTDA', uf: 'SC', perfil: 'revenda', regime: 'simples_integral' });
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'nota.xml', conteudo: XML }]);
    // Valores fiscais sintéticos: item 1 a 4% em 1102, item 2 a 12% em 1102, item 3 a 12% em 2556.
    const [i1, i2, i3] = itens();
    const fixar = (id: string, cfop: string, base: number, icms: number) => db.consultar(
      'UPDATE itens SET cfop_novo = ?, v_bc_icms = ?, v_icms = ?, valor_contabil = ?, valores_lidos = 1 WHERE id = ?', cfop, base, icms, base, id);
    fixar(i1.id, '1102', 85, 3.4); fixar(i2.id, '1102', 165.6, 19.87); fixar(i3.id, '2556', 38.4, 4.61);
    const l = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'contadora@alfacontabil.net', senha: 'uma frase de senha longa' }),
    }), amb());
    ck = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;
  });

  it('09/11: DIFAL no ITC — sem o login configurado avisa; com ele, passa cada item no simulador e soma', async () => {
    const dif = await lista('difal');
    const notaId = dif.notas[0].notaId;
    const corpo = { competencia: '2026-07', notaId, aliquotaInterna: 17 };
    const url = `/api/empresas/${empresaId}/apuracao/difal/itc`;
    let r = await chamar(url, 'POST', corpo);
    expect(r.status).toBe(400);
    expect(((await r.json()) as any).erro).toMatch(/não está configurado/);

    // O simulador (já logado) devolve a página com o resultado.
    const html = `<input name="c10" type="text" class="dinheiro" id="c10" value="R$ 4,61" disabled>
      <input name="c17" type="text" class="dinheiro" id="c17" value="R$ 40,71" disabled>
      <strong><u>Valor do DIFAL a ser recolhido</u></strong><td><b><u>R$ 2,31</u></b></td>
      <strong><u>Valor Total do DIFAL</u></strong><td><b><u>R$ 2,31</u></b></td>`;
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (u: string) => { urls.push(String(u)); return new Response(html, { status: 200 }); }));
    try {
      r = await chamar(url, 'POST', corpo, { ITC_USUARIO: 'u', ITC_SENHA: 's' });
      expect(r.status).toBe(200);
      const j = (await r.json()) as any;
      expect(j.itens).toHaveLength(1);
      expect(j.itens[0]).toMatchObject({ aliquota: 12, icmsNota: 4.61, icmsProprio: 4.61, baseDifal: 40.71, difal: 2.31, total: 2.31 });
      expect(j.total).toMatchObject({ total: 2.31, difal: 2.31, icmsNota: 4.61, icmsItc: 4.61 });
      expect(urls).toHaveLength(1);
      const q = new URL(urls[0]!).searchParams;
      expect([q.get('c9'), q.get('c18'), q.get('Enviar')]).toEqual(['12', '17', 'Calcular']);

      // Nota que não é do DIFAL deste mês.
      r = await chamar(url, 'POST', { ...corpo, notaId: 'outra' }, { ITC_USUARIO: 'u', ITC_SENHA: 's' });
      expect(r.status).toBe(404);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('09/12: Simples de fora do estado sem ICMS aparece no DIFAL como 12% e vai ao ITC com 12%', async () => {
    const [, , i3] = itens();
    db.consultar("UPDATE itens SET v_bc_icms = 0, v_icms = 0 WHERE id = ?", i3.id);
    // Mesmo estado (a nota é de SC): sem ICMS, não tem DIFAL.
    expect((await lista('difal')).notas).toEqual([]);
    db.consultar("UPDATE notas SET emit_uf = 'BA'");
    const dif = await lista('difal');
    expect(dif.notas.map((n: any) => [n.aliquotas, n.semIcmsNaNota, n.valorContabil, n.icms])).toEqual([[[12], 1, 38.4, 0]]);
    const html = `<input name="c10" type="text" class="dinheiro" id="c10" value="R$ 4,61" disabled>
      <input name="c17" type="text" class="dinheiro" id="c17" value="R$ 40,71" disabled>
      <strong><u>Valor do DIFAL a ser recolhido</u></strong><td><b><u>R$ 2,31</u></b></td>
      <strong><u>Valor Total do DIFAL</u></strong><td><b><u>R$ 2,31</u></b></td>`;
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (u: string) => { urls.push(String(u)); return new Response(html, { status: 200 }); }));
    try {
      const r = await chamar(`/api/empresas/${empresaId}/apuracao/difal/itc`, 'POST', { competencia: '2026-07', notaId: dif.notas[0].notaId, aliquotaInterna: 17 }, { ITC_USUARIO: 'u', ITC_SENHA: 's' });
      expect(r.status).toBe(200);
      const j = (await r.json()) as any;
      expect(j.itens[0]).toMatchObject({ aliquota: 12, semIcms: true, icmsNota: 0, icmsProprio: 4.61, total: 2.31 });
      expect(new URL(urls[0]!).searchParams.get('c9')).toBe('12');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('16/12: antecipação também calcula no ITC, com a alíquota da nota (4%)', async () => {
    const ant = await lista('antecipacao');
    const html = `<input name="c10" type="text" class="dinheiro" id="c10" value="R$ 3,40" disabled>
      <input name="c17" type="text" class="dinheiro" id="c17" value="R$ 98,31" disabled>
      <strong><u>Valor do DIFAL a ser recolhido</u></strong><td><b><u>R$ 13,31</u></b></td>
      <strong><u>Valor Total do DIFAL</u></strong><td><b><u>R$ 13,31</u></b></td>`;
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (u: string) => { urls.push(String(u)); return new Response(html, { status: 200 }); }));
    try {
      const url = `/api/empresas/${empresaId}/apuracao/antecipacao/itc`;
      const r = await chamar(url, 'POST', { competencia: '2026-07', notaId: ant.notas[0].notaId, aliquotaInterna: 17 }, { ITC_USUARIO: 'u', ITC_SENHA: 's' });
      expect(r.status).toBe(200);
      const j = (await r.json()) as any;
      expect(j.itens).toHaveLength(1);
      expect(j.itens[0]).toMatchObject({ aliquota: 4, icmsNota: 3.4, total: 13.31 });
      expect(new URL(urls[0]!).searchParams.get('c9')).toBe('4');
      expect((await chamar(`/api/empresas/${empresaId}/apuracao/outro/itc`, 'POST', { competencia: '2026-07', notaId: 'x' }, { ITC_USUARIO: 'u', ITC_SENHA: 's' })).status).toBe(404);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('separa as candidatas, guarda a marca (com trilha) e o relatório leva o resumo e o PDF de cada nota que fica', async () => {
    const ant = await lista('antecipacao');
    expect(ant.aviso).toBeNull();
    expect(ant.notas).toHaveLength(1);
    expect(ant.notas[0]).toMatchObject({ numero: '504767', situacao: 'conferir', foraPelaAliquota: 1, valorContabil: 85, icms: 3.4, aliquotas: [4] });
    const notaId = ant.notas[0].notaId;

    const dif = await lista('difal');
    expect(dif.notas.map((n: any) => [n.cfops, n.aliquotas, n.valorContabil])).toEqual([[['2556'], [12], 38.4]]);

    // Relatório sem nada marcado: só o resumo dizendo que não tem nota.
    let html = await (await chamar(`/api/empresas/${empresaId}/apuracao/antecipacao/relatorio?competencia=2026-07`)).text();
    expect(html).toContain('Nenhuma nota marcada');

    expect((await chamar(`/api/empresas/${empresaId}/apuracao/antecipacao/${notaId}`, 'PUT', { situacao: 'fica' })).status).toBe(200);
    const depois = await lista('antecipacao');
    expect(depois.notas[0]).toMatchObject({ situacao: 'fica', marcadoPor: 'Contadora' });
    expect(depois.totais).toMatchObject({ fica: 1, conferir: 0, valorContabilFica: 85, icmsFica: 3.4 });
    // A marca de um tipo não vale para o outro.
    expect((await lista('difal')).notas[0].situacao).toBe('conferir');
    expect(db.consultar("SELECT valor_antes, valor_depois FROM auditoria WHERE entidade = 'apuracao'"))
      .toEqual([{ valor_antes: 'nota 504767: a conferir', valor_depois: 'nota 504767: fica' }]);

    html = await (await chamar(`/api/empresas/${empresaId}/apuracao/antecipacao/relatorio?competencia=2026-07`)).text();
    expect(html).toContain('Antecipação de ICMS — julho de 2026');
    expect(html).toContain('MERCADO PILOTO LTDA · CNPJ 11.222.333/0001-81');
    expect(html).toMatch(/Total · 1 nota\(s\)<\/td><td class="n">85,00<\/td><td class="n">85,00<\/td><td class="n">3,40/);
    expect(html.match(/<h1>DANFE<\/h1>/g)).toHaveLength(1);
    expect(html).not.toContain('window.print(); }, 400');

    // Desmarcar volta para "a conferir".
    await chamar(`/api/empresas/${empresaId}/apuracao/antecipacao/${notaId}`, 'PUT', { situacao: null });
    expect((await lista('antecipacao')).notas[0].situacao).toBe('conferir');
  });

  it('antecipação só para o Simples; sem regime, avisa e mostra', async () => {
    db.consultar("UPDATE empresas SET regime = 'presumido'");
    const pres = await lista('antecipacao');
    expect(pres.aviso).toMatch(/não é do Simples/);
    expect(pres.notas).toHaveLength(0);
    expect((await lista('difal')).notas).toHaveLength(1); // DIFAL não depende do regime

    db.consultar('UPDATE empresas SET regime = NULL');
    const sem = await lista('antecipacao');
    expect(sem.aviso).toMatch(/regime tributário desta empresa não está preenchido/);
    expect(sem.notas).toHaveLength(1);
  });

  it('apagar a nota leva a marca junto; nota cancelada não aparece', async () => {
    const notaId = (await lista('antecipacao')).notas[0].notaId;
    await chamar(`/api/empresas/${empresaId}/apuracao/antecipacao/${notaId}`, 'PUT', { situacao: 'sai' });
    db.consultar("UPDATE notas SET cancelada_em = '2026-07-20T00:00:00Z'");
    expect((await lista('antecipacao')).notas).toHaveLength(0);
    expect((await chamar(`/api/notas/${notaId}`, 'DELETE')).status).toBe(200);
    expect(db.consultar('SELECT * FROM apuracao_marcas')).toHaveLength(0);
  });

  it('DANFE ao lado na tela não abre a impressão', async () => {
    const notaId = (await lista('antecipacao')).notas[0].notaId;
    const ao = await (await chamar(`/api/notas/${notaId}/danfe?imprimir=0`)).text();
    expect(ao).toContain('<h1>DANFE</h1>');
    expect(ao).not.toContain('window.print(); }, 400');
    expect(await (await chamar(`/api/notas/${notaId}/danfe`)).text()).toContain('window.print(); }, 400');
  });
});

describe('15/10: acesso "Somente leitura" e "manter conectado por 30 dias"', () => {
  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;
  const entrar = async (email: string, lembrar?: boolean) => app.fetch(new Request('http://x/api/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, senha: 'uma frase de senha longa', ...(lembrar === undefined ? {} : { lembrar }) }),
  }), ambiente());
  const como = (ck: string) => (c: string, o: RequestInit = {}) => app.fetch(new Request(`http://x${c}`, {
    ...o, headers: { 'content-type': 'application/json', Cookie: ck, ...(o.headers ?? {}) },
  }), ambiente());

  it('o papel existe e só tem permissões de ver', () => {
    const p = (db.consultar(`SELECT permissao FROM papel_permissoes WHERE papel_id = 'papel-leitura' ORDER BY permissao`) as any[]).map((r) => r.permissao);
    expect(p).toEqual(['auditoria.visualizar', 'empresas.todas', 'empresas.visualizar', 'notas.visualizar', 'regras.visualizar']);
  });

  it('sessão de 12 horas por padrão e de 30 dias quando marca "manter conectado"', async () => {
    const idade = (r: Response) => Number(/Max-Age=(\d+)/.exec(r.headers.get('Set-Cookie') ?? '')?.[1]);
    expect(idade(await entrar('contadora@alfacontabil.net'))).toBe(12 * 3600);
    expect(idade(await entrar('contadora@alfacontabil.net', false))).toBe(12 * 3600);
    const r = await entrar('contadora@alfacontabil.net', true);
    expect(idade(r)).toBe(30 * 24 * 3600);
    const s = db.consultar('SELECT criada_em, expira_em FROM sessoes ORDER BY criada_em DESC LIMIT 1')[0] as any;
    expect((Date.parse(s.expira_em) - Date.parse(s.criada_em)) / 3600_000).toBeCloseTo(30 * 24, 0);
  });

  it('quem é "Somente leitura" vê todas as empresas e as notas, não altera nada, e abrir a nota não muda palpite', async () => {
    const empresaId = await repo.criarEmpresa({ cnpj: '11222333000181', razaoSocial: 'EMPRESA TESTE', uf: 'SC', perfil: 'revenda' });
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'a.xml', conteudo: outraNota(XML, '71') }]);
    await db.prepare('INSERT INTO usuarios (id, tenant_id, email, nome, senha_hash, criado_em) VALUES (?,?,?,?,?,?)')
      .bind('u-leitura', 'alfa', 'leitura@alfacontabil.net', 'Claude (somente leitura)',
        await gerarHashSenha('uma frase de senha longa'), new Date().toISOString()).run();
    await db.prepare('INSERT INTO usuario_papeis (usuario_id, papel_id) VALUES (?,?)').bind('u-leitura', 'papel-leitura').run();
    const ck = ((await entrar('leitura@alfacontabil.net', true)).headers.get('Set-Cookie') ?? '').split(';')[0]!;
    const req = como(ck);

    const empresas = await (await req('/api/empresas')).json() as any[];
    expect(empresas.map((e) => e.id)).toContain(empresaId);
    const nota = (db.consultar('SELECT id FROM notas')[0] as any).id;
    // Palpite "velho" num item não conferido: quem pode editar atualizaria ao abrir.
    db.consultar(`UPDATE itens SET cfop_novo = '9999', cfop_origem = 'perfil' WHERE nota_id = ?`, nota);
    db.consultar(`INSERT INTO regras (id, tenant_id, empresa_id, nivel, chave, campo, valor, criada_em)
                  SELECT 'r-teste', 'alfa', ?, 1, n.emit_cnpj || '|' || UPPER(TRIM(i.c_prod)) || '#' || TRIM(i.cfop_original), 'cfop', '1101', '2026-10-01'
                    FROM itens i JOIN notas n ON n.id = i.nota_id WHERE i.nota_id = ? AND i.n_item = 1`, empresaId, nota);
    const antes = JSON.stringify(db.consultar('SELECT * FROM itens ORDER BY id'));
    expect((await req(`/api/notas/${nota}`)).status).toBe(200);
    expect(JSON.stringify(db.consultar('SELECT * FROM itens ORDER BY id'))).toBe(antes);
    expect((await req(`/api/empresas/${empresaId}/relatorios/cfop?competencia=2026-08`)).status).toBe(200);
    expect((await req(`/api/pendencias`)).status).toBe(200);

    const item = (db.consultar('SELECT id FROM itens WHERE nota_id = ? ORDER BY n_item', nota)[0] as any).id;
    expect((await req(`/api/itens/${item}`, { method: 'PATCH', body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor: '1102' }] }) })).status).toBe(403);
    expect((await req(`/api/notas/${nota}/conferir`, { method: 'POST', body: JSON.stringify({ itens: [item] }) })).status).toBe(403);
    expect((await req('/api/regras-icms/1102', { method: 'PUT', body: JSON.stringify({ regra: 'outras', grupo: 'presumido' }) })).status).toBe(403);
    expect(JSON.stringify(db.consultar('SELECT * FROM itens ORDER BY id'))).toBe(antes);

    // Quem pode editar, ao abrir, recebe o palpite atualizado (o comportamento de 13/10 continua).
    const ckAdmin = ((await entrar('contadora@alfacontabil.net')).headers.get('Set-Cookie') ?? '').split(';')[0]!;
    await como(ckAdmin)(`/api/notas/${nota}`);
    expect((db.consultar('SELECT cfop_novo FROM itens WHERE nota_id = ? AND n_item = 1', nota)[0] as any).cfop_novo).toBe('1101');
  });
});

describe('16/10: assistente — ela conversa, a IA propõe, só o clique dela grava', () => {
  /* Pedido da Taís no áudio de 15/10: conversar com uma IA para marcar produtos como
     "precisa atenção" ou "automático, não precisa olhar". A IA é trocada por respostas
     gravadas; o resto (rotas, banco, permissões, trilha) é o de verdade. */
  const ambiente = (extra: Record<string, unknown> = {}) => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao', ...extra,
  }) as never;
  const entrar = async (email: string) => ((await app.fetch(new Request('http://x/api/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, senha: 'uma frase de senha longa' }),
  }), ambiente())).headers.get('Set-Cookie') ?? '').split(';')[0]!;
  const como = (ck: string, extra: Record<string, unknown> = {}) => (c: string, o: RequestInit = {}) => app.fetch(new Request(`http://x${c}`, {
    ...o, headers: { 'content-type': 'application/json', Cookie: ck, ...(o.headers ?? {}) },
  }), ambiente(extra));

  let empresaId = '';
  let nota = '';
  let itens: any[] = [];
  let cnpj = '';
  let req: ReturnType<typeof como>;

  beforeEach(async () => {
    empresaId = await repo.criarEmpresa({ cnpj: '11222333000181', razaoSocial: 'RESTAURANTE PILOTO LTDA', uf: 'SC', perfil: 'revenda' });
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'a.xml', conteudo: outraNota(XML, '72') }]);
    nota = (db.consultar('SELECT id, emit_cnpj FROM notas')[0] as any).id;
    cnpj = (db.consultar('SELECT emit_cnpj FROM notas')[0] as any).emit_cnpj;
    itens = db.consultar('SELECT id, n_item, TRIM(c_prod) AS c_prod, TRIM(cfop_original) AS saida, x_prod_original FROM itens WHERE nota_id = ? ORDER BY n_item', nota) as any[];
    req = como(await entrar('contadora@alfacontabil.net'));
  });
  afterEach(() => vi.unstubAllGlobals());

  const marcar = (corpo: object, r = req) => r(`/api/empresas/${empresaId}/marcas-produto`, { method: 'POST', body: JSON.stringify(corpo) });
  const alertasDo = async (codigo: string) =>
    ((await (await req(`/api/notas/${nota}`)).json()) as any).itens.find((i: any) => i.c_prod.trim() === codigo);

  it('sem a chave da IA no servidor, diz que não está ligado e não chama ninguém', async () => {
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    const r = await req(`/api/empresas/${empresaId}/assistente`, { method: 'POST', body: JSON.stringify({ mensagens: [{ papel: 'ela', texto: 'oi' }] }) });
    expect(r.status).toBe(503);
    expect(((await r.json()) as any).desligado).toBe(true);
    expect(f).not.toHaveBeenCalled();
  });

  it('a IA procura nos produtos DESTA empresa e propõe; nada muda até ela confirmar', async () => {
    const [a, b] = itens;
    const palavra = String(a.x_prod_original).split(/\s+/)[0];
    const pedidos: any[] = [];
    const chamada = (call_id: string, name: string, args: unknown) => ({ type: 'function_call', call_id, name, arguments: JSON.stringify(args) });
    const roteiro = [
      { output: [chamada('c1', 'procurar_produtos', { texto: palavra })] },
      { output: [chamada('c2', 'propor_marcas', { acoes: [
        { tipo: 'automatico', cnpj, codigo: a.c_prod, cfop_que_veio: a.saida, cfop_entrada: '1403' },
        { tipo: 'atencao', cnpj, codigo: b.c_prod, observacao: 'às vezes é uso e consumo' },
        { tipo: 'atencao', cnpj, codigo: 'NAO-EXISTE' },
      ] })] },
      { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Separei dois para você confirmar.' }] }] },
    ];
    vi.stubGlobal('fetch', vi.fn(async (_u: any, init: any) => {
      pedidos.push(JSON.parse(init.body));
      return new Response(JSON.stringify(roteiro.shift()), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const antes = JSON.stringify([db.consultar('SELECT * FROM regras ORDER BY id'), db.consultar('SELECT * FROM itens ORDER BY id')]);
    const r = await como(await entrar('contadora@alfacontabil.net'), { OPENAI_API_KEY: 'k-teste' })(
      `/api/empresas/${empresaId}/assistente`,
      { method: 'POST', body: JSON.stringify({ mensagens: [{ papel: 'assistente', texto: 'Oi!' }, { papel: 'ela', texto: `o ${palavra} é sempre 1403` }] }) },
    );
    expect(r.status).toBe(200);
    const j: any = await r.json();
    expect(j.texto).toBe('Separei dois para você confirmar.');
    expect(j.propostas.map((p: any) => [p.tipo, p.codigo, p.cfop ?? null])).toEqual([['automatico', a.c_prod, '1403'], ['atencao', b.c_prod, null]]);
    expect(pedidos[0].input).toEqual([
      { role: 'developer', content: expect.stringContaining('Empresa aberta:') },
      { role: 'user', content: `o ${palavra} é sempre 1403` },
    ]);
    const busca = pedidos[1].input.at(-1);
    expect(busca).toMatchObject({ type: 'function_call_output', call_id: 'c1' });
    expect(busca.output).toContain(a.c_prod);
    expect(JSON.parse(pedidos[2].input.at(-1).output).recusadas).toHaveLength(1);
    // Nada gravado: nem regra, nem item, nem marca.
    expect(JSON.stringify([db.consultar('SELECT * FROM regras ORDER BY id'), db.consultar('SELECT * FROM itens ORDER BY id')])).toBe(antes);
    expect(db.consultar('SELECT * FROM produto_atencao')).toHaveLength(0);
  });

  // Bateria 16/10 ("como a contadora faria"): o que ela escreve por extenso tem que achar o
  // nome abreviado da nota; confirmar de novo não repete nada; conversa longa não trava.
  const iaGravada = (roteiro: any[], pedidos: any[]) => vi.fn(async (_u: any, init: any) => {
    pedidos.push(JSON.parse(init.body));
    return new Response(JSON.stringify(roteiro.shift() ?? { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }] }),
      { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const buscaPelaIa = async (texto: string) => {
    const pedidos: any[] = [];
    vi.stubGlobal('fetch', iaGravada([{ output: [{ type: 'function_call', call_id: 'c1', name: 'procurar_produtos', arguments: JSON.stringify({ texto }) }] }], pedidos));
    const r = await como(await entrar('contadora@alfacontabil.net'), { OPENAI_API_KEY: 'k' })(
      `/api/empresas/${empresaId}/assistente`, { method: 'POST', body: JSON.stringify({ mensagens: [{ papel: 'ela', texto }] }) });
    expect(r.status).toBe(200);
    return JSON.parse(pedidos[1].input.at(-1).output);
  };

  it('busca da IA: "refrigerante" acha "REFRIG" da nota (aproximada), e o que não existe não acha', async () => {
    const [a] = itens;
    db.consultar(`UPDATE itens SET x_prod_original = 'REFRIG GUARANA LATA 350ML', x_prod_novo = NULL WHERE id = ?`, a.id);
    const exata = await buscaPelaIa('refrig guarana');
    expect(exata.map((x: any) => x.codigo)).toContain(a.c_prod);
    expect(exata.every((x: any) => !x.aproximado)).toBe(true);
    const aprox = await buscaPelaIa('refrigerante de lata');
    expect(aprox[0]).toMatchObject({ codigo: a.c_prod, aproximado: true });
    expect(await buscaPelaIa('margarina')).toEqual({ nada: 'nenhum produto com esse texto nesta empresa' });
  });

  it('confirmar de novo o mesmo "automático" responde que já estava assim e não repete a trilha', async () => {
    const [a] = itens;
    const corpo = { tipo: 'automatico', cnpj, codigo: a.c_prod, cfopVeio: a.saida, cfop: '1403' };
    expect(((await (await marcar(corpo)).json()) as any).mudou).toBe(true);
    expect(((await (await marcar(corpo)).json()) as any).mudou).toBe(false);
    expect(db.consultar(`SELECT 1 FROM auditoria WHERE campo = 'produto_automatico'`)).toHaveLength(1);
    // Outro CFOP muda de verdade.
    expect(((await (await marcar({ ...corpo, cfop: '1102' })).json()) as any).mudou).toBe(true);
  });

  it('conversa longa (mais de 30 mensagens) não trava: a IA recebe só o fim', async () => {
    const pedidos: any[] = [];
    vi.stubGlobal('fetch', iaGravada([], pedidos));
    const mensagens = Array.from({ length: 45 }, (_, k) => ({ papel: k % 2 ? 'assistente' : 'ela', texto: `mensagem ${k}` }));
    const r = await como(await entrar('contadora@alfacontabil.net'), { OPENAI_API_KEY: 'k' })(
      `/api/empresas/${empresaId}/assistente`, { method: 'POST', body: JSON.stringify({ mensagens }) });
    expect(r.status).toBe(200);
    const conversa = pedidos[0].input.filter((x: any) => x.role !== 'developer');
    expect(conversa.length).toBeLessThanOrEqual(30);
    expect(conversa[0].role).toBe('user');
    expect(conversa.at(-1)).toEqual({ role: 'user', content: 'mensagem 44' });
  });

  it('"sempre conferir" acende o aviso na linha e tira do "veio pronta"; tirar desliga sem apagar', async () => {
    const [a] = itens;
    // O item vem "pronto": CFOP de regra do próprio produto, ativa e igual.
    db.consultar(`INSERT INTO regras (id, tenant_id, empresa_id, nivel, chave, campo, valor, ativa, criada_em)
                  VALUES ('r-pronto', 'alfa', ?, 1, ?, 'cfop', '1101', 1, '2026-10-01')`, empresaId, `${cnpj}|${a.c_prod.toUpperCase()}#${a.saida}`);
    db.consultar(`UPDATE itens SET cfop_novo = '1101', cfop_origem = 'regra:r-pronto' WHERE id = ?`, a.id);
    const prontos = async () => ((await (await req(`/api/empresas/${empresaId}/notas`)).json()) as any[])[0].itens_prontos;
    expect(await prontos()).toBe(1);

    const r = await marcar({ tipo: 'atencao', cnpj, codigo: a.c_prod, observacao: 'varia conforme o uso' });
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).mudou).toBe(true);
    expect((await alertasDo(a.c_prod)).alertas).toContainEqual(expect.objectContaining({ codigo: 'pediu-atencao', detalhe: expect.stringContaining('varia conforme o uso') }));
    expect(await prontos()).toBe(0);
    expect(((await (await req(`/api/empresas/${empresaId}/marcas-produto`)).json()) as any).atencao).toEqual([
      expect.objectContaining({ cnpj, codigo: a.c_prod, observacao: 'varia conforme o uso' }),
    ]);

    expect(((await (await marcar({ tipo: 'tirar_atencao', cnpj, codigo: a.c_prod })).json()) as any).mudou).toBe(true);
    expect((await alertasDo(a.c_prod)).alertas.some((x: any) => x.codigo === 'pediu-atencao')).toBe(false);
    expect(await prontos()).toBe(1);
    const linhas = db.consultar('SELECT removido_em FROM produto_atencao') as any[];
    expect(linhas).toHaveLength(1);
    expect(linhas[0].removido_em).toBeTruthy();
    expect(db.consultar(`SELECT 1 FROM auditoria WHERE campo = 'produto_atencao'`)).toHaveLength(2);
  });

  it('"automático" fixa o padrão do produto naquela operação, e a nota aberta já vem com ele', async () => {
    const [a] = itens;
    const r = await marcar({ tipo: 'automatico', cnpj, codigo: a.c_prod, cfopVeio: a.saida, cfop: '1403' });
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).mudou).toBe(true);
    const regra = db.consultar(`SELECT valor, fixada FROM regras WHERE nivel = 1 AND chave = ?`, `${cnpj}|${a.c_prod.toUpperCase()}#${a.saida}`)[0] as any;
    expect(regra).toEqual({ valor: '1403', fixada: 1 });
    const linha = await alertasDo(a.c_prod);
    expect(linha.cfop_novo).toBe('1403');
    expect(linha.procedencia.fonte).toBe('fixada');
    expect(db.consultar(`SELECT 1 FROM auditoria WHERE campo = 'produto_automatico'`)).toHaveLength(1);
  });

  it('a proposta é conferida de novo no servidor, e cada marca pede a permissão de sempre', async () => {
    const [a] = itens;
    expect((await marcar({ tipo: 'atencao', cnpj, codigo: 'NAO-EXISTE' })).status).toBe(400);
    expect((await marcar({ tipo: 'automatico', cnpj, codigo: a.c_prod, cfop: '1403' })).status).toBe(400); // sem o CFOP que veio
    expect((await marcar({ tipo: 'automatico', cnpj, codigo: a.c_prod, cfopVeio: a.saida, cfop: '5102' })).status).toBe(400); // CFOP de saída não serve
    await db.prepare('INSERT INTO usuarios (id, tenant_id, email, nome, senha_hash, criado_em) VALUES (?,?,?,?,?,?)')
      .bind('u-leitura', 'alfa', 'leitura@alfacontabil.net', 'Leitura', await gerarHashSenha('uma frase de senha longa'), new Date().toISOString()).run();
    await db.prepare('INSERT INTO usuario_papeis (usuario_id, papel_id) VALUES (?,?)').bind('u-leitura', 'papel-leitura').run();
    const leitura = como(await entrar('leitura@alfacontabil.net'));
    expect((await marcar({ tipo: 'atencao', cnpj, codigo: a.c_prod }, leitura)).status).toBe(403);
    expect((await marcar({ tipo: 'automatico', cnpj, codigo: a.c_prod, cfopVeio: a.saida, cfop: '1403' }, leitura)).status).toBe(403);
    expect(db.consultar('SELECT * FROM produto_atencao')).toHaveLength(0);
    expect(db.consultar('SELECT 1 FROM regras WHERE fixada = 1')).toHaveLength(0);
  });
  /* 19/10 (Mateus): "isso tem que ficar gravado, para que possamos usar para ajustar a IA,
     ver o que ela está falando e sugerindo. Ela deve também poder falar o que deve ser
     ajustado, e conseguir referenciar o que". */
  const fala = (t: string) => ({ output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: t }] }] });
  const ferramenta = (call_id: string, name: string, args: unknown) => ({ output: [{ type: 'function_call', call_id, name, arguments: JSON.stringify(args) }] });
  const conversarCom = async (roteiro: any[], mensagens: any[], conversaId?: string, r?: ReturnType<typeof como>) => {
    vi.stubGlobal('fetch', iaGravada(roteiro, []));
    const quem = r ?? como(await entrar('contadora@alfacontabil.net'), { OPENAI_API_KEY: 'k' });
    return quem(`/api/empresas/${empresaId}/assistente`, { method: 'POST', body: JSON.stringify({ mensagens, conversaId }) });
  };

  it('grava a conversa: o que ela escreveu, o que a IA procurou e viu, o que propôs; a segunda mensagem segue na mesma', async () => {
    const [a] = itens;
    const palavra = String(a.x_prod_original).split(/\s+/)[0];
    const r1 = await conversarCom([
      ferramenta('c1', 'procurar_produtos', { texto: palavra }),
      ferramenta('c2', 'propor_marcas', { acoes: [{ tipo: 'atencao', cnpj, codigo: a.c_prod }, { tipo: 'atencao', cnpj, codigo: 'NAO-EXISTE' }] }),
      fala('Separei um para você confirmar.'),
    ], [{ papel: 'assistente', texto: 'Oi!' }, { papel: 'ela', texto: `o ${palavra} sempre conferir` }]);
    expect(r1.status).toBe(200);
    const j1: any = await r1.json();
    expect(j1.conversaId).toBeTruthy();
    expect(j1.mensagemId).toBeTruthy();
    const msgs = db.consultar('SELECT * FROM assistente_mensagem ORDER BY ordem') as any[];
    expect(msgs.map((m) => [m.ordem, m.papel, m.texto])).toEqual([[1, 'ela', `o ${palavra} sempre conferir`], [2, 'assistente', 'Separei um para você confirmar.']]);
    const passos = JSON.parse(msgs[1].passos);
    expect(passos[0]).toMatchObject({ ferramenta: 'procurar_produtos', texto: palavra });
    expect(passos[0].achados.map((x: any) => x.codigo)).toContain(a.c_prod);
    expect(passos[1]).toMatchObject({ ferramenta: 'propor_marcas', aceitas: 1, recusadas: [expect.stringContaining('NAO-EXISTE')] });
    expect(JSON.parse(msgs[1].propostas).map((x: any) => x.codigo)).toEqual([a.c_prod]);
    expect(JSON.parse(msgs[1].uso)).toMatchObject({ chamadas: 3 });
    expect(msgs[1].id).toBe(j1.mensagemId);

    const r2 = await conversarCom([fala('Certo.')], [
      { papel: 'ela', texto: `o ${palavra} sempre conferir` }, { papel: 'assistente', texto: j1.texto }, { papel: 'ela', texto: 'obrigada' },
    ], j1.conversaId);
    expect(((await r2.json()) as any).conversaId).toBe(j1.conversaId);
    expect(db.consultar('SELECT * FROM assistente_conversa')).toHaveLength(1);
    expect((db.consultar('SELECT ordem, texto FROM assistente_mensagem ORDER BY ordem') as any[]).slice(2))
      .toEqual([{ ordem: 3, texto: 'obrigada' }, { ordem: 4, texto: 'Certo.' }]);
    // Nada disso marcou produto.
    expect(db.consultar('SELECT * FROM produto_atencao')).toHaveLength(0);
  });

  it('erro da IA também fica gravado, e a conversa de outra pessoa não é continuada', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 429 })));
    const r = await como(await entrar('contadora@alfacontabil.net'), { OPENAI_API_KEY: 'k' })(
      `/api/empresas/${empresaId}/assistente`, { method: 'POST', body: JSON.stringify({ mensagens: [{ papel: 'ela', texto: 'oi' }] }) });
    expect(r.status).toBe(502);
    const j: any = await r.json();
    expect(j.conversaId).toBeTruthy();
    expect((db.consultar(`SELECT erro FROM assistente_mensagem WHERE papel = 'assistente'`)[0] as any).erro).toContain('sem crédito');

    // Outra pessoa mandando o id dela abre conversa própria, não escreve na dela.
    await db.prepare('INSERT INTO usuarios (id, tenant_id, email, nome, senha_hash, criado_em) VALUES (?,?,?,?,?,?)')
      .bind('u-op', 'alfa', 'operador@alfacontabil.net', 'Operador', await gerarHashSenha('uma frase de senha longa'), new Date().toISOString()).run();
    await db.prepare('INSERT INTO usuario_papeis (usuario_id, papel_id) VALUES (?,?)').bind('u-op', 'papel-operador').run();
    await db.prepare('INSERT INTO usuario_empresas (usuario_id, empresa_id) VALUES (?,?)').bind('u-op', empresaId).run();
    const op = como(await entrar('operador@alfacontabil.net'), { OPENAI_API_KEY: 'k' });
    const r2 = await conversarCom([fala('Oi.')], [{ papel: 'ela', texto: 'oi' }], j.conversaId, op);
    expect(r2.status).toBe(200);
    expect(((await r2.json()) as any).conversaId).not.toBe(j.conversaId);
    expect(db.consultar('SELECT * FROM assistente_conversa')).toHaveLength(2);
    // E o operador não vê a tela de revisão (é de quem consulta a trilha).
    expect((await op('/api/assistente/conversas')).status).toBe(403);
  });

  it('confirmar, deixar de lado e "Ajustar" ficam presos à resposta; a IA anota o ajuste quando ela corrige', async () => {
    const [a, b] = itens;
    const r1 = await conversarCom([
      ferramenta('c1', 'propor_marcas', { acoes: [{ tipo: 'atencao', cnpj, codigo: a.c_prod }, { tipo: 'atencao', cnpj, codigo: b.c_prod }] }),
      fala('Separei dois.'),
    ], [{ papel: 'ela', texto: 'esses dois sempre conferir' }]);
    const j1: any = await r1.json();
    // Confirmou o primeiro (pela rota de sempre, dizendo de qual resposta veio) e deixou o segundo de lado.
    expect((await marcar({ tipo: 'atencao', cnpj, codigo: a.c_prod, mensagemId: j1.mensagemId })).status).toBe(200);
    const evento = (corpo: object, id = j1.mensagemId) => req(`/api/assistente/mensagens/${id}/eventos`, { method: 'POST', body: JSON.stringify(corpo) });
    expect((await evento({ tipo: 'descartou', proposta: j1.propostas[1] })).status).toBe(200);
    expect((await evento({ tipo: 'ajuste', texto: 'não precisava perguntar, era óbvio' })).status).toBe(200);
    expect((await evento({ tipo: 'ajuste', texto: '   ' })).status).toBe(400);
    expect((await evento({ tipo: 'ajuste', texto: 'x' }, 'nao-existe')).status).toBe(404);

    // Na mensagem seguinte ela corrige; a IA anota, e o ajuste aponta para a resposta que ela corrigiu.
    const r2 = await conversarCom([
      ferramenta('c1', 'anotar_ajuste', { o_que_mudar: 'o segundo não era esse', sobre: 'propus o código ' + b.c_prod }),
      fala('Anotado. Qual era?'),
    ], [{ papel: 'ela', texto: 'esses dois sempre conferir' }, { papel: 'assistente', texto: 'Separei dois.' }, { papel: 'ela', texto: 'errou, o segundo não era esse' }], j1.conversaId);
    const j2: any = await r2.json();
    expect(j2.texto).toBe('Anotado. Qual era?');
    const evs = db.consultar('SELECT mensagem_id, tipo, origem, texto, sobre FROM assistente_evento ORDER BY criado_em, rowid') as any[];
    expect(evs.map((v) => [v.mensagem_id === j1.mensagemId, v.tipo, v.origem])).toEqual([
      [true, 'confirmou', 'tela'], [true, 'descartou', 'tela'], [true, 'ajuste', 'tela'], [true, 'ajuste', 'ia'],
    ]);
    expect(evs[3]).toMatchObject({ texto: 'o segundo não era esse', sobre: expect.stringContaining(b.c_prod) });

    // A revisão mostra tudo isso, por dia, e o filtro "com ajuste".
    const hoje = new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10);
    const lista: any = await (await req(`/api/assistente/conversas?de=${hoje}&comAjuste=1`)).json();
    expect(lista.conversas).toHaveLength(1);
    expect(lista.conversas[0]).toMatchObject({ id: j1.conversaId, perguntas: 2, propostas: 2, confirmadas: 1, descartadas: 1, ajustes: 2, erros: 0, primeira: 'esses dois sempre conferir' });
    const ontem = new Date(Date.now() - 27 * 3600_000).toISOString().slice(0, 10);
    expect(((await (await req(`/api/assistente/conversas?de=${ontem}&ate=${ontem}`)).json()) as any).conversas).toHaveLength(0);
    const conversa: any = await (await req(`/api/assistente/conversas/${j1.conversaId}`)).json();
    expect(conversa.mensagens.map((m: any) => m.papel)).toEqual(['ela', 'assistente', 'ela', 'assistente']);
    expect(conversa.mensagens[1].eventos.map((v: any) => v.tipo)).toEqual(['confirmou', 'descartou', 'ajuste', 'ajuste']);
    expect(conversa.mensagens[3].passos[0]).toMatchObject({ ferramenta: 'anotar_ajuste' });
    // Só registro: a marca é a do clique, nada a mais.
    expect(db.consultar('SELECT c_prod FROM produto_atencao WHERE removido_em IS NULL')).toEqual([{ c_prod: a.c_prod }]);
  });
});

describe('22/10: pacote 2 da reunião de 15/10', () => {
  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;
  const entrar = async (email: string) => ((await app.fetch(new Request('http://x/api/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, senha: 'uma frase de senha longa' }),
  }), ambiente())).headers.get('Set-Cookie') ?? '').split(';')[0]!;
  const como = (ck: string) => (c: string, o: RequestInit = {}) => app.fetch(new Request(`http://x${c}`, {
    ...o, headers: { 'content-type': 'application/json', Cookie: ck, ...(o.headers ?? {}) },
  }), ambiente());
  const novoUsuario = async (id: string, email: string, papel: string, extra = '') => {
    await db.prepare(`INSERT INTO usuarios (id, tenant_id, email, nome, senha_hash, criado_em${extra ? ', pendente' : ''}) VALUES (?,?,?,?,?,?${extra ? ', 1' : ''})`)
      .bind(id, 'alfa', email, id, await gerarHashSenha('uma frase de senha longa'), new Date().toISOString()).run();
    await db.prepare('INSERT INTO usuario_papeis (usuario_id, papel_id) VALUES (?,?)').bind(id, papel).run();
  };
  let req: ReturnType<typeof como>;
  beforeEach(async () => { req = como(await entrar('contadora@alfacontabil.net')); });
  const post = (c: string, corpo: unknown, r = req) => r(c, { method: 'POST', body: JSON.stringify(corpo) });

  it('empresa nova já vem liberada para todos os usuários ativos e com o segmento; mudar o segmento fica na trilha', async () => {
    await novoUsuario('u-op', 'op@alfacontabil.net', 'papel-operador');
    await novoUsuario('u-pend', 'pend@alfacontabil.net', 'papel-operador', 'pendente');
    const r = await post('/api/empresas', { cnpj: '11222333000181', razaoSocial: 'RESTAURANTE NOVO LTDA', uf: 'SC', perfil: 'revenda', segmento: '  Restaurante ' });
    expect(r.status).toBe(201);
    const { id } = (await r.json()) as any;
    const vinculados = (db.consultar('SELECT usuario_id FROM usuario_empresas WHERE empresa_id = ? ORDER BY usuario_id', id) as any[]).map((x) => x.usuario_id);
    expect(vinculados).toEqual(['u-op', 'u1']);
    expect((db.consultar('SELECT segmento FROM empresas WHERE id = ?', id)[0] as any).segmento).toBe('Restaurante');
    expect((await req(`/api/empresas/${id}`, { method: 'PATCH', body: JSON.stringify({ segmento: 'Imobiliária' }) })).status).toBe(200);
    expect(db.consultar(`SELECT valor_antes, valor_depois FROM auditoria WHERE entidade = 'empresa' AND campo = 'segmento'`)).toEqual([{ valor_antes: 'Restaurante', valor_depois: 'Imobiliária' }]);
    // Quem desmarca na criação não libera.
    const r2b = await post('/api/empresas', { cnpj: '11222333000262', razaoSocial: 'OUTRA LTDA', uf: 'SC', perfil: 'revenda', liberarParaTodos: false });
    expect(db.consultar('SELECT 1 FROM usuario_empresas WHERE empresa_id = ?', ((await r2b.json()) as any).id)).toHaveLength(0);
  });

  it('regra por segmento: a linha avisa e o relatório marca; operador não cria; tirar não apaga', async () => {
    const empresaId = await repo.criarEmpresa({ cnpj: '11222333000181', razaoSocial: 'IMOBILIARIA PILOTO LTDA', uf: 'SC', perfil: 'revenda', segmento: 'Imobiliária' });
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'a.xml', conteudo: outraNota(XML, '81') }]);
    const nota = (db.consultar('SELECT id FROM notas')[0] as any).id;
    const r1 = await post('/api/segmentos/regras', { segmento: 'imobiliária', cfop: '1102', observacao: 'imobiliária não compra mercadoria' });
    expect(r1.status).toBe(201);
    expect((await post('/api/segmentos/regras', { segmento: 'IMOBILIÁRIA', cfop: '1102', observacao: 'imobiliária não compra mercadoria' })).status).toBe(200);
    expect((await post('/api/segmentos/regras', { segmento: 'Imobiliária', cfop: '5102' })).status).toBe(400);

    const itens = ((await (await req(`/api/notas/${nota}`)).json()) as any).itens;
    const em1102 = itens.filter((i: any) => i.cfop_novo === '1102');
    expect(em1102.length).toBeGreaterThan(0);
    for (const i of em1102) {
      expect(i.alertas).toContainEqual(expect.objectContaining({ codigo: 'segmento_cfop', titulo: '1102 não combina com Imobiliária', detalhe: expect.stringContaining('não compra mercadoria') }));
    }
    expect(itens.filter((i: any) => i.cfop_novo !== '1102').every((i: any) => !i.alertas.some((a: any) => a.codigo === 'segmento_cfop'))).toBe(true);
    const rel = (await (await req(`/api/empresas/${empresaId}/relatorios/cfop`)).json()) as any;
    expect(rel.segmento).toEqual({ nome: 'Imobiliária', proibidos: { '1102': 'imobiliária não compra mercadoria' } });
    const segs = ((await (await req('/api/segmentos')).json()) as any).segmentos;
    expect(segs).toEqual([expect.objectContaining({ nome: 'Imobiliária', empresas: 1, regras: [expect.objectContaining({ cfop: '1102' })] })]);

    await novoUsuario('u-op', 'op@alfacontabil.net', 'papel-operador');
    const op = como(await entrar('op@alfacontabil.net'));
    expect((await post('/api/segmentos/regras', { segmento: 'Restaurante', cfop: '1556' }, op)).status).toBe(403);

    const regraId = ((await r1.json()) as any).id;
    expect((await post(`/api/segmentos/regras/${regraId}/remover`, {})).status).toBe(200);
    expect(db.consultar('SELECT removido_em FROM segmento_regras')).toEqual([{ removido_em: expect.any(String) }]);
    const depois = ((await (await req(`/api/notas/${nota}`)).json()) as any).itens;
    expect(depois.some((i: any) => i.alertas.some((a: any) => a.codigo === 'segmento_cfop'))).toBe(false);
    expect(db.consultar(`SELECT acao FROM auditoria WHERE entidade = 'segmento_regra' ORDER BY id`).map((x: any) => x.acao)).toEqual(['criar', 'excluir']);
  });

  it('palpite pelo CFOP que veio: 5910 entra 1910; nota já importada com o palpite do perfil se ajeita ao abrir', async () => {
    const empresaId = await repo.criarEmpresa({ cnpj: '11222333000181', razaoSocial: 'RESTAURANTE PILOTO LTDA', uf: 'SC', perfil: 'revenda' });
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'a.xml', conteudo: outraNota(XML, '82', [['<CFOP>5102</CFOP>', '<CFOP>5910</CFOP>']]) }]);
    const itens = db.consultar('SELECT id, TRIM(cfop_original) AS veio, cfop_novo, cfop_origem FROM itens ORDER BY n_item') as any[];
    const brinde = itens.find((i) => i.veio === '5910');
    expect(brinde).toMatchObject({ cfop_novo: '1910', cfop_origem: 'saida' });
    expect(itens.find((i) => i.veio === '5102')).toMatchObject({ cfop_novo: '1102', cfop_origem: 'perfil' });
    const nota = (db.consultar('SELECT id FROM notas')[0] as any).id;
    let tela = ((await (await req(`/api/notas/${nota}`)).json()) as any).itens.find((i: any) => i.id === brinde.id);
    expect(tela.procedencia).toEqual({ fonte: 'saida' });
    // Como as notas importadas antes deste pacote estão: palpite do perfil (1102) num item 5910.
    db.consultar(`UPDATE itens SET cfop_novo = '1102', cfop_origem = 'perfil' WHERE id = ?`, brinde.id);
    tela = ((await (await req(`/api/notas/${nota}`)).json()) as any).itens.find((i: any) => i.id === brinde.id);
    expect(tela).toMatchObject({ cfop_novo: '1910', cfop_origem: 'saida' });
    // O que alguém digitou não muda.
    db.consultar(`UPDATE itens SET cfop_novo = '1102', cfop_origem = 'manual' WHERE id = ?`, brinde.id);
    tela = ((await (await req(`/api/notas/${nota}`)).json()) as any).itens.find((i: any) => i.id === brinde.id);
    expect(tela).toMatchObject({ cfop_novo: '1102', cfop_origem: 'manual' });
  });

  it('26/10: CFOP que veio é regra fixa — passa por cima da regra aprendida ao abrir; 5910 pede atenção, 5949 não; conferido e digitado não mudam', async () => {
    const empresaId = await repo.criarEmpresa({ cnpj: '11222333000181', razaoSocial: 'RESTAURANTE PILOTO LTDA', uf: 'SC', perfil: 'revenda' });
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'a.xml', conteudo: outraNota(XML, '84', [['<CFOP>5102</CFOP>', '<CFOP>5910</CFOP>']]) }]);
    const nota = (db.consultar('SELECT id FROM notas')[0] as any).id;
    const itens = db.consultar('SELECT id, TRIM(cfop_original) AS veio, cfop_novo, cfop_origem, confianca FROM itens ORDER BY n_item') as any[];
    const brinde = itens.find((i) => i.veio === '5910');
    // Na importação já entra fixo e confiável.
    expect(brinde).toMatchObject({ cfop_novo: '1910', cfop_origem: 'saida', confianca: 'alta' });
    let tela = ((await (await req(`/api/notas/${nota}`)).json()) as any).itens.find((i: any) => i.id === brinde.id);
    expect(tela.alertas).toContainEqual(expect.objectContaining({ codigo: 'cfop-saida-atencao', severidade: 'atencao', titulo: 'Veio 5910 (bonificação, doação ou brinde): precisa de atenção' }));
    // Destacada para conferir ("Conferir", ou "Produto novo" quando é a primeira vez do produto).
    expect(tela.estilo.destacar).toBe(true);
    expect(['conferir', 'novo']).toContain(tela.estilo.estado);
    // Linhas que não vieram 5910/6910 não ganham esse aviso.
    const outras = ((await (await req(`/api/notas/${nota}`)).json()) as any).itens.filter((i: any) => i.id !== brinde.id);
    expect(outras.every((i: any) => !i.alertas.some((a: any) => a.codigo === 'cfop-saida-atencao'))).toBe(true);

    // Como estavam as notas antes de hoje: regra aprendida do produto deu 1102 num item 5910.
    db.consultar(`UPDATE itens SET cfop_novo = '1102', cfop_origem = 'regra:qualquer', confianca = 'alta' WHERE id = ?`, brinde.id);
    tela = ((await (await req(`/api/notas/${nota}`)).json()) as any).itens.find((i: any) => i.id === brinde.id);
    expect(tela).toMatchObject({ cfop_novo: '1910', cfop_origem: 'saida', confianca: 'alta' });
    // Importado com o palpite antigo (confiança baixa): só sobe a confiança.
    db.consultar(`UPDATE itens SET confianca = 'nenhuma' WHERE id = ?`, brinde.id);
    tela = ((await (await req(`/api/notas/${nota}`)).json()) as any).itens.find((i: any) => i.id === brinde.id);
    expect(tela).toMatchObject({ cfop_novo: '1910', cfop_origem: 'saida', confianca: 'alta' });
    // Conferido não muda.
    db.consultar(`UPDATE itens SET cfop_novo = '1102', cfop_origem = 'regra:qualquer', revisado = 1 WHERE id = ?`, brinde.id);
    tela = ((await (await req(`/api/notas/${nota}`)).json()) as any).itens.find((i: any) => i.id === brinde.id);
    expect(tela).toMatchObject({ cfop_novo: '1102', cfop_origem: 'regra:qualquer' });
    expect(tela.estilo.estado).toBe('conferido');
    // Digitado por alguém não muda.
    db.consultar(`UPDATE itens SET cfop_novo = '1102', cfop_origem = 'manual', revisado = 0 WHERE id = ?`, brinde.id);
    tela = ((await (await req(`/api/notas/${nota}`)).json()) as any).itens.find((i: any) => i.id === brinde.id);
    expect(tela).toMatchObject({ cfop_novo: '1102', cfop_origem: 'manual' });
  });

  it('26/10: 5949 entra 1949 fixo e sai pronto, sem pedir atenção', async () => {
    const empresaId = await repo.criarEmpresa({ cnpj: '11222333000181', razaoSocial: 'RESTAURANTE PILOTO LTDA', uf: 'SC', perfil: 'revenda' });
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'a.xml', conteudo: outraNota(XML, '85', [['<CFOP>5102</CFOP>', '<CFOP>5949</CFOP>']]) }]);
    const nota = (db.consultar('SELECT id FROM notas')[0] as any).id;
    const outro = (db.consultar(`SELECT id FROM itens WHERE TRIM(cfop_original) = '5949'`)[0] as any).id;
    const tela = ((await (await req(`/api/notas/${nota}`)).json()) as any).itens.find((i: any) => i.id === outro);
    expect(tela).toMatchObject({ cfop_novo: '1949', cfop_origem: 'saida', confianca: 'alta' });
    expect(tela.alertas.some((a: any) => a.codigo === 'cfop-saida-atencao')).toBe(false);
  });

  it('aviso na linha: grava com a foto do momento, aparece na nota e na lista do dia; somente leitura não avisa', async () => {
    const empresaId = await repo.criarEmpresa({ cnpj: '11222333000181', razaoSocial: 'RESTAURANTE PILOTO LTDA', uf: 'SC', perfil: 'revenda' });
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'a.xml', conteudo: outraNota(XML, '83') }]);
    const nota = (db.consultar('SELECT id FROM notas')[0] as any).id;
    const item = db.consultar('SELECT id, x_prod_original, TRIM(cfop_original) AS veio, cfop_novo FROM itens ORDER BY n_item')[0] as any;
    const antes = JSON.stringify(db.consultar('SELECT * FROM itens ORDER BY id'));
    const r = await post(`/api/itens/${item.id}/avisos`, { texto: 'isso aqui tinha que ser 1910, veio de bonificação' });
    expect(r.status).toBe(201);
    expect(JSON.stringify(db.consultar('SELECT * FROM itens ORDER BY id'))).toBe(antes);
    expect((await post(`/api/itens/${item.id}/avisos`, { texto: '  ' })).status).toBe(400);
    const tela = ((await (await req(`/api/notas/${nota}`)).json()) as any).itens.find((i: any) => i.id === item.id);
    expect(tela.avisos).toEqual([{ texto: 'isso aqui tinha que ser 1910, veio de bonificação', por: 'Contadora', em: expect.any(String) }]);
    const hoje = new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10);
    const lista = ((await (await req(`/api/avisos?de=${hoje}`)).json()) as any).avisos;
    expect(lista).toEqual([expect.objectContaining({ produto: item.x_prod_original, cfop_original: item.veio, cfop_linha: item.cfop_novo, nota_id: nota, item_id: item.id })]);
    await novoUsuario('u-leitura', 'leitura@alfacontabil.net', 'papel-leitura');
    const leitura = como(await entrar('leitura@alfacontabil.net'));
    expect((await post(`/api/itens/${item.id}/avisos`, { texto: 'x' }, leitura)).status).toBe(403);
    expect((await leitura(`/api/avisos?de=${hoje}`)).status).toBe(200);
  });
});

/* 23/10 (Amanda): a Taís criou o usuário, a Amanda não recebeu e-mail nenhum (o sistema
   não manda), a Taís mandou um convite, a Amanda usou com o mesmo e-mail e ouviu "precisa
   liberar" — sem nada para liberar. Agora tudo passa por um link que quem administra manda
   pelo WhatsApp, e o convite com e-mail que já existe diz isso com todas as letras. */
describe('23/10: link de acesso — a Taís gerencia as contas sozinha', () => {
  const SENHA = 'uma frase de senha longa';
  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;
  const publico = (c: string, corpo: unknown) => app.fetch(new Request(`http://x${c}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'CF-Connecting-IP': '203.0.113.77' },
    body: JSON.stringify(corpo),
  }), ambiente());
  const login = (email: string, senha: string) => publico('/api/login', { email, senha });
  const cookie = (r: Response) => (r.headers.get('Set-Cookie') ?? '').split(';')[0]!;
  const como = (ck: string) => (c: string, o: RequestInit = {}) => app.fetch(new Request(`http://x${c}`, {
    ...o, headers: { 'content-type': 'application/json', Cookie: ck, ...(o.headers ?? {}) },
  }), ambiente());
  let req: ReturnType<typeof como>;
  beforeEach(async () => { req = como(cookie(await login('contadora@alfacontabil.net', SENHA))); });
  const post = (c: string, corpo: unknown, r = req) => r(c, { method: 'POST', body: JSON.stringify(corpo) });
  const usuario = async (email: string) =>
    ((await (await req('/api/usuarios')).json()) as any[]).find((u) => u.email === email);

  it('o caso da Amanda: conta com senha provisória antiga, nunca entrou — o link resolve sem pedir senha', async () => {
    // Como ficou em produção: criada antes desta mudança, senha provisória que ninguém repassou.
    await db.prepare(
      `INSERT INTO usuarios (id, tenant_id, email, nome, senha_hash, deve_trocar_senha, ativo, criado_em)
       VALUES ('u-amanda','alfa','amanda@alfacontabil.net','Amanda Terra',?,1,1,?)`,
    ).bind(await gerarHashSenha('provisoria que se perdeu 1'), new Date().toISOString()).run();
    await db.prepare("INSERT INTO usuario_papeis (usuario_id, papel_id) VALUES ('u-amanda','papel-operador')").run();

    // Nunca entrou: não há conta de ninguém para proteger, então não pede a senha da gestora.
    const r = await post('/api/usuarios/u-amanda/link-acesso', {});
    expect(r.status).toBe(201);
    const { link } = await r.json() as any;
    expect(link.motivo).toBe('primeiro');
    expect((await usuario('amanda@alfacontabil.net')).linkExpira).toBeTruthy();

    // A senha antiga vale até o link ser usado.
    expect((await login('amanda@alfacontabil.net', 'provisoria que se perdeu 1')).status).toBe(200);
    expect((await publico('/api/acesso/usar', { codigo: link.codigo, senha: 'frase da terra 2026' })).status).toBe(200);
    expect((await login('amanda@alfacontabil.net', 'provisoria que se perdeu 1')).status).toBe(401);
    const entrou = await login('amanda@alfacontabil.net', 'frase da terra 2026');
    expect(entrou.status).toBe(200);
    expect((await entrou.json() as any).deveTrocarSenha).toBe(false);
    // Fica na trilha, sem senha nenhuma escrita.
    expect(db.consultar("SELECT valor_depois FROM auditoria WHERE entidade = 'link_acesso'")).toEqual([{ valor_depois: 'primeiro' }]);
    expect(db.consultar("SELECT valor_depois FROM auditoria WHERE entidade = 'usuario' AND campo = 'senha'"))
      .toEqual([{ valor_depois: 'criada pelo link (primeiro)' }]);

    // Agora que ela já entrou, o link é de senha nova — e também sai com um clique,
    // sem pedir a senha de quem gera (23/10: "vamos fazer ela só mandar o link").
    const r2 = await post('/api/usuarios/u-amanda/link-acesso', {});
    expect(r2.status).toBe(201);
    expect(((await r2.json()) as any).link.motivo).toBe('senha');
  });

  it('+ Novo usuário: a gestora gera o link com papel e empresas; a pessoa cria a conta e já entra', async () => {
    const empresaId = await repo.criarEmpresa({ cnpj: '11222333000181', razaoSocial: 'CLIENTE UM LTDA', uf: 'SC', perfil: 'revenda', liberarParaTodos: false });
    const g = await post('/api/convites', {
      papelId: 'papel-operador', usos: 1, horas: 168, para: 'Amanda', empresas: [empresaId, 'nao-existe'],
    });
    expect(g.status).toBe(201);
    const conv = await g.json() as any;
    expect(conv).toMatchObject({ papel: 'Operador', para: 'Amanda', empresas: 1, usos: 1 });
    expect(conv.expiraEm).toBeTruthy();

    // A tela confere o link assim que abre.
    const ver = await publico('/api/convite/ver', { codigo: conv.codigo });
    expect(ver.status).toBe(200);
    expect(await ver.json()).toEqual({ papel: 'Operador' });

    // A pessoa escolhe o e-mail e a senha dela.
    const cad = await publico('/api/cadastrar', {
      nome: 'Amanda Terra', email: 'amanda.terra@alfacontabil.net', senha: 'frase da terra 2026', convite: conv.codigo,
    });
    expect(cad.status).toBe(200);
    expect((await cad.json() as any).liberado).toBe(true);
    const entrou = await login('amanda.terra@alfacontabil.net', 'frase da terra 2026');
    expect(entrou.status).toBe(200);
    const eu = await (await como(cookie(entrou))('/api/eu')).json() as any;
    expect(eu.nome).toBe('Amanda Terra');

    const u = db.consultar("SELECT id FROM usuarios WHERE email = 'amanda.terra@alfacontabil.net'")[0] as any;
    expect(db.consultar('SELECT empresa_id FROM usuario_empresas WHERE usuario_id = ?', u.id)).toEqual([{ empresa_id: empresaId }]);
    expect(db.consultar('SELECT papel_id FROM usuario_papeis WHERE usuario_id = ?', u.id)).toEqual([{ papel_id: 'papel-operador' }]);

    // Na lista de links: para quem era, e quem usou.
    const lista = await (await req('/api/convites')).json() as any[];
    expect(lista[0]).toMatchObject({ para: 'Amanda', usos: 1, usado_por_nome: 'Amanda Terra', usado_por_email: 'amanda.terra@alfacontabil.net' });

    // Uso único: o mesmo link não serve de novo.
    expect((await publico('/api/convite/ver', { codigo: conv.codigo })).status).toBe(404);
    const de2 = await publico('/api/cadastrar', {
      nome: 'Outra', email: 'outra@alfacontabil.net', senha: 'frase comprida de teste 8', convite: conv.codigo,
    });
    expect(de2.status).toBe(400);
  });

  it('ninguém põe no link empresa que não enxerga', async () => {
    const empresaId = await repo.criarEmpresa({ cnpj: '11222333000181', razaoSocial: 'CLIENTE UM LTDA', uf: 'SC', perfil: 'revenda', liberarParaTodos: false });
    // Um papel que convida mas só vê as empresas marcadas para ele (nenhuma).
    await post('/api/papeis', { nome: 'Gestor sem clientes', permissoes: ['usuarios.convidar', 'notas.visualizar'] });
    const papeis = await (await req('/api/papeis')).json() as any[];
    const gestor = papeis.find((p) => p.nome === 'Gestor sem clientes')!;
    const leitor = papeis.find((p) => p.nome === 'Operador')!;
    void leitor;
    const g = await post('/api/convites', { papelId: gestor.id, usos: 1 });
    const { codigo } = await g.json() as any;
    await publico('/api/cadastrar', { nome: 'Gestor', email: 'gestor@alfacontabil.net', senha: 'frase comprida de teste 8', convite: codigo });
    const reqG = como(cookie(await login('gestor@alfacontabil.net', 'frase comprida de teste 8')));
    const r = await post('/api/convites', { papelId: gestor.id, usos: 1, empresas: [empresaId] }, reqG);
    expect(r.status).toBe(201);
    expect((await r.json() as any).empresas).toBe(0);
  });

  it('gerar outro link derruba o anterior; link vencido não vale; o código não fica legível no banco', async () => {
    const r = await post('/api/usuarios', { email: 'nova@alfacontabil.net', nome: 'Nova', papelId: 'papel-operador' });
    const { id, link: l1 } = await r.json() as any;
    // Conta sem senha ainda: gerar outro não pede a senha de quem gera.
    const r2 = await post(`/api/usuarios/${id}/link-acesso`, {});
    expect(r2.status).toBe(201);
    const { link: l2 } = await r2.json() as any;
    expect(l2.motivo).toBe('primeiro');
    expect((await publico('/api/acesso/ver', { codigo: l1.codigo })).status).toBe(404);
    expect((await publico('/api/acesso/ver', { codigo: l2.codigo })).status).toBe(200);

    const linhas = db.consultar('SELECT codigo_hash, revogado_em FROM links_acesso WHERE usuario_id = ? ORDER BY criado_em', id) as any[];
    expect(linhas).toHaveLength(2);
    for (const x of linhas) expect([l1.codigo, l2.codigo]).not.toContain(x.codigo_hash);

    await db.prepare("UPDATE links_acesso SET expira_em = '2020-01-01T00:00:00.000Z' WHERE usuario_id = ?").bind(id).run();
    const venc = await publico('/api/acesso/usar', { codigo: l2.codigo, senha: 'frase comprida demais 1' });
    expect(venc.status).toBe(404);
    expect((await venc.json() as any).erro).toContain('venceu');
    const u = await usuario('nova@alfacontabil.net');
    expect(u.aguardandoSenha).toBe(true);
    expect(u.linkExpira).toBeNull();
  });

  it('desativada não usa link; operador não gera link de ninguém', async () => {
    const r = await post('/api/usuarios', { email: 'saiu@alfacontabil.net', nome: 'Saiu', papelId: 'papel-operador' });
    const { id, link } = await r.json() as any;
    await post(`/api/usuarios/${id}/ativo`, { ativo: false });
    expect((await publico('/api/acesso/usar', { codigo: link.codigo, senha: 'frase comprida demais 1' })).status).toBe(404);
    expect((await post(`/api/usuarios/${id}/link-acesso`, {})).status).toBe(400);

    // Operador (sem usuarios.criar nem redefinir_senha).
    const op = await post('/api/usuarios', { email: 'op2@alfacontabil.net', nome: 'Op', papelId: 'papel-operador' });
    const opSenha = await senhaPeloLink(ambiente, await op.json() as any);
    const reqOp = como(cookie(await login('op2@alfacontabil.net', opSenha)));
    expect((await post('/api/usuarios/u1/link-acesso', { minhaSenha: opSenha }, reqOp)).status).toBe(403);
  });

  it('convite com e-mail que já tem conta diz isso — e não gasta o convite nem cria conta', async () => {
    const conv = await (await post('/api/convites', { papelId: 'papel-operador', usos: 3 })).json() as any;
    const r = await publico('/api/cadastrar', {
      nome: 'Contadora de novo', email: 'CONTADORA@alfacontabil.net', senha: 'frase comprida de teste 8', convite: conv.codigo,
    });
    expect(r.status).toBe(409);
    const corpo = await r.json() as any;
    expect(corpo.jaTemConta).toBe(true);
    expect(corpo.erro).toContain('já tem conta');
    expect((db.consultar('SELECT usos FROM convites')[0] as any).usos).toBe(0);
    expect(db.consultar("SELECT 1 FROM usuarios WHERE lower(email) = 'contadora@alfacontabil.net'")).toHaveLength(1);
    // Sem convite, continua a resposta igual para todo mundo (não vira descobridor de e-mails).
    const sem = await publico('/api/cadastrar', {
      nome: 'Contadora de novo', email: 'contadora@alfacontabil.net', senha: 'frase comprida de teste 8',
    });
    expect(sem.status).toBe(200);
    // Convite errado com e-mail existente: "convite inválido", sem dizer se o e-mail existe.
    const errado = await publico('/api/cadastrar', {
      nome: 'Xis', email: 'contadora@alfacontabil.net', senha: 'frase comprida de teste 8', convite: 'XXXX-YYYY-ZZZZ',
    });
    expect(errado.status).toBe(400);
    expect((await errado.json() as any).erro).toContain('convite');
  });
});

describe('16/11: complemento da natureza (contábil), lista por empresa e permissão por pessoa', () => {
  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao',
  }) as never;
  const entrar = async (email: string) => ((await app.fetch(new Request('http://x/api/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, senha: 'uma frase de senha longa' }),
  }), ambiente())).headers.get('Set-Cookie') ?? '').split(';')[0]!;
  const como = (ck: string) => (c: string, o: RequestInit = {}) => app.fetch(new Request(`http://x${c}`, {
    ...o, headers: { 'content-type': 'application/json', Cookie: ck, ...(o.headers ?? {}) },
  }), ambiente());
  const put = (corpo: unknown): RequestInit => ({ method: 'PUT', body: JSON.stringify(corpo) });

  it('nasce só no papel Admin', () => {
    const papeis = db.consultar<any>("SELECT papel_id FROM papel_permissoes WHERE permissao = 'notas.complemento'").map((r) => r.papel_id);
    expect(papeis).toEqual(['papel-admin']);
  });

  it('carrega a lista da empresa, a nota traz a lista, o item escolhe sem virar conferência, e trocar o CFOP limpa', async () => {
    const empresaId = await repo.criarEmpresa({ cnpj: '11222333000181', razaoSocial: 'EMPRESA TESTE', uf: 'SC', perfil: 'revenda' });
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'a.xml', conteudo: outraNota(XML, '71') }]);
    const req = como(await entrar('contadora@alfacontabil.net'));

    let r = await req(`/api/empresas/${empresaId}/naturezas`, put({ naturezas: [
      { cfop: '1556', complemento: '008', descricao: 'DESP. ADM. a Prazo', padrao: true },
      { cfop: '1556', complemento: '006', descricao: 'DESP. VENDA a Prazo' },
      { cfop: '1556', complemento: '007', descricao: 'DESP. ADM. a vista', padrao: true }, // segundo padrão do 1556: fica sem
      { cfop: '1102', complemento: '002', descricao: 'Compra para comerc - a prazo', padrao: true },
      { cfop: '1102', complemento: '002', descricao: 'repetido' },
    ] }));
    expect(r.status).toBe(200);
    const lista = (await r.json()) as any;
    expect(lista.total).toBe(4);
    expect(lista.naturezas.map((n: any) => `${n.cfop}.${n.complemento}${n.padrao ? '*' : ''}`)).toEqual(['1102.002*', '1556.006', '1556.007', '1556.008*']);
    expect((await req(`/api/empresas/${empresaId}/naturezas`, put({ naturezas: [{ cfop: '5102', complemento: '1' }] }))).status).toBe(400);
    expect(db.consultar<any>("SELECT valor_depois FROM auditoria WHERE entidade = 'empresa' AND campo = 'naturezas'"))
      .toEqual([{ valor_depois: '1102.002* 1556.006 1556.007 1556.008*' }]);

    const nota = (db.consultar('SELECT id FROM notas')[0] as any).id;
    const nt = (await (await req(`/api/notas/${nota}`)).json()) as any;
    expect(nt.naturezas).toHaveLength(4);

    const item = (db.consultar('SELECT id FROM itens WHERE nota_id = ? ORDER BY n_item', nota)[0] as any).id;
    db.consultar("UPDATE itens SET cfop_novo = '1556', revisado = 0 WHERE id = ?", item);
    r = await req(`/api/itens/${item}/complemento`, put({ complemento: '006' }));
    expect(r.status).toBe(200);
    expect(db.consultar<any>('SELECT complemento, complemento_origem, revisado FROM itens WHERE id = ?', item))
      .toEqual([{ complemento: '006', complemento_origem: 'manual', revisado: 0 }]);
    // Complemento que não é do CFOP da linha, nesta empresa: recusa.
    r = await req(`/api/itens/${item}/complemento`, put({ complemento: '002' }));
    expect(r.status).toBe(400);
    expect(((await r.json()) as any).erro).toMatch(/002 não está na lista desta empresa para o CFOP 1556/);
    expect(db.consultar<any>("SELECT valor_antes, valor_depois FROM auditoria WHERE campo = 'complemento'"))
      .toEqual([{ valor_antes: null, valor_depois: '006' }]);

    // Trocar o CFOP: o complemento era do 1556 e sai; a linha volta ao padrão do CFOP novo.
    r = await req(`/api/itens/${item}`, { method: 'PATCH', body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor: '1102' }] }) });
    expect(r.status).toBe(200);
    expect(db.consultar<any>('SELECT complemento FROM itens WHERE id = ?', item)).toEqual([{ complemento: null }]);
    // Vazio = padrão da empresa.
    await req(`/api/itens/${item}/complemento`, put({ complemento: '002' }));
    await req(`/api/itens/${item}/complemento`, put({ complemento: '' }));
    expect(db.consultar<any>('SELECT complemento, complemento_origem FROM itens WHERE id = ?', item)).toEqual([{ complemento: null, complemento_origem: null }]);

    // Apagar a empresa leva a lista junto.
    expect((await req(`/api/empresas/${empresaId}?confirmar=11222333000181`, { method: 'DELETE' })).status).toBe(200);
    expect(db.consultar('SELECT 1 FROM naturezas_empresa')).toHaveLength(0);
  });

  it('quem não tem a permissão não vê a lista na nota nem escolhe', async () => {
    const empresaId = await repo.criarEmpresa({ cnpj: '11222333000181', razaoSocial: 'EMPRESA TESTE', uf: 'SC', perfil: 'revenda' });
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'a.xml', conteudo: outraNota(XML, '72') }]);
    await repo.substituirNaturezas(empresaId, [{ cfop: '1102', complemento: '002', padrao: true }]);
    await db.prepare('INSERT INTO usuarios (id, tenant_id, email, nome, senha_hash, criado_em) VALUES (?,?,?,?,?,?)')
      .bind('u-leitura', 'alfa', 'leitura@alfacontabil.net', 'Leitura', await gerarHashSenha('uma frase de senha longa'), new Date().toISOString()).run();
    await db.prepare('INSERT INTO usuario_papeis (usuario_id, papel_id) VALUES (?,?)').bind('u-leitura', 'papel-leitura').run();
    const req = como(await entrar('leitura@alfacontabil.net'));
    const nota = (db.consultar('SELECT id FROM notas')[0] as any).id;
    const item = (db.consultar('SELECT id FROM itens WHERE nota_id = ? ORDER BY n_item', nota)[0] as any).id;
    expect(((await (await req(`/api/notas/${nota}`)).json()) as any).naturezas).toEqual([]);
    expect((await req(`/api/empresas/${empresaId}/naturezas`)).status).toBe(403);
    expect((await req(`/api/itens/${item}/complemento`, put({ complemento: '002' }))).status).toBe(403);

    // Dada à pessoa por exceção, passa a ver.
    db.consultar("INSERT INTO usuario_permissoes (usuario_id, permissao, concedida, definida_em) VALUES ('u-leitura', 'notas.complemento', 1, '2026-11-16')");
    const req2 = como(await entrar('leitura@alfacontabil.net'));
    expect(((await (await req2(`/api/notas/${nota}`)).json()) as any).naturezas).toHaveLength(1);
  });

  it('01/12: empresa sempre à vista troca o padrão pelo par, e a extensão vai na nota toda', async () => {
    const empresaId = await repo.criarEmpresa({ cnpj: '11222333000181', razaoSocial: 'EMPRESA TESTE', uf: 'SC', perfil: 'revenda' });
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'a.xml', conteudo: outraNota(XML, '73') }]);
    const req = como(await entrar('contadora@alfacontabil.net'));
    await req(`/api/empresas/${empresaId}/naturezas`, put({ naturezas: [
      { cfop: '1102', complemento: '001', descricao: 'Compra para comerc - a vista' },
      { cfop: '1102', complemento: '002', descricao: 'Compra para comerc - a prazo', padrao: true },
      { cfop: '1556', complemento: '007', descricao: 'Compra mat. p/ uso/consumo DESP. ADM. a Vista' },
      { cfop: '1556', complemento: '008', descricao: 'Compra mat. p/ uso/consumo DESP. ADM. a Prazo', padrao: true },
      { cfop: '1556', complemento: '001', descricao: 'Compra de material para uso ou consumo' },
      { cfop: '1910', complemento: '001', descricao: 'Entrada de bonificação, doação ou brinde', padrao: true },
    ] }));
    const nota = (db.consultar('SELECT id FROM notas')[0] as any).id;
    const itens = db.consultar<any>('SELECT id FROM itens WHERE nota_id = ? ORDER BY n_item', nota).map((r) => r.id);
    expect(itens.length).toBeGreaterThanOrEqual(2);
    db.consultar("UPDATE itens SET cfop_novo = '1102', complemento = NULL WHERE nota_id = ?", nota);
    db.consultar("UPDATE itens SET cfop_novo = '1556' WHERE id = ?", itens[0]);
    db.consultar("UPDATE itens SET cfop_novo = '1910' WHERE id = ?", itens[1]);

    // Sem forma fixa: a nota diz que não tem.
    let nt = (await (await req(`/api/notas/${nota}`)).json()) as any;
    expect(nt.formaPagamento).toBeNull();

    // Sempre à vista: 1102.002 → 001 e 1556.008 → 007; a bonificação não tem par e fica.
    let r = await req(`/api/empresas/${empresaId}/forma-pagamento`, put({ forma: 'vista' }));
    expect(r.status).toBe(200);
    const corpo = (await r.json()) as any;
    expect(corpo.trocados).toBe(2);
    expect(corpo.naturezas.filter((n: any) => n.padrao).map((n: any) => `${n.cfop}.${n.complemento}`)).toEqual(['1102.001', '1556.007', '1910.001']);
    nt = (await (await req(`/api/notas/${nota}`)).json()) as any;
    expect(nt.formaPagamento).toBe('vista');
    expect(db.consultar<any>("SELECT valor_antes, valor_depois FROM auditoria WHERE campo = 'forma_pagamento'"))
      .toEqual([{ valor_antes: null, valor_depois: 'vista' }]);
    // Os itens não ganharam escolha: seguem o padrão novo.
    expect(db.consultar<any>('SELECT COUNT(*) AS n FROM itens WHERE complemento IS NOT NULL')).toEqual([{ n: 0 }]);

    // A prazo na nota toda: cada item vai para o par; a bonificação conta como sem forma.
    r = await req(`/api/notas/${nota}/aplicar-complemento`, { method: 'POST', body: JSON.stringify({ alvo: 'prazo' }) });
    expect(r.status).toBe(200);
    let ap = (await r.json()) as any;
    expect(ap.semForma).toBe(1);
    expect(ap.pulados).toEqual([]);
    expect(ap.aplicados).toBe(itens.length - 1);
    expect(db.consultar<any>('SELECT complemento FROM itens WHERE id = ?', itens[0])).toEqual([{ complemento: '008' }]);
    expect(db.consultar<any>('SELECT complemento FROM itens WHERE id = ?', itens[1])).toEqual([{ complemento: null }]);

    // Final 001 na nota toda: quem tem a 001 no seu CFOP recebe; de novo, nada muda.
    r = await req(`/api/notas/${nota}/aplicar-complemento`, { method: 'POST', body: JSON.stringify({ alvo: '001' }) });
    ap = (await r.json()) as any;
    expect(ap.pulados).toEqual([]);
    expect(db.consultar<any>('SELECT complemento FROM itens WHERE id = ?', itens[0])).toEqual([{ complemento: '001' }]);
    expect(ap.iguais).toBe(1); // a bonificação já era 001 pelo padrão
    r = await req(`/api/notas/${nota}/aplicar-complemento`, { method: 'POST', body: JSON.stringify({ alvo: '001' }) });
    expect(((await r.json()) as any).aplicados).toBe(0);

    // Extensão que o CFOP não tem: a linha fica e volta com o motivo.
    r = await req(`/api/notas/${nota}/aplicar-complemento`, { method: 'POST', body: JSON.stringify({ alvo: '007', itens: [itens[1]] }) });
    ap = (await r.json()) as any;
    expect(ap.aplicados).toBe(0);
    expect(ap.pulados.map((p: any) => p.motivo)).toEqual(['o CFOP 1910 não tem a extensão 007']);

    // Sem forma fixa de novo: os padrões ficam como estão.
    r = await req(`/api/empresas/${empresaId}/forma-pagamento`, put({ forma: null }));
    expect(((await r.json()) as any).trocados).toBe(0);
    expect(db.consultar<any>('SELECT forma_pagamento FROM empresas WHERE id = ?', empresaId)).toEqual([{ forma_pagamento: null }]);
    expect((await req(`/api/empresas/${empresaId}/forma-pagamento`, put({ forma: 'talvez' }))).status).toBe(400);
  });

  it('03/12: nota de débito de juros e multa cai em 1949 com a extensão 050, em qualquer empresa', async () => {
    const empresaId = await repo.criarEmpresa({ cnpj: '11222333000181', razaoSocial: 'EMPRESA TESTE', uf: 'SC', perfil: 'revenda' });
    await repo.substituirNaturezas(empresaId, [
      { cfop: '1102', complemento: '002', descricao: 'Compra para comerc - a prazo', padrao: true },
      { cfop: '1949', complemento: '001', descricao: 'outras entradas', padrao: true },
      { cfop: '1949', complemento: '050', descricao: 'OUTRAS ENTRADAS - Juros e multa IBS e CBS' },
    ]);
    const debito = (sufixo: string) => outraNota(XML, sufixo, [['<idDest>1</idDest>', '<idDest>1</idDest><finNFe>6</finNFe><tpNFDebito>04</tpNFDebito>']]);
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'd.xml', conteudo: debito('75') }, { nome: 'n.xml', conteudo: outraNota(XML, '76') }]);
    const notas = db.consultar<any>('SELECT id, numero, fin_nfe, tp_nf_debito FROM notas ORDER BY numero');
    const nd = notas.find((n) => n.fin_nfe === '6')!;
    const nn = notas.find((n) => n.fin_nfe !== '6')!;
    expect(nd.tp_nf_debito).toBe('04');
    // Os itens vieram 5102/5405 e mesmo assim vão para outras entradas, com a 050.
    expect(db.consultar<any>('SELECT DISTINCT cfop_novo, cfop_origem, complemento, confianca FROM itens WHERE nota_id = ?', nd.id))
      .toEqual([{ cfop_novo: '1949', cfop_origem: 'sistema:juros-multa', complemento: '050', confianca: 'alta' }]);
    // A nota normal da mesma empresa segue o caminho de sempre.
    expect(db.consultar<any>("SELECT COUNT(*) AS n FROM itens WHERE nota_id = ? AND (cfop_novo = '1949' OR complemento IS NOT NULL)", nn.id)).toEqual([{ n: 0 }]);
    // Abrir a nota (que reaplica os palpites) não troca o 1949; a tela avisa e diz de onde veio.
    const req = como(await entrar('contadora@alfacontabil.net'));
    const nt = (await (await req(`/api/notas/${nd.id}`)).json()) as any;
    expect(nt.nota.fin_nfe).toBe('6');
    expect(nt.itens.every((i: any) => i.cfop_novo === '1949' && i.procedencia?.fonte === 'juros')).toBe(true);
    expect(db.consultar<any>('SELECT DISTINCT cfop_novo FROM itens WHERE nota_id = ?', nd.id)).toEqual([{ cfop_novo: '1949' }]);

    // Empresa sem a 1949.050 na lista: vai 1949 sem extensão escolhida (vale o padrão dela).
    const outra = await repo.criarEmpresa({ cnpj: '57873413000106', razaoSocial: 'OUTRA', uf: 'SC', perfil: 'revenda' });
    const sem = outraNota(XML, '77', [['<idDest>1</idDest>', '<idDest>1</idDest><finNFe>6</finNFe><tpNFDebito>04</tpNFDebito>'], ['11222333000181', '57873413000106']]);
    await importarArquivos(repo, r2 as any, outra, [{ nome: 's.xml', conteudo: sem }]);
    const ns = db.consultar<any>('SELECT id FROM notas WHERE empresa_id = ?', outra)[0];
    expect(ns).toBeTruthy();
    expect(db.consultar<any>('SELECT DISTINCT cfop_novo, complemento FROM itens WHERE nota_id = ?', ns.id)).toEqual([{ cfop_novo: '1949', complemento: null }]);
  });

  it('03/12: nota de juros e multa que entrou antes também vai para 1949.050, lendo o XML guardado', async () => {
    const empresaId = await repo.criarEmpresa({ cnpj: '11222333000181', razaoSocial: 'EMPRESA TESTE', uf: 'SC', perfil: 'revenda' });
    await repo.substituirNaturezas(empresaId, [
      { cfop: '1102', complemento: '002', padrao: true },
      { cfop: '1949', complemento: '001', padrao: true },
      { cfop: '1949', complemento: '050', descricao: 'OUTRAS ENTRADAS - Juros e multa IBS e CBS' },
    ]);
    const debito = outraNota(XML, '78', [['<idDest>1</idDest>', '<idDest>1</idDest><finNFe>6</finNFe><tpNFDebito>04</tpNFDebito>']]);
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'd.xml', conteudo: debito }, { nome: 'n.xml', conteudo: outraNota(XML, '79') }]);
    // Como estavam as notas de antes da 0040: sem finalidade, e a Taís tinha tratado como compra.
    db.consultar("UPDATE notas SET fin_nfe = NULL, tp_nf_debito = NULL");
    db.consultar("UPDATE itens SET cfop_novo = '1102', cfop_origem = 'manual', complemento = NULL, complemento_origem = NULL, revisado = 1");
    const comp = (db.consultar<any>('SELECT competencia FROM notas LIMIT 1')[0]).competencia;
    const req = como(await entrar('contadora@alfacontabil.net'));

    let r = await req('/api/notas/finalidade/acertar', { method: 'POST', body: JSON.stringify({ competencia: comp, limite: 1 }) });
    expect(r.status).toBe(200);
    let corpo = (await r.json()) as any;
    expect(corpo.lidas).toBe(1);
    expect(corpo.proximo).toBeTruthy();
    const juros: any[] = [...corpo.jurosMulta];
    r = await req('/api/notas/finalidade/acertar', { method: 'POST', body: JSON.stringify({ competencia: comp, limite: 1, depois: corpo.proximo }) });
    corpo = (await r.json()) as any;
    juros.push(...corpo.jurosMulta);
    expect(juros).toHaveLength(1);

    const nd = db.consultar<any>("SELECT id FROM notas WHERE fin_nfe = '6'")[0];
    expect(juros[0].notaId).toBe(nd.id);
    expect(db.consultar<any>('SELECT DISTINCT cfop_novo, cfop_origem, complemento FROM itens WHERE nota_id = ?', nd.id))
      .toEqual([{ cfop_novo: '1949', cfop_origem: 'sistema:juros-multa', complemento: '050' }]);
    // A nota normal ficou como a Taís deixou, e não é lida de novo.
    expect(db.consultar<any>("SELECT DISTINCT cfop_novo FROM itens WHERE nota_id <> ?", nd.id)).toEqual([{ cfop_novo: '1102' }]);
    corpo = (await (await req('/api/notas/finalidade/acertar', { method: 'POST', body: JSON.stringify({ competencia: comp }) })).json()) as any;
    expect(corpo).toMatchObject({ lidas: 0, jurosMulta: [], proximo: null });
    // A troca fica na trilha, item por item.
    expect(db.consultar<any>("SELECT COUNT(*) AS n FROM auditoria WHERE campo = 'cfop' AND valor_depois = '1949' AND origem = 'sistema'")[0].n)
      .toBe(db.consultar<any>('SELECT COUNT(*) AS n FROM itens WHERE nota_id = ?', nd.id)[0].n);
    // Fora da trava "um produto, um CFOP", dos dois lados: conferir a de juros (1949) e a
    // normal (1102) não pergunta nada das anteriores.
    const nn = db.consultar<any>("SELECT id FROM notas WHERE id <> ?", nd.id)[0];
    expect((await req(`/api/notas/${nd.id}/conferir`, { method: 'POST', body: '{}' })).status).toBe(200);
    expect((await req(`/api/notas/${nn.id}/conferir`, { method: 'POST', body: '{}' })).status).toBe(200);
    expect(db.consultar<any>('SELECT DISTINCT cfop_novo FROM itens WHERE nota_id = ?', nd.id)).toEqual([{ cfop_novo: '1949' }]);
  });

  it('01/12: sem a permissão do contábil não muda a forma nem a extensão da nota', async () => {
    const empresaId = await repo.criarEmpresa({ cnpj: '11222333000181', razaoSocial: 'EMPRESA TESTE', uf: 'SC', perfil: 'revenda' });
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'a.xml', conteudo: outraNota(XML, '74') }]);
    await db.prepare('INSERT INTO usuarios (id, tenant_id, email, nome, senha_hash, criado_em) VALUES (?,?,?,?,?,?)')
      .bind('u-leitura2', 'alfa', 'leitura2@alfacontabil.net', 'Leitura', await gerarHashSenha('uma frase de senha longa'), new Date().toISOString()).run();
    await db.prepare('INSERT INTO usuario_papeis (usuario_id, papel_id) VALUES (?,?)').bind('u-leitura2', 'papel-leitura').run();
    const req = como(await entrar('leitura2@alfacontabil.net'));
    const nota = (db.consultar('SELECT id FROM notas')[0] as any).id;
    expect((await req(`/api/empresas/${empresaId}/forma-pagamento`, put({ forma: 'vista' }))).status).toBe(403);
    expect((await req(`/api/notas/${nota}/aplicar-complemento`, { method: 'POST', body: JSON.stringify({ alvo: '001' }) })).status).toBe(403);
    expect((await req('/api/notas/finalidade/acertar', { method: 'POST', body: JSON.stringify({ competencia: '2026-11' }) })).status).toBe(403);
  });
});

describe('16/11: teste do certificado no ADN da NFS-e pelo intermediário', () => {
  const ambiente = (extra: Record<string, unknown> = {}) => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao', ...extra,
  }) as never;
  const entrar = async () => ((await app.fetch(new Request('http://x/api/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'contadora@alfacontabil.net', senha: 'uma frase de senha longa' }),
  }), ambiente())).headers.get('Set-Cookie') ?? '').split(';')[0]!;

  it('chama o intermediário com o token do servidor, tenta o singular no 404 e devolve só o resumo', async () => {
    const ck = await entrar();
    const pedidos: { url: string; auth: string | null }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (u: string, init?: RequestInit) => {
      pedidos.push({ url: String(u), auth: new Headers(init?.headers).get('authorization') });
      if (String(u).includes('/contribuintes/')) return new Response('{"erro":"x"}', { status: 404 });
      return new Response(JSON.stringify({ LoteDFe: [{ NSU: 5, ArquivoXml: Buffer.from('<emit><CNPJ>11222333000181</CNPJ></emit>').toString('base64') }] }), { status: 200 });
    }));
    try {
      const r = await app.fetch(new Request('http://x/api/captura/adn-teste/cert-1', { headers: { Cookie: ck } }),
        ambiente({ SEF_PONTE_URL: 'https://relay.teste/', SEF_PONTE_TOKEN: 'segredo-do-relay' }));
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ status: 200, caminho: '/contribuinte/DFe/0', documentos: 1, maiorNsu: 5, prestadores: [{ nsu: '5', documento: '11222333000181' }] });
      expect(pedidos.map((p) => p.url)).toEqual(['https://relay.teste/adn/cert-1/contribuintes/DFe/0', 'https://relay.teste/adn/cert-1/contribuinte/DFe/0']);
      expect(pedidos.every((p) => p.auth === 'Bearer segredo-do-relay')).toBe(true);
      // Sem intermediário configurado, ou certificado com caractere estranho: recusa.
      expect((await app.fetch(new Request('http://x/api/captura/adn-teste/cert-1', { headers: { Cookie: ck } }), ambiente())).status).toBe(400);
      expect((await app.fetch(new Request('http://x/api/captura/adn-teste/a%2F..', { headers: { Cookie: ck } }),
        ambiente({ SEF_PONTE_URL: 'https://relay.teste', SEF_PONTE_TOKEN: 't' }))).status).toBe(400);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('18/11 (cartório): NSU, CNPJ e lote vêm do pedido; a resposta inteira sai em /adn; cada consulta fica na trilha', async () => {
    const ck = await entrar();
    const amb = ambiente({ SEF_PONTE_URL: 'https://relay.teste', SEF_PONTE_TOKEN: 'segredo-do-relay' });
    const pedidos: string[] = [];
    const ADN = { StatusProcessamento: 'DOCUMENTOS_LOCALIZADOS', LoteDFe: [{ NSU: 7, ArquivoXml: Buffer.from('<prest><CNPJ>99888777000166</CNPJ></prest>').toString('base64') }] };
    vi.stubGlobal('fetch', vi.fn(async (u: string, init?: RequestInit) => {
      pedidos.push(String(u));
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer segredo-do-relay');
      return new Response(JSON.stringify(ADN), { status: 200 });
    }));
    const pegar = (q: string) => app.fetch(new Request(`http://x/api/captura/${q}`, { headers: { Cookie: ck } }), amb);
    try {
      // O resumo, com os parâmetros.
      let r = await pegar('adn-teste/cert-1?nsu=0001&cnpj=12.345.678/0001-95&lote=1');
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ status: 200, caminho: '/contribuintes/DFe/1?lote=true&cnpjConsulta=12345678000195', documentos: 1, maiorNsu: 7, prestadores: [{ nsu: '7', documento: '99888777000166' }] });
      expect(pedidos.at(-1)).toBe('https://relay.teste/adn/cert-1/contribuintes/DFe/1?lote=true&cnpjConsulta=12345678000195');
      // A resposta inteira, como o ADN mandou.
      r = await pegar('adn/cert-1?nsu=7');
      expect(await r.json()).toEqual({ status: 200, caminho: '/contribuintes/DFe/7', resposta: ADN });
      // Sem parâmetro: como antes (NSU 0).
      await pegar('adn/cert-1');
      expect(pedidos.at(-1)).toBe('https://relay.teste/adn/cert-1/contribuintes/DFe/0');
      // Parâmetro estranho não chega no intermediário.
      const antes = pedidos.length;
      for (const q of ['adn/cert-1?nsu=1%2F..', 'adn/cert-1?nsu=-1', 'adn/cert-1?cnpj=123', 'adn-teste/cert-1?nsu=abc', 'adn/a%2F..']) {
        expect((await pegar(q)).status, q).toBe(400);
      }
      expect(pedidos.length).toBe(antes);
      // Na trilha, quem consultou e o quê (sem o conteúdo).
      const trilha = db.consultar("SELECT acao, entidade, entidade_id, valor_depois FROM auditoria WHERE entidade = 'certificado' ORDER BY rowid") as any[];
      expect(trilha.map((t) => t.valor_depois)).toEqual([
        'consulta ADN · NSU 1 · CNPJ 12345678000195 · lote · HTTP 200',
        'consulta ADN · NSU 7 · HTTP 200',
        'consulta ADN · NSU 0 · HTTP 200',
      ]);
      expect(trilha.every((t) => t.acao === 'exportar' && t.entidade_id === 'cert-1')).toBe(true);
      // Só quem administra a captura.
      db.consultar("DELETE FROM papel_permissoes WHERE permissao = 'captura.gerenciar'");
      expect((await pegar('adn/cert-1?nsu=1')).status).toBe(403);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('18/11 (cartório no CPF do titular): o CPF vem no cabeçalho, vai ao ADN no parâmetro pedido e nunca aparece inteiro', async () => {
    const ck = await entrar();
    const amb = ambiente({ SEF_PONTE_URL: 'https://relay.teste', SEF_PONTE_TOKEN: 'segredo-do-relay' });
    const pedidos: string[] = [];
    const ADN = { StatusProcessamento: 'REJEICAO', TipoConsulta: 'InscricaoCertificado', LoteDFe: [] };
    vi.stubGlobal('fetch', vi.fn(async (u: string) => {
      pedidos.push(String(u));
      return new Response(JSON.stringify(ADN), { status: 400 });
    }));
    const CPF = '529.982.247-25';
    const pegar = (q: string, cpf?: string) => app.fetch(new Request(`http://x/api/captura/${q}`, {
      headers: { Cookie: ck, ...(cpf ? { 'x-consulta-cpf': cpf } : {}) },
    }), amb);
    try {
      // O padrão: cpfConsulta. O ADN recebe o CPF; quem pediu recebe o caminho mascarado.
      let r = await pegar('adn/cert-1?nsu=0&lote=1', CPF);
      expect(pedidos.at(-1)).toBe('https://relay.teste/adn/cert-1/contribuintes/DFe/0?lote=true&cpfConsulta=52998224725');
      const corpo = await r.text();
      expect(JSON.parse(corpo)).toEqual({ status: 400, caminho: '/contribuintes/DFe/0?lote=true&cpfConsulta=***.982.247-**', resposta: ADN });
      expect(corpo).not.toContain('52998224725');
      // O nome do parâmetro vem do pedido, para testar sem publicar de novo.
      r = await pegar('adn-teste/cert-1?param=cnpjConsulta', CPF);
      expect(pedidos.at(-1)).toBe('https://relay.teste/adn/cert-1/contribuintes/DFe/0?cnpjConsulta=52998224725');
      expect(await r.text()).not.toContain('52998224725');
      // CPF errado, CPF junto com CNPJ, nome de parâmetro estranho: nada chega ao intermediário.
      const antes = pedidos.length;
      expect((await pegar('adn/cert-1', '529.982.247-26')).status).toBe(400);
      expect((await pegar('adn/cert-1', '111.111.111-11')).status).toBe(400);
      expect((await pegar('adn/cert-1?cnpj=12.345.678/0001-95', CPF)).status).toBe(400);
      expect((await pegar('adn/cert-1?param=a%26b', CPF)).status).toBe(400);
      expect((await pegar('adn/cert-1?param=x', CPF)).status).toBe(400);
      expect(pedidos.length).toBe(antes);
      // Na trilha, o CPF só mascarado.
      const trilha = db.consultar("SELECT valor_depois FROM auditoria WHERE entidade = 'certificado' ORDER BY rowid") as any[];
      expect(trilha.slice(-2).map((t) => t.valor_depois)).toEqual([
        'consulta ADN · NSU 0 · CPF ***.982.247-** (cpfConsulta) · lote · HTTP 400',
        'consulta ADN · NSU 0 · CPF ***.982.247-** (cnpjConsulta) · HTTP 400',
      ]);
      expect(JSON.stringify(db.consultar('SELECT * FROM auditoria'))).not.toContain('52998224725');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
