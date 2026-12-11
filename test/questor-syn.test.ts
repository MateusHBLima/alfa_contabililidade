import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { D1Local, R2Local } from './d1-local';
import { Repo } from '../src/db/repo';
import { importarArquivos } from '../src/nfe/importador';
import { TODAS_PERMISSOES, type Sessao } from '../src/auth/permissoes';
import { gerarHashSenha } from '../src/auth/senha';
import app from '../src/index';
import { montarEntradas200, lerExtrasDoXml, textoCampo, cnpjFormatado, meioPagamentoQuestor, type NotaEntrada } from '../src/questor/leiaute200';
import { naturezaDoItem } from '../src/questor/entrada';
import { configSyn, extrairToken, extrairDadoId, gruposPedidos, ClienteSyn } from '../src/questor/syn';

/**
 * Questor SYN (25/11): a nota vai ao Questor com a natureza inteira (1556008), item por
 * item, pelo leiaute 200 – Entradas. Dados todos inventados.
 */

const XML = readFileSync(new URL('./fixtures/nfe-exemplo.xml', import.meta.url), 'utf8');
const SEED = 'semente-de-teste';

const notaInventada = (): NotaEntrada => ({
  cnpjEmpresa: '11222333000181',
  numero: '5303993', serie: '1', chave: '4'.repeat(44), dataEmissao: '2026-11-19',
  fornecedor: {
    cnpj: '99888777000166', nome: 'DISTRIBUIDORA; INVENTADA "LTDA"', uf: 'SC', ie: '250000000',
    logradouro: 'RUA DOS TESTES', numero: '100', complemento: null, bairro: 'CENTRO',
    municipioIbge: '4216602', cep: '88100000', fone: '4832220000',
  },
  indPag: '1', tPag: '15', modFrete: '0',
  duplicatas: [{ numero: '001', vencimento: '2026-12-19', valor: 331.33 }],
  itens: [
    { nItem: 1, cProd: '22679', descricao: 'COPO PLASTICO 300ML', ncm: '39241000', unidade: 'UN', quantidade: 20, valorUnitario: 7.1, valorProduto: 142, desconto: 0, frete: 6.73, seguro: 0, outras: 1.09, baseIcms: 149.82, icms: 17.98, baseSt: 0, st: 0, ipi: 0, valorContabil: 149.82, cfop: '1556', natureza: '1556008' },
    { nItem: 2, cProd: '67381', descricao: 'FARINHA PANKO 1KG', ncm: '19059090', unidade: 'UN', quantidade: 10, valorUnitario: 17.2, valorProduto: 172, desconto: 0, frete: 8.17, seguro: 0, outras: 1.34, baseIcms: 181.51, icms: 21.78, baseSt: 0, st: 0, ipi: 0, valorContabil: 181.51, cfop: '1101', natureza: '1101002' },
  ],
  icmsDoItem: new Map([[1, { aliquota: 12, cst: '000' }], [2, { aliquota: 12, cst: '000' }]]),
});

const registros = (txt: string) => txt.split('\r\n').filter(Boolean).map((l) => l.split(';'));

describe('leiaute 200 – Entradas (módulo puro)', () => {
  it('monta A, B, C, D, E, G e H com a quantidade de campos do exemplo e a natureza inteira', () => {
    const txt = montarEntradas200([notaInventada()], new Map([['1556', 'outras'], ['1101', 'outras']]));
    expect(txt.endsWith('\r\n\r\n')).toBe(true); // linha em branco no fim
    expect(txt.includes('\n') && !/[^\r]\n/.test(txt)).toBe(true); // só CRLF
    const r = registros(txt);
    expect(r.map((l) => l[0])).toEqual(['A', 'B', 'B', 'C', 'D', 'D', 'E', 'E', 'G', 'H']);
    const tam = Object.fromEntries(r.map((l) => [l[0], l.length]));
    expect(tam).toEqual({ A: 25, B: 24, C: 62, D: 10, E: 42, G: 3, H: 6 });

    const c = r.find((l) => l[0] === 'C')!;
    expect(c.slice(1, 11)).toEqual(['11.222.333/0001-81', '99.888.777/0001-66', '5303993', 'NFE', '1', '', '19/11/2026', '19/11/2026', '19/11/2026', '331,33']);
    expect(c[19]).toBe('4'.repeat(44));
    expect(c[24]).toBe('14,90'); // frete
    expect(c[27]).toBe('2,43'); // outras despesas
    expect(c.slice(28, 36)).toEqual(['T', '0', '1', '15', '0', '0', '0', 'SC']);

    // Simples ("outras"): o valor contábil inteiro em Outras, sem base nem ICMS.
    const d = r.filter((l) => l[0] === 'D');
    expect(d).toEqual([
      ['D', '1556008', '1', '149,82', '0,00', '0,00', '0,00', '0,00', '149,82', '0.00'],
      ['D', '1101002', '1', '181,51', '0,00', '0,00', '0,00', '0,00', '181,51', '0.00'],
    ]);
    const e = r.filter((l) => l[0] === 'E');
    expect(e.map((l) => [l[1], l[2], l[3], l[5], l[6], l[7], l[8], l[13]])).toEqual([
      ['1', '1556008', '22679', '20,000000', '7,10', '142,00', '090', '149,82'],
      ['2', '1101002', '67381', '10,000000', '17,20', '172,00', '090', '181,51'],
    ]);
    expect(e[0]![33]).toBe('1,09'); // despesa acessória
    expect(e[0]![36]).toBe('6,73'); // frete do item
    // Tipo do item no cadastro de produto: uso e consumo (7) e matéria-prima (1).
    expect(r.filter((l) => l[0] === 'B').map((l) => [l[2], l[7]])).toEqual([['22679', '7'], ['67381', '1']]);
    // Separadores proibidos saem do texto.
    expect(r[0]![1]).toBe('DISTRIBUIDORA INVENTADA LTDA');
    expect(r.find((l) => l[0] === 'H')).toEqual(['H', '00', '5303993', '001', '19/12/2026', '331,33']);
  });

  it('11/12: meio de pagamento só com código que o Questor aceita (o 21 derrubava a nota inteira)', () => {
    expect(['01', '03', '05', '15', '17', '90', '99'].map(meioPagamentoQuestor)).toEqual(['01', '03', '05', '15', '17', '90', '99']);
    expect(['20', '21', '22'].map(meioPagamentoQuestor)).toEqual(['17', '05', '99']);
    expect(['1', '', null, 'X', '14', '77'].map(meioPagamentoQuestor)).toEqual(['01', '99', '99', '99', '99', '99']);
    const c = registros(montarEntradas200([{ ...notaInventada(), tPag: '21' }], new Map())).find((l) => l[0] === 'C')!;
    expect(c[31]).toBe('05');
  });

  it('na regra "manter" leva base, alíquota e ICMS, e o resto em Outras', () => {
    const r = registros(montarEntradas200([notaInventada()], new Map()));
    expect(r.filter((l) => l[0] === 'D')[0]).toEqual(['D', '1556008', '1', '149,82', '149,82', '12,00', '17,98', '0,00', '0,00', '0.00']);
    const e1 = r.filter((l) => l[0] === 'E')[0]!;
    expect([e1[8], e1[9], e1[10], e1[11], e1[13]]).toEqual(['000', '149,82', '12,00', '17,98', '0,00']);
  });

  it('formatos: CNPJ com máscara, texto limpo e cortado', () => {
    expect(cnpjFormatado('57873413000106')).toBe('57.873.413/0001-06');
    expect(textoCampo('  a;b|c"d\r\ne  ', 50)).toBe('a b c d e');
    expect(textoCampo('x'.repeat(60), 50)).toHaveLength(50);
  });

  it('lê do XML o que o leiaute pede além do que o sistema guarda', () => {
    const x = lerExtrasDoXml(XML);
    expect(x.fornecedor.cnpj).toBe('83646984003044');
    expect(x.fornecedor.uf).toBe('SC');
    expect(x.icmsDoItem.size).toBe(3);
    for (const v of x.icmsDoItem.values()) expect(v.cst).toMatch(/^\d{3,4}$/);
  });
});

describe('natureza do item', () => {
  const lista = [
    { cfop: '1556', complemento: '006', padrao: false },
    { cfop: '1556', complemento: '008', padrao: true },
    { cfop: '1102', complemento: '002', padrao: true },
  ];
  it('o escolhido na linha vale se for daquele CFOP; senão o padrão; sem os dois, nada', () => {
    expect(naturezaDoItem('1556', '006', lista)).toBe('1556006');
    expect(naturezaDoItem('1556', '', lista)).toBe('1556008');
    expect(naturezaDoItem('1556', '002', lista)).toBe('1556008'); // 002 é de outro CFOP
    expect(naturezaDoItem('1403', null, lista)).toBe('1403'); // sem extensão no Questor: só o CFOP
    expect(naturezaDoItem('1917', null, [])).toBeNull(); // empresa sem lista nenhuma
    expect(naturezaDoItem('1556', null, [{ cfop: '1556', complemento: '006', padrao: false }])).toBeNull(); // tem extensão, sem padrão
  });
});

describe('configuração e respostas do SYN', () => {
  it('diz o que falta sem mostrar segredo', () => {
    const r = configSyn({ QUESTOR_SYN_URL: 'https://syn.questor.com.br', QUESTOR_SYN_CNPJ: '57.873.413/0001-06', QUESTOR_SYN_CODIGO: 'segredo-x' });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain('segredo-x');
    expect((r as any).falta).toEqual(['QUESTOR_SYN_EMAIL (segredo)', 'QUESTOR_CNPJ_ESCRITORIO (CNPJ da Alfa na licença do Questor)']);
  });
  it('acha o token e o id do dado em formas diferentes de resposta', () => {
    expect(extrairToken('"abc.def"')).toBe('abc.def');
    expect(extrairToken({ token: 't1' })).toBe('t1');
    expect(extrairToken({ data: { accessToken: 't2' } })).toBe('t2');
    expect(extrairDadoId({ dadoId: 42 })).toBe('42');
    expect(extrairDadoId({ data: { id: 'x-1' } })).toBe('x-1');
    // Resposta real do SYN de produção (26/11).
    expect(extrairDadoId({ success: true, data: { dadosId: 1448013 }, message: [] })).toBe('1448013');
  });
});

describe('rotas do Questor SYN', () => {
  let db: D1Local;
  let r2: R2Local;
  let repo: Repo;
  let ck = '';
  let empresaId = '';
  const CONFIG = {
    QUESTOR_SYN_URL: 'https://syn.exemplo.test', QUESTOR_SYN_CNPJ: '57.873.413/0001-06',
    QUESTOR_SYN_EMAIL: 'erp@exemplo.test', QUESTOR_SYN_CODIGO: 'codigo-secreto-de-teste',
    QUESTOR_CNPJ_ESCRITORIO: '11.444.777/0001-61', QUESTOR_SYN_INTERVALO_MS: '0',
  };
  let extra: Record<string, unknown> = {};
  const ambiente = () => ({
    DB: db, XML_ORIGINAL: r2, XML_TRABALHO: r2,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 's', AUDIT_SEED: SEED, AMBIENTE: 'producao', ...extra,
  }) as never;
  const req = (c: string, o: RequestInit = {}) =>
    app.fetch(new Request(`http://x${c}`, {
      ...o, headers: { 'content-type': 'application/json', Cookie: ck, ...(o.headers ?? {}) },
    }), ambiente());

  beforeEach(async () => {
    db = new D1Local();
    db.migrar();
    r2 = new R2Local();
    extra = {};
    await db.prepare('INSERT INTO usuarios (id, tenant_id, email, nome, senha_hash, criado_em) VALUES (?,?,?,?,?,?)')
      .bind('u1', 'alfa', 'contadora@alfacontabil.net', 'Contadora', await gerarHashSenha('uma frase de senha longa'), new Date().toISOString()).run();
    await db.prepare('INSERT INTO usuario_papeis (usuario_id, papel_id) VALUES (?,?)').bind('u1', 'papel-admin').run();
    const sessao: Sessao = {
      usuarioId: 'u1', tenantId: 'alfa', email: 'contadora@alfacontabil.net', nome: 'Contadora',
      permissoes: new Set(TODAS_PERMISSOES), empresas: null, deveTrocarSenha: false,
    };
    repo = new Repo(db as any, { sessao, ip: '1.2.3.4', requestId: 'req-1' }, SEED);
    const l = await app.fetch(new Request('http://x/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'contadora@alfacontabil.net', senha: 'uma frase de senha longa' }),
    }), ambiente());
    ck = (l.headers.get('Set-Cookie') ?? '').split(';')[0]!;
    empresaId = await repo.criarEmpresa({ cnpj: '11222333000181', razaoSocial: 'MERCADO PILOTO LTDA', uf: 'SC', perfil: 'revenda' });
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'n.xml', conteudo: XML }]);
    db.consultar(`UPDATE itens SET cfop_novo = CASE WHEN n_item = 1 THEN '1556' WHEN n_item = 2 THEN '1102' ELSE '1403' END`);
  });

  afterEach(() => vi.unstubAllGlobals());

  const notaId = () => (db.consultar('SELECT id FROM notas') as any[])[0].id as string;

  it('o Admin nasce com a permissão, pela migração', () => {
    expect(db.consultar(`SELECT papel_id FROM papel_permissoes WHERE permissao = 'questor.enviar'`)).toEqual([{ papel_id: 'papel-admin' }]);
  });

  it('sem a lista de complementos da empresa a nota não sai; com ela, o arquivo leva a natureza inteira', async () => {
    let r = await req(`/api/notas/${notaId()}/questor/arquivo`);
    expect(r.status).toBe(422);
    expect(((await r.json()) as any).erro).toContain('CFOP 1556, 1102, 1403');

    expect((await req(`/api/empresas/${empresaId}/naturezas`, {
      method: 'PUT', body: JSON.stringify({ naturezas: [
        { cfop: '1556', complemento: '008', padrao: true }, { cfop: '1556', complemento: '006' },
        { cfop: '1102', complemento: '002', padrao: true }, { cfop: '1403', complemento: '002', padrao: true },
      ] }),
    })).status).toBe(200);
    db.consultar(`UPDATE itens SET complemento = '006' WHERE n_item = 1`);

    r = await req(`/api/notas/${notaId()}/questor/arquivo`);
    expect(r.status).toBe(200);
    const txt = await r.text();
    const e = registros(txt).filter((l) => l[0] === 'E').map((l) => l[2]);
    expect(e).toEqual(['1556006', '1102002', '1403002']);
  });

  it('mandar: sem configuração diz o que falta; com ela gera o token, posta e guarda o envio sem o segredo', async () => {
    await req(`/api/empresas/${empresaId}/naturezas`, {
      method: 'PUT', body: JSON.stringify({ naturezas: [
        { cfop: '1556', complemento: '008', padrao: true }, { cfop: '1102', complemento: '002', padrao: true },
        { cfop: '1403', complemento: '002', padrao: true },
      ] }),
    });
    let r = await req(`/api/notas/${notaId()}/questor/enviar`, { method: 'POST' });
    expect(r.status).toBe(503);
    expect(((await r.json()) as any).falta).toContain('QUESTOR_SYN_CODIGO (segredo)');

    extra = CONFIG;
    const chamadas: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      chamadas.push({ url, init });
      if (url.endsWith('/api/v2/erp/gerartoken')) return new Response(JSON.stringify({ token: 'tok-123' }), { status: 200 });
      if (url.endsWith('/api/v2/dados/inserir')) return new Response(JSON.stringify({ dadoId: 777 }), { status: 200 });
      return new Response('não', { status: 404 });
    }));
    r = await req(`/api/notas/${notaId()}/questor/enviar`, { method: 'POST' });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ situacao: 'enviado', dadoId: '777' });

    expect(chamadas.map((c) => c.url)).toEqual(['https://syn.exemplo.test/api/v2/erp/gerartoken', 'https://syn.exemplo.test/api/v2/dados/inserir']);
    expect(JSON.parse(String(chamadas[0]!.init.body))).toEqual({ cnpj: '57.873.413/0001-06', email: 'erp@exemplo.test', codigoAcesso: 'codigo-secreto-de-teste' });
    const post = JSON.parse(String(chamadas[1]!.init.body));
    expect(post).toMatchObject({ cnpjCliente: '11.222.333/0001-81', versao: '2.00', grupoLayout: 200, cnpjContabilidade: ['11.444.777/0001-61'] });
    expect(post.dataDocumentos).toMatch(/^\d{2}\/\d{2}\/\d{4}$/);
    expect(post.dado).toContain(';1556008;');
    expect((chamadas[1]!.init.headers as Record<string, string>).authorization).toBe('Bearer tok-123');

    const envios = db.consultar('SELECT * FROM questor_envios') as any[];
    expect(envios).toHaveLength(1);
    expect(envios[0]).toMatchObject({ situacao: 'enviado', dado_id: '777', empresa_id: empresaId });
    // O código de acesso e o token não ficam em lugar nenhum do banco.
    const tudo = JSON.stringify([db.consultar('SELECT * FROM questor_envios'), db.consultar('SELECT * FROM auditoria')]);
    expect(tudo).not.toContain('codigo-secreto-de-teste');
    expect(tudo).not.toContain('tok-123');
    expect(db.consultar(`SELECT valor_depois FROM auditoria WHERE entidade = 'nota' AND acao = 'exportar'`)).toEqual([{ valor_depois: 'Questor SYN · enviado · dado 777' }]);

    // Erro do Questor fica registrado como erro, sem quebrar.
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.endsWith('gerartoken')
      ? new Response('"tok"', { status: 200 })
      : new Response(JSON.stringify({ mensagem: 'acesso não aprovado pelo escritório' }), { status: 403 }))));
    r = await req(`/api/notas/${notaId()}/questor/enviar`, { method: 'POST' });
    expect(r.status).toBe(502);
    expect(((await r.json()) as any).resposta).toContain('acesso não aprovado');
    expect((db.consultar('SELECT situacao FROM questor_envios ORDER BY criado_em') as any[]).map((x) => x.situacao).sort()).toEqual(['enviado', 'erro']);
    expect(((await (await req(`/api/notas/${notaId()}/questor/envios`)).json()) as any[])).toHaveLength(2);
  });

  it('pedir acesso da empresa manda CNPJ do cliente, do escritório e o grupo de entradas', async () => {
    extra = CONFIG;
    const corpos: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('gerartoken')) return new Response('"tok"', { status: 200 });
      corpos.push({ url, body: init.body ? JSON.parse(String(init.body)) : null });
      return new Response(JSON.stringify({ situacao: 'Pendente' }), { status: 200 });
    }));
    const r = await req(`/api/empresas/${empresaId}/questor/acesso`, { method: 'POST' });
    expect(r.status).toBe(200);
    expect(corpos[0]).toEqual({
      url: 'https://syn.exemplo.test/api/v2/dadosescritorio/solicitaracesso',
      body: { cnpjCliente: '11.222.333/0001-81', cnpjEscritorio: '11.444.777/0001-61', grupoLayout: 200 },
    });
    const s = await req(`/api/empresas/${empresaId}/questor/acesso`);
    expect(await s.json()).toMatchObject({ status: 200, resposta: { situacao: 'Pendente' } });
    expect(corpos[1].url).toContain('/api/v2/dadosescritorio/erp/solicitaracesso/busca?CnpjCliente=11.222.333%2F0001-81');
  });

  it('acesso total: pede todos os grupos com um token só, e um grupo recusado não impede os outros', async () => {
    extra = CONFIG;
    const chamadas: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      chamadas.push({ url, body: init.body ? JSON.parse(String(init.body)) : null });
      if (url.endsWith('gerartoken')) return new Response('"tok"', { status: 200 });
      const grupo = JSON.parse(String(init.body)).grupoLayout;
      return grupo === 210
        ? new Response(JSON.stringify({ mensagem: 'grupo não disponível' }), { status: 400 })
        : new Response(JSON.stringify({ success: true, data: { id: 1000 + grupo } }), { status: 200 });
    }));
    const r = await req(`/api/empresas/${empresaId}/questor/acesso`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ grupos: 'todos' }),
    });
    expect(r.status).toBe(200);
    const j = (await r.json()) as any;
    expect(j.aceitos).toBe(8);
    expect(j.resultados.map((x: any) => x.grupo)).toEqual([1, 100, 200, 201, 202, 203, 210, 300, 301]);
    expect(j.resultados.find((x: any) => x.grupo === 210)).toMatchObject({ status: 400, erro: expect.stringContaining('grupo não disponível') });
    expect(chamadas.filter((x) => x.url.endsWith('gerartoken'))).toHaveLength(1);
    expect(chamadas.filter((x) => x.url.endsWith('solicitaracesso')).map((x) => x.body)).toContainEqual(
      { cnpjCliente: '11.222.333/0001-81', cnpjEscritorio: '11.444.777/0001-61', grupoLayout: 100 });
    expect(db.consultar(`SELECT valor_depois FROM auditoria WHERE entidade = 'empresa' AND acao = 'exportar' ORDER BY rowid DESC LIMIT 1`))
      .toEqual([{ valor_depois: 'Questor SYN · pedido de acesso (plano de contas ERP, lançamentos contábeis, entradas, saídas, pagamentos, recebimentos, grupo 210, lançamentos de inventário, bloco K) · 8 de 9 aceitos' }]);

    // Lista escolhida e grupo inválido.
    chamadas.length = 0;
    const r2 = await req(`/api/empresas/${empresaId}/questor/acesso`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ grupos: [201, 100] }),
    });
    expect(((await r2.json()) as any).resultados.map((x: any) => x.grupo)).toEqual([201, 100]);
    const r3 = await req(`/api/empresas/${empresaId}/questor/acesso`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ grupos: [200, 999] }),
    });
    expect(r3.status).toBe(400);
    expect((await req(`/api/empresas/${empresaId}/questor/acesso?grupo=999`)).status).toBe(400);
  });

  it('gruposPedidos e o espaço entre as chamadas', async () => {
    expect(gruposPedidos(undefined)).toEqual([200]);
    expect(gruposPedidos('todos')).toHaveLength(9);
    expect(gruposPedidos([200, '201', 200])).toEqual([200, 201]);
    expect(gruposPedidos([])).toBeNull();
    expect(gruposPedidos('tudo')).toBeNull();
    const horas: number[] = [];
    const cfg = { url: 'https://s.test', cnpjErp: '57873413000106', email: 'a@b', codigo: 'x', cnpjEscritorio: '11444777000161', intervaloMs: 120 };
    const cli = new ClienteSyn(cfg, async (url) => {
      horas.push(Date.now());
      return new Response(url.endsWith('gerartoken') ? '"t"' : '{}', { status: 200 });
    });
    await cli.solicitarAcesso('11222333000181', 100);
    await cli.solicitarAcesso('11222333000181', 201);
    expect(horas).toHaveLength(3);
    expect(horas[1]! - horas[0]!).toBeGreaterThanOrEqual(110);
    expect(horas[2]! - horas[1]!).toBeGreaterThanOrEqual(110);
    expect(configSyn({ ...CONFIG, QUESTOR_SYN_INTERVALO_MS: undefined } as any)).toMatchObject({ ok: true, cfg: { intervaloMs: 600 } });
  });

  it('envio gravado sem o id: a consulta acha o dadosId na resposta guardada e pergunta o status', async () => {
    await req(`/api/empresas/${empresaId}/naturezas`, {
      method: 'PUT', body: JSON.stringify({ naturezas: [
        { cfop: '1556', complemento: '008', padrao: true }, { cfop: '1102', complemento: '002', padrao: true },
        { cfop: '1403', complemento: '002', padrao: true },
      ] }),
    });
    extra = CONFIG;
    const chamadas: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      chamadas.push(url);
      if (url.endsWith('/api/v2/erp/gerartoken')) return new Response('"tok"', { status: 200 });
      if (url.endsWith('/api/v2/dados/inserir')) return new Response(JSON.stringify({ success: true, data: { dadosId: 1448013 }, message: [] }), { status: 200 });
      return new Response(JSON.stringify({ success: true, data: [{ status: 'Importado' }] }), { status: 200 });
    }));
    const r = await req(`/api/notas/${notaId()}/questor/enviar`, { method: 'POST' });
    const envio = (await r.json()) as any;
    expect(envio.dadoId).toBe('1448013');
    // Simula um envio antigo, gravado antes do conserto.
    db.consultar(`UPDATE questor_envios SET dado_id = NULL WHERE id = '${envio.id}'`);
    const s = (await (await req(`/api/questor/envios/${envio.id}`)).json()) as any;
    expect(s.dado_id).toBe('1448013');
    expect(s.consulta).toMatchObject({ data: [{ status: 'Importado' }] });
    expect(chamadas.at(-1)).toContain('/api/v2/dados/buscar-log-e-status-dados?DadoId=1448013');
    expect(db.consultar(`SELECT dado_id FROM questor_envios WHERE id = '${envio.id}'`)).toEqual([{ dado_id: '1448013' }]);
  });

  it('02/12: empresa nova já nasce com a lista de extensões das outras', async () => {
    // Sem nenhuma empresa com lista, a nova nasce sem (nada para copiar).
    let r = await req('/api/empresas', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cnpj: '57.873.413/0001-06', razaoSocial: 'Primeira Ltda', perfil: 'revenda' }) });
    expect(((await r.json()) as any).naturezas).toBe(0);

    await repo.substituirNaturezas(empresaId, [
      { cfop: '1102', complemento: '001', descricao: 'Compra para comerc - a vista' },
      { cfop: '1102', complemento: '002', descricao: 'Compra para comerc - a prazo', padrao: true },
      { cfop: '1556', complemento: '008', descricao: 'DESP. ADM. a Prazo', padrao: true },
      { cfop: '1556', complemento: '010', descricao: 'Limpeza e Conservação a Prazo' },
    ]);
    r = await req('/api/empresas', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cnpj: '09.611.919/0001-96', razaoSocial: 'Empresa Nova Ltda', perfil: 'revenda' }) });
    expect(r.status).toBe(201);
    const nova = (await r.json()) as any;
    expect(nova.naturezas).toBe(4);
    const lista = await repo.naturezasDaEmpresa(nova.id);
    expect(lista.map((n) => `${n.cfop}.${n.complemento}${n.padrao ? '*' : ''}`)).toEqual(['1102.001', '1102.002*', '1556.008*', '1556.010']);
    expect(lista.find((n) => n.complemento === '010')?.descricao).toBe('Limpeza e Conservação a Prazo');
    // A cópia fica na trilha da empresa nova, como qualquer carga de lista.
    expect(db.consultar(`SELECT valor_depois FROM auditoria WHERE entidade = 'empresa' AND entidade_id = '${nova.id}' AND campo = 'naturezas'`))
      .toEqual([{ valor_depois: '1102.001 1102.002* 1556.008* 1556.010' }]);
  });

  it('leitura dos dados do escritório e pedido de acesso automático ao cadastrar empresa', async () => {
    extra = CONFIG;
    const chamadas: { url: string; body: any }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      chamadas.push({ url, body: init.body ? JSON.parse(String(init.body)) : null });
      if (url.endsWith('gerartoken')) return new Response('"tok"', { status: 200 });
      if (url.includes('/api/v2/dados/empresa/buscar')) return new Response(JSON.stringify({ success: true, data: [] }), { status: 200 });
      return new Response(JSON.stringify({ success: true, data: { id: 9 } }), { status: 200 });
    }));
    // Cadastrar empresa pede o acesso dos 9 grupos sozinho.
    let r = await req('/api/empresas', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cnpj: '09.611.919/0001-96', razaoSocial: 'Empresa Nova Ltda', perfil: 'revenda' }) });
    expect(r.status).toBe(201);
    const nova = (await r.json()) as any;
    expect(nova.questorAcesso).toBe(true);
    const pedidos = chamadas.filter((x) => x.url.endsWith('solicitaracesso')).map((x) => x.body);
    expect(pedidos.map((b) => b.grupoLayout)).toEqual([1, 100, 200, 201, 202, 203, 210, 300, 301]);
    expect(pedidos.every((b) => b.cnpjCliente === '09.611.919/0001-96')).toBe(true);
    expect(db.consultar(`SELECT valor_depois FROM auditoria WHERE entidade = 'empresa' AND entidade_id = '${nova.id}' AND acao = 'exportar'`))
      .toEqual([{ valor_depois: 'Questor SYN · pedido de acesso no cadastro (todos os grupos) · 9 de 9 aceitos' }]);

    // Sem o SYN configurado, o cadastro segue normal e não chama nada.
    extra = {};
    chamadas.length = 0;
    r = await req('/api/empresas', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cnpj: '57.873.413/0001-06', razaoSocial: 'Outra Ltda', perfil: 'revenda' }) });
    expect(r.status).toBe(201);
    expect(((await r.json()) as any).questorAcesso).toBe(false);
    expect(chamadas).toHaveLength(0);
    extra = CONFIG;

    // Leitura: só GET, com os filtros passados ao SYN.
    chamadas.length = 0;
    r = await req(`/api/empresas/${empresaId}/questor/dados?grupo=200&tipo=1&de=01/11/2026&ate=30/11/2026`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ status: 200, resposta: { success: true, data: [] } });
    const u = new URL(chamadas.at(-1)!.url);
    expect(u.pathname).toBe('/api/v2/dados/empresa/buscar');
    expect(Object.fromEntries(u.searchParams)).toEqual({ Cnpj: '11.222.333/0001-81', GrupoLayout: '200', TipoDadosBusca: '1', DataInicial: '01/11/2026', DataFinal: '30/11/2026', Take: '20' });
  });

  it('envios do mês: último envio de cada nota, para o botão não mandar duas vezes', async () => {
    await req(`/api/empresas/${empresaId}/naturezas`, {
      method: 'PUT', body: JSON.stringify({ naturezas: [
        { cfop: '1556', complemento: '008', padrao: true }, { cfop: '1102', complemento: '002', padrao: true },
        { cfop: '1403', complemento: '002', padrao: true },
      ] }),
    });
    extra = CONFIG;
    let falhar = true;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('gerartoken')) return new Response('"tok"', { status: 200 });
      return falhar
        ? new Response(JSON.stringify({ mensagem: 'fora do ar' }), { status: 503 })
        : new Response(JSON.stringify({ success: true, data: { dadosId: 5 } }), { status: 200 });
    }));
    const comp = (db.consultar(`SELECT competencia FROM notas WHERE id = '${notaId()}'`) as any[])[0].competencia;
    expect((await req(`/api/notas/${notaId()}/questor/enviar`, { method: 'POST' })).status).toBe(502);
    let lista = (await (await req(`/api/empresas/${empresaId}/questor/envios?competencia=${comp}`)).json()) as any[];
    expect(lista.map((e) => [e.nota_id, e.situacao])).toEqual([[notaId(), 'erro']]);
    falhar = false;
    expect((await req(`/api/notas/${notaId()}/questor/enviar`, { method: 'POST' })).status).toBe(200);
    lista = (await (await req(`/api/empresas/${empresaId}/questor/envios?competencia=${comp}`)).json()) as any[];
    expect(lista).toHaveLength(1);
    expect(lista[0]).toMatchObject({ nota_id: notaId(), situacao: 'enviado', dado_id: '5' });
    expect(lista[0].vezes).toBe(1);
    // Mandou de novo (03/12): a tela mostra "2ª vez".
    expect((await req(`/api/notas/${notaId()}/questor/enviar`, { method: 'POST' })).status).toBe(200);
    lista = (await (await req(`/api/empresas/${empresaId}/questor/envios?competencia=${comp}`)).json()) as any[];
    expect(lista.map((e) => e.vezes)).toEqual([2]);
    expect((await req(`/api/empresas/${empresaId}/questor/envios?competencia=2026-13x`)).status).toBe(400);
    expect(await (await req(`/api/empresas/${empresaId}/questor/envios?competencia=1999-01`)).json()).toEqual([]);
  });

  it('03/12: a extensão escolhida fica lembrada no produto e vale nas outras notas dele', async () => {
    await req(`/api/empresas/${empresaId}/naturezas`, {
      method: 'PUT', body: JSON.stringify({ naturezas: [
        { cfop: '1556', complemento: '007', descricao: 'Compra mat. DESP. ADM. a Vista' },
        { cfop: '1556', complemento: '008', descricao: 'Compra mat. DESP. ADM. a Prazo', padrao: true },
        { cfop: '1556', complemento: '009', descricao: 'Compra Material DESP. ADM. Limpeza e Conservação a Vista' },
        { cfop: '1556', complemento: '010', descricao: 'Compra Material DESP. ADM. Limpeza e Conservação a Prazo' },
        { cfop: '1102', complemento: '002', padrao: true }, { cfop: '1403', complemento: '002', padrao: true },
      ] }),
    });
    // Outra nota do mesmo fornecedor, com os mesmos produtos.
    const CHAVE = '42260783646984003044550010005047671000722978';
    const segunda = XML.replaceAll(CHAVE, CHAVE.slice(0, 42) + '91').replace('<nNF>504767</nNF>', '<nNF>504791</nNF>');
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'n2.xml', conteudo: segunda }]);
    db.consultar(`UPDATE itens SET cfop_novo = CASE WHEN n_item = 1 THEN '1556' WHEN n_item = 2 THEN '1102' ELSE '1403' END`);
    const [a, b] = (db.consultar('SELECT id FROM notas ORDER BY numero') as any[]).map((n) => n.id as string);
    const item = (nota: string, n: number) => (db.consultar(`SELECT id FROM itens WHERE nota_id = '${nota}' AND n_item = ${n}`) as any[])[0].id as string;
    const extDoArquivo = async (nota: string) => registros(await (await req(`/api/notas/${nota}/questor/arquivo`)).text())
      .filter((l) => l[0] === 'E').map((l) => l[2]);

    // A Deysi põe a limpeza (010) no produto 1 da primeira nota.
    expect((await req(`/api/itens/${item(a!, 1)}/complemento`, { method: 'PUT', body: JSON.stringify({ complemento: '010' }) })).status).toBe(200);
    expect(db.consultar('SELECT c_prod, cfop, complemento FROM extensoes_produto')).toEqual([{ c_prod: '7891', cfop: '1556', complemento: '010' }]);

    // 04/12 (Taís, novembro com 010): a lembrada só vale do mês em que foi escolhida em
    // diante. Escolhida em agosto, a nota de julho fica com o padrão.
    db.consultar(`UPDATE extensoes_produto SET definido_em = '2026-08-03T12:00:00.000Z'`);
    expect(await extDoArquivo(b!)).toEqual(['1556008', '1102002', '1403002']);
    // Escolhida no mês da nota, vale.
    db.consultar(`UPDATE extensoes_produto SET definido_em = '2026-07-20T12:00:00.000Z'`);

    // A segunda nota já vem com ela, na tela e no arquivo, sem ninguém escolher; o resto segue o padrão.
    let nt = (await (await req(`/api/notas/${b}`)).json()) as any;
    expect(nt.itens.find((i: any) => i.n_item === 1)).toMatchObject({ complemento: '010', complemento_origem: 'produto' });
    expect(await extDoArquivo(b!)).toEqual(['1556010', '1102002', '1403002']);
    expect(db.consultar(`SELECT complemento FROM itens WHERE id = '${item(b!, 1)}'`)).toEqual([{ complemento: null }]);

    // Empresa sempre à vista: a lembrada vai para o par à vista (009).
    await req(`/api/empresas/${empresaId}/forma-pagamento`, { method: 'PUT', body: JSON.stringify({ forma: 'vista' }) });
    expect(await extDoArquivo(b!)).toEqual(['1556009', '1102002', '1403002']);
    await req(`/api/empresas/${empresaId}/forma-pagamento`, { method: 'PUT', body: JSON.stringify({ forma: null }) });

    // Escolha na linha manda: a segunda nota vai 007 e a memória passa a 007; a primeira fica 010.
    await req(`/api/itens/${item(b!, 1)}/complemento`, { method: 'PUT', body: JSON.stringify({ complemento: '007' }) });
    expect(await extDoArquivo(a!)).toEqual(['1556010', '1102002', '1403002']);
    expect(db.consultar('SELECT complemento FROM extensoes_produto')).toEqual([{ complemento: '007' }]);

    // À vista/a prazo na nota toda é da compra, não do produto: não muda a memória.
    await req(`/api/notas/${a}/aplicar-complemento`, { method: 'POST', body: JSON.stringify({ alvo: 'prazo', itens: [item(a!, 1)] }) });
    expect(db.consultar('SELECT complemento FROM extensoes_produto')).toEqual([{ complemento: '007' }]);
    // Extensão escolhida para a nota toda fica lembrada.
    await req(`/api/notas/${a}/aplicar-complemento`, { method: 'POST', body: JSON.stringify({ alvo: '009', itens: [item(a!, 1)] }) });
    expect(db.consultar('SELECT complemento FROM extensoes_produto')).toEqual([{ complemento: '009' }]);
    // Fica na trilha.
    expect((db.consultar(`SELECT valor_depois FROM auditoria WHERE campo = 'extensao_produto' ORDER BY id`) as any[]).length).toBe(3);

    // Trocou o CFOP e voltou: a lembrada do 1556 continua valendo.
    db.consultar(`UPDATE extensoes_produto SET definido_em = '2026-07-20T12:00:00.000Z'`);
    db.consultar(`UPDATE itens SET cfop_novo = '1102', complemento = NULL, complemento_origem = NULL WHERE id = '${item(b!, 1)}'`);
    expect((await extDoArquivo(b!))[0]).toBe('1102002');
    db.consultar(`UPDATE itens SET cfop_novo = '1556' WHERE id = '${item(b!, 1)}'`);
    expect((await extDoArquivo(b!))[0]).toBe('1556009');
  });

  it('03/12: nota com ICMS desonerado já importada é relida (0042) e vai ao Questor fechando com o vNF', async () => {
    await req(`/api/empresas/${empresaId}/naturezas`, {
      method: 'PUT', body: JSON.stringify({ naturezas: [
        { cfop: '1556', complemento: '008', padrao: true }, { cfop: '1102', complemento: '002', padrao: true },
        { cfop: '1403', complemento: '002', padrao: true },
      ] }),
    });
    const CHAVE = '42260783646984003044550010005047671000722978';
    const deson = XML.replaceAll(CHAVE, CHAVE.slice(0, 42) + '92').replace('<nNF>504767</nNF>', '<nNF>504792</nNF>')
      .replace('<ICMS60><orig>0</orig><CST>60</CST></ICMS60>', '<ICMS40><orig>0</orig><CST>40</CST><vICMSDeson>5.33</vICMSDeson><indDeduzDeson>0</indDeduzDeson></ICMS40>')
      .replace('<vNF>289.00</vNF>', '<vICMSDeson>5.33</vICMSDeson><vNF>283.67</vNF>');
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'd.xml', conteudo: deson }]);
    db.consultar(`UPDATE itens SET cfop_novo = CASE WHEN n_item = 1 THEN '1556' WHEN n_item = 2 THEN '1102' ELSE '1403' END`);
    const nota = (db.consultar(`SELECT id FROM notas WHERE numero = '504792'`) as any[])[0].id as string;
    // Importada agora, já desconta.
    expect(db.consultar(`SELECT valor_contabil FROM itens WHERE nota_id = '${nota}' AND n_item = 2`)).toEqual([{ valor_contabil: 160.27 }]);
    // Como estava antes do conserto: 165,60 no item. A 0042 marca para reler só essa nota.
    db.consultar(`UPDATE itens SET valor_contabil = 165.6 WHERE nota_id = '${nota}' AND n_item = 2`);
    db.consultar(readFileSync(new URL('../migrations/0042_reler_desonerado.sql', import.meta.url), 'utf8').replace(/--.*$/gm, ''));
    expect(db.consultar(`SELECT DISTINCT nota_id FROM itens WHERE valores_lidos = 0`)).toEqual([{ nota_id: nota }]);
    // O arquivo do Questor relê antes de montar: a soma do D fecha com o vNF.
    const d = registros(await (await req(`/api/notas/${nota}/questor/arquivo`)).text()).filter((l) => l[0] === 'D');
    const somaD = d.reduce((s, l) => s + Number(l[3]!.replace('.', '').replace(',', '.')), 0);
    expect(Math.round(somaD * 100) / 100).toBe(283.67);
    expect(db.consultar(`SELECT COUNT(*) AS n FROM itens WHERE valores_lidos = 0`)).toEqual([{ n: 0 }]);
  });

  it('03/12: relatório por natureza (CFOP + extensão, como o Questor), com as notas de cada uma', async () => {
    await req(`/api/empresas/${empresaId}/naturezas`, {
      method: 'PUT', body: JSON.stringify({ naturezas: [
        { cfop: '1556', complemento: '008', descricao: 'Uso e consumo a prazo', padrao: true }, { cfop: '1556', complemento: '006', descricao: 'Outra' },
        { cfop: '1102', complemento: '002', descricao: 'Compra para comerc - a prazo', padrao: true },
      ] }),
    });
    // O 1403 não tem extensão na lista desta empresa: vai como 1.403, igual ao arquivo do Questor.
    const comp = (db.consultar(`SELECT competencia FROM notas WHERE id = '${notaId()}'`) as any[])[0].competencia;
    let r = (await (await req(`/api/empresas/${empresaId}/relatorios/naturezas?competencia=${comp}`)).json()) as any;
    expect(r.linhas.map((l: any) => [l.cfop, l.natureza, l.itens])).toEqual([
      ['1.102.002', 'Compra para comerc - a prazo', 1], ['1.403', expect.any(String), 1], ['1.556.008', 'Uso e consumo a prazo', 1],
    ]);
    const cfop = (await (await req(`/api/empresas/${empresaId}/relatorios/cfop?competencia=${comp}`)).json()) as any;
    expect(r.totais.valorContabil).toBe(cfop.totais.valorContabil);
    expect(r.linhas[0].notasLista).toEqual([expect.objectContaining({ notaId: notaId(), valorContabil: r.linhas[0].valorContabil })]);

    // Escolheu 006 no item: a natureza muda no relatório como muda no arquivo.
    const item1 = (db.consultar(`SELECT id FROM itens WHERE n_item = 1`) as any[])[0].id;
    await req(`/api/itens/${item1}/complemento`, { method: 'PUT', body: JSON.stringify({ complemento: '006' }) });
    r = (await (await req(`/api/empresas/${empresaId}/relatorios/naturezas?competencia=${comp}`)).json()) as any;
    expect(r.linhas.map((l: any) => l.cfop)).toEqual(['1.102.002', '1.403', '1.556.006']);
    const csv = await (await req(`/api/empresas/${empresaId}/relatorios/naturezas?competencia=${comp}&formato=csv`)).text();
    expect(csv).toContain('Natureza (Questor)');
    expect(csv).toContain('1.556.006');
  });

  it('04/12: troca a extensão de todas as notas do mês numa natureza, sem mexer na lembrada', async () => {
    await req(`/api/empresas/${empresaId}/naturezas`, {
      method: 'PUT', body: JSON.stringify({ naturezas: [
        { cfop: '1556', complemento: '006', descricao: 'Outra' },
        { cfop: '1556', complemento: '008', descricao: 'Uso e consumo a prazo', padrao: true },
        { cfop: '1556', complemento: '010', descricao: 'Limpeza a prazo' },
        { cfop: '1102', complemento: '002', padrao: true }, { cfop: '1403', complemento: '002', padrao: true },
      ] }),
    });
    const CHAVE = '42260783646984003044550010005047671000722978';
    const segunda = XML.replaceAll(CHAVE, CHAVE.slice(0, 42) + '91').replace('<nNF>504767</nNF>', '<nNF>504791</nNF>');
    await importarArquivos(repo, r2 as any, empresaId, [{ nome: 'n2.xml', conteudo: segunda }]);
    db.consultar(`UPDATE itens SET cfop_novo = CASE WHEN n_item = 1 THEN '1556' WHEN n_item = 2 THEN '1102' ELSE '1403' END`);
    const [a] = (db.consultar('SELECT id FROM notas ORDER BY numero') as any[]).map((n) => n.id as string);
    const item = (nota: string, n: number) => (db.consultar(`SELECT id FROM itens WHERE nota_id = '${nota}' AND n_item = ${n}`) as any[])[0].id as string;
    const comp = (db.consultar(`SELECT competencia FROM notas WHERE id = '${a}'`) as any[])[0].competencia as string;
    const nat = async () => (await (await req(`/api/empresas/${empresaId}/relatorios/naturezas?competencia=${comp}`)).json()) as any;
    const trocar = (corpo: object) => req(`/api/empresas/${empresaId}/trocar-extensao`, { method: 'POST', body: JSON.stringify(corpo) });

    // 010 escolhida na primeira nota; a segunda pega pela lembrada do produto.
    await req(`/api/itens/${item(a!, 1)}/complemento`, { method: 'PUT', body: JSON.stringify({ complemento: '010' }) });
    db.consultar(`UPDATE extensoes_produto SET definido_em = '${comp}-01T12:00:00.000Z'`);
    let r = await nat();
    const l010 = r.linhas.find((l: any) => l.cfop === '1.556.010');
    expect(l010).toMatchObject({ itens: 2 });
    expect(l010.notasLista).toHaveLength(2);
    expect(l010.opcoes.map((o: any) => o.complemento)).toEqual(['006', '008', '010']);

    // Erros: extensão que o CFOP não tem, a mesma, mês inválido.
    expect((await trocar({ competencia: comp, cfop: '1556', de: '010', para: '005' })).status).toBe(400);
    expect((await trocar({ competencia: comp, cfop: '1556', de: '010', para: '010' })).status).toBe(400);
    expect((await trocar({ competencia: '2026', cfop: '1556', de: '010', para: '008' })).status).toBe(400);

    // Troca as duas de uma vez para 008.
    const t = (await (await trocar({ competencia: comp, cfop: '1556', de: '010', para: '008' })).json()) as any;
    expect(t).toMatchObject({ ok: true, trocados: 2, notas: 2 });
    r = await nat();
    expect(r.linhas.map((l: any) => [l.cfop, l.itens])).toEqual([['1.102.002', 2], ['1.403.002', 2], ['1.556.008', 2]]);
    expect(db.consultar(`SELECT complemento, complemento_origem FROM itens WHERE n_item = 1 ORDER BY id`)).toEqual([
      { complemento: '008', complemento_origem: 'manual' }, { complemento: '008', complemento_origem: 'manual' },
    ]);
    // A lembrada do produto continua 010 (vale para os meses seguintes); os outros CFOPs não mudam.
    expect(db.consultar('SELECT complemento FROM extensoes_produto')).toEqual([{ complemento: '010' }]);
    expect(db.consultar(`SELECT complemento FROM itens WHERE n_item <> 1`)).toEqual([{ complemento: null }, { complemento: null }, { complemento: null }, { complemento: null }]);
    expect((db.consultar(`SELECT valor_antes, valor_depois FROM auditoria WHERE campo = 'complemento' AND valor_depois = '008'`) as any[]).length).toBe(2);
    // Nada mais na 010: trocar de novo não mexe em nada.
    expect(((await (await trocar({ competencia: comp, cfop: '1556', de: '010', para: '008' })).json()) as any).trocados).toBe(0);

    // Sem a permissão de extensão, não troca.
    db.consultar(`DELETE FROM papel_permissoes WHERE permissao = 'notas.complemento'`);
    expect((await trocar({ competencia: comp, cfop: '1556', de: '008', para: '006' })).status).toBe(403);
  });

  it('sem a permissão, nada das rotas do Questor', async () => {
    db.consultar(`DELETE FROM papel_permissoes WHERE permissao = 'questor.enviar'`);
    for (const [c, m] of [[`/api/questor/syn`, 'GET'], [`/api/notas/${notaId()}/questor/arquivo`, 'GET'], [`/api/notas/${notaId()}/questor/enviar`, 'POST'], [`/api/empresas/${empresaId}/questor/acesso`, 'POST'], [`/api/empresas/${empresaId}/questor/dados`, 'GET'], [`/api/empresas/${empresaId}/questor/envios?competencia=2026-11`, 'GET']] as const) {
      expect((await req(c, { method: m })).status, c).toBe(403);
    }
  });
});
