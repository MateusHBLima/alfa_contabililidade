import { Hono } from 'hono';
import { z } from 'zod';
import { Repo, ForaDoEscopo, ComplementoInvalido, type ContextoRequisicao, type ConflitoCfop } from './db/repo';
import { finalidadeDoXml, notaDeJurosEMulta } from './nfe/juros-multa';
import { montarRelatorioNaturezas, naturezasDasLinhas } from './relatorios/naturezas';
import { comExtensoesAprendidas } from './questor/extensao-produto';
import { formaDaNatureza, parDaForma, padroesParaForma } from './questor/forma-pagamento';
import { Auditoria } from './db/auditoria';
import {
  SemPermissao, exigir, exigirAlguma, resolverPermissoes, permissoesQuePodeConceder, podeVerEmpresa,
  PERMISSOES, TODAS_PERMISSOES, type Sessao, type Permissao,
} from './auth/permissoes';
import { conferirSenha, gerarHashSenha, avaliarSenha, HashIncompativel, HASH_INEXISTENTE } from './auth/senha';
import {
  gerarSegredo, conferirTotp, uriDeProvisionamento, segredoLegivel,
} from './auth/totp';
import { importarArquivos, atualizarPalpitesDaNota } from './nfe/importador';
import { parseNFe } from './nfe/parser';
import { analisarCnaes } from './empresas/cnae';
import { gerarXmlCorrigido, verificarInvariantes } from './nfe/serializer';
import { ErroParserNFe } from './nfe/tipos';
import { lerNotaOriginal, compararComApp } from './nfe/visao';
import { danfeHtml, danfeFolha, DANFE_CSS } from './nfe/danfe';
import { CRITERIOS, ehTipoApuracao, ehSimples, montarCandidatas, type TipoApuracao } from './relatorios/apuracao';
import { montarZip } from './nfe/zip';
import { CAMPOS, TODOS_CAMPOS, ehCampoValido, validarValor, type Campo } from './rules/campos';
import { aprender, chaveDoNivel, chavesParaBuscar, regrasDoItem, sugerir, CFOP_PELA_SAIDA, CFOP_SAIDA_COM_ATENCAO, ORIGEM_NCM_DIVIDIDO, type ContextoNota, type PerfilEmpresa } from './rules/engine';
import { detectarAlertas, estiloDaLinha, historicoDaOperacao, marcasDaLinha, resumirNota } from './rules/alertas';
import type { Procedencia } from './rules/alertas';
import { aprendizadoDaConferencia } from './rules/conferencia';
import { lerPfx, enviarParaCloudflare, removerDaCloudflare, ErroCertificado } from './captura/certificado';
import { resumirRespostaAdn, cpfValido, mascararCpf, chamarAdn, type PedidoAdn } from './captura/adn';
import { baixarDaSef, executarBuscaAutomatica, mesesDaSef, coberturaDaSef, importarDaCaixa, aplicarEventosDaCaixa, testarConexao, buscaComCertificado, ponteConfigurada, enviarParaPonte, removerDaPonte, type AmbienteCaptura } from './captura/captura';
import { ErroSef } from './captura/sefsc';
import { montarRelatorioCfop, montarRelatorioProdutos, montarRelatorioFornecedores, csvFornecedores, chaveProduto, aplicarRegrasIcms, aplicarRegraNasNotas, grupoIcms, csvCfop, csvNaturezas, csvProdutos, csvAnalitico, notasDoAnalitico, totaisPorCfopDaNota } from './relatorios/relatorios';
import { valoresFiscaisBind } from './nfe/importador';
import { lerPaginasQuestor, conferirComQuestor, ErroQuestor } from './relatorios/questor';
import { SessaoItc, ErroItc, camposDoItem, aliquotaInterestadual, type ResultadoItc } from './relatorios/itc';
import { conversar, ErroAssistente, MODELO_PADRAO } from './assistente/assistente';
import { montarEntradas200, dataBr } from './questor/leiaute200';
import { notaParaEntrada } from './questor/entrada';
import { ClienteSyn, configSyn, ErroSyn, extrairDadoId, GRUPO_ENTRADAS, GRUPOS_SYN, gruposPedidos } from './questor/syn';

type Env = {
  DB: D1Database;
  XML_ORIGINAL: R2Bucket;
  XML_TRABALHO: R2Bucket;
  ASSETS: { fetch(req: Request): Promise<Response> };
  SESSION_SECRET: string;
  AUDIT_SEED: string;
  /**
   * Credenciais de teste do ambiente local, no formato `email|senha`.
   *
   * Vive so no .dev.vars, que o wrangler le APENAS em `wrangler dev` e nunca envia
   * no deploy. Em producao so existiria se alguem rodasse `wrangler secret put
   * LOGIN_DEMO` de proposito. Nao amarramos essa trava ao AMBIENTE porque
   * AMBIENTE e "dev" tambem no wrangler.jsonc que vai para producao - uma trava
   * que depende de alguem lembrar de trocar uma string nao e trava.
   */
  LOGIN_DEMO?: string;
  AMBIENTE: string;
  /**
   * Captura no SAT (29/09): id da conta e token da API da Cloudflare com permissão
   * "SSL and Certificates: Edit", para guardar o A1 no cofre de certificados mTLS.
   * Segredos (wrangler secret put / painel). Sem eles, a tela diz o que falta.
   */
  CF_ACCOUNT_ID?: string;
  CF_API_TOKEN?: string;
  /**
   * Intermediário da busca na SEF (01/10): a SEF pede o certificado por renegociação
   * TLS e o fetch da Cloudflare não renegocia. SEF_PONTE_URL é variável (wrangler.jsonc),
   * SEF_PONTE_TOKEN é segredo (painel). Código do intermediário em relay/relay.mjs.
   */
  SEF_PONTE_URL?: string;
  SEF_PONTE_TOKEN?: string;
  /**
   * O certificado (id em `certificados`) que a plataforma do cartório pode usar para
   * consultar a base nacional da NFS-e. Variável (wrangler.jsonc), não é segredo. Sem
   * ela a consulta interna responde que não está ligada. Ver src/interno.ts.
   */
  CARTORIO_CERT_ID?: string;
  /**
   * Assistente da contadora (16/10): chave da API da OpenAI, segredo no painel
   * (wrangler secret put OPENAI_API_KEY). Sem ela, a tela diz que o assistente não
   * está ligado. IA_MODELO (variável) troca o modelo; sem ela vale o padrão do código.
   */
  OPENAI_API_KEY?: string;
  IA_MODELO?: string;
  /** Opcional: outro endereço para a API da IA (teste local). Sem ela, a da OpenAI. */
  IA_URL?: string;
  /**
   * DIFAL pelo simulador do ITCNET (09/11): login da Alfa no ITCNET, segredos no painel
   * (wrangler secret put ITC_USUARIO / ITC_SENHA). Sem eles, o botão diz que falta configurar.
   */
  ITC_USUARIO?: string;
  ITC_SENHA?: string;
  /**
   * Questor SYN (25/11): URL e CNPJ da Planee (variáveis no wrangler.jsonc); e-mail do
   * cadastro e código de acesso são segredos no painel (QUESTOR_SYN_EMAIL,
   * QUESTOR_SYN_CODIGO). QUESTOR_CNPJ_ESCRITORIO é o CNPJ da Alfa na licença do Questor.
   * Ver src/questor/syn.ts.
   */
  QUESTOR_SYN_URL?: string;
  QUESTOR_SYN_CNPJ?: string;
  QUESTOR_SYN_EMAIL?: string;
  QUESTOR_SYN_CODIGO?: string;
  QUESTOR_CNPJ_ESCRITORIO?: string;
  QUESTOR_SYN_INTERVALO_MS?: string;
  // Os certificados ligados no wrangler.jsonc (`mtls_certificates`) chegam como
  // MTLS_<id no cofre>. São lidos pelo nome em src/captura/captura.ts.
};

type Vars = { repo: Repo; sessao: Sessao };

const app = new Hono<{ Bindings: Env; Variables: Vars }>();

// ------------------------------------------------------------------ sessao

const COOKIE = 'pf_sessao';
const DURACAO_H = 12;

async function assinar(valor: string, segredo: string): Promise<string> {
  const chave = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(segredo),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', chave, new TextEncoder().encode(valor));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function lerSessao(
  db: D1Database,
  cookieHeader: string | null,
  segredo: string,
): Promise<Sessao | null> {
  const m = (cookieHeader ?? '').match(new RegExp(`${COOKIE}=([^;]+)`));
  if (!m) return null;

  const [sessaoId, assinatura] = decodeURIComponent(m[1]!).split('.');
  if (!sessaoId || !assinatura) return null;
  if ((await assinar(sessaoId, segredo)) !== assinatura) return null;

  // Uma ida ao banco só (25/09). Eram quatro consultas uma atrás da outra em
  // TODA requisição, ~130 ms cada entre o Worker e o D1: meio segundo de espera
  // antes de qualquer tela começar. As três últimas partem do id da sessão, então
  // vão no mesmo lote; se a sessão não vale, o resultado delas é descartado.
  const [rSessao, rPerms, rEmps, rExc] = await db.batch([
    db.prepare(
      `SELECT s.id, s.expira_em, s.revogada, u.id AS uid, u.tenant_id, u.email, u.nome, u.ativo
       , u.deve_trocar_senha
       FROM sessoes s JOIN usuarios u ON u.id = s.usuario_id WHERE s.id = ?`,
    ).bind(sessaoId),
    db.prepare(
      `SELECT DISTINCT pp.permissao FROM sessoes s
       JOIN usuario_papeis up ON up.usuario_id = s.usuario_id
       JOIN papel_permissoes pp ON pp.papel_id = up.papel_id WHERE s.id = ?`,
    ).bind(sessaoId),
    db.prepare(
      `SELECT ue.empresa_id FROM sessoes s JOIN usuario_empresas ue ON ue.usuario_id = s.usuario_id
        WHERE s.id = ?`,
    ).bind(sessaoId),
    db.prepare(
      `SELECT e.permissao, e.concedida FROM sessoes s JOIN usuario_permissoes e ON e.usuario_id = s.usuario_id
        WHERE s.id = ?`,
    ).bind(sessaoId),
  ]);
  const linha = (rSessao!.results as any[])[0];

  if (!linha || linha.revogada === 1 || linha.ativo !== 1) return null;
  if (new Date(linha.expira_em) < new Date()) return null;

  const perms = rPerms!.results as { permissao: string }[];
  const emps = rEmps!.results as { empresa_id: string }[];
  const exc = rExc!.results as { permissao: string; concedida: number }[];

  return {
    usuarioId: linha.uid,
    tenantId: linha.tenant_id,
    email: linha.email,
    nome: linha.nome,
    permissoes: resolverPermissoes(perms.map((p) => p.permissao), exc),
    empresas: emps.length ? new Set(emps.map((e) => e.empresa_id)) : null,
    deveTrocarSenha: linha.deve_trocar_senha === 1,
    sessaoId: linha.id,
  };
}

// ------------------------------------------------------------------ middleware

/**
 * Tela nova (v2) em teste (15/10): o Mateus olha a v2 com a conta dele e os dados
 * reais, e nada que a Taís fez pode mudar. Toda chamada da v2 em teste leva o
 * cabeçalho X-Tela: v2-teste (public/v2/api.js); com ele o servidor só responde
 * leitura - conferir, trocar CFOP, importar, apagar, tudo é recusado aqui, antes de
 * qualquer rota. Abrir nota também não atualiza palpite (GET /api/notas/:id).
 * A tela de sempre não manda o cabeçalho e não muda em nada.
 */
const CABECALHO_TESTE = 'x-tela';
const ehTelaEmTeste = (c: { req: { header(n: string): string | undefined } }) =>
  c.req.header(CABECALHO_TESTE) === 'v2-teste';
app.use('/api/*', async (c, next) => {
  if (ehTelaEmTeste(c) && c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    return c.json({ erro: 'Tela nova em teste: aqui é só para olhar. Nada foi gravado.', modoTeste: true }, 403);
  }
  return next();
});

app.use('/api/*', async (c, next) => {
  // Sem SESSION_SECRET nao ha como assinar o cookie; sem AUDIT_SEED nao ha primeiro elo
  // da cadeia de auditoria. Faltando qualquer um dos dois, o HMAC estoura la dentro e a
  // API responde "erro interno" - mensagem que nao diz nada a quem esta olhando a tela
  // de login. Foi bug real: .dev.vars esta no .gitignore, entao a maquina que clonou o
  // repositorio nao tinha nenhum dos dois e o login morria sem explicacao.
  const faltando = (['SESSION_SECRET', 'AUDIT_SEED'] as const).filter((k) => !c.env[k]);
  if (faltando.length) {
    return c.json({
      erro: `configuração ausente: ${faltando.join(' e ')}. Em desenvolvimento, rode o `
        + `subir.cmd — ele cria o .dev.vars. Em produção, use npx wrangler secret put.`,
    }, 500);
  }

  // Login e health check ficam fora da exigencia de sessao. O /api/saude protegido
  // foi bug real: o proprio DEPLOY.md manda dar curl nele para conferir se subiu,
  // e ele respondia 401 - sinal de servico no ar lido como servico quebrado.
  // Rotas que existem PARA quem ainda não tem sessão. A segunda etapa do login
  // é a mais fácil de esquecer: ela vem depois da senha e antes da sessão, e
  // exigir sessão nela torna o segundo fator impossível de completar.
  const PUBLICAS = new Set([
    '/api/login', '/api/login/mfa', '/api/saude', '/api/local', '/api/cadastrar',
    '/api/esqueci', '/api/acesso/ver', '/api/acesso/usar', '/api/convite/ver',
  ]);
  if (PUBLICAS.has(c.req.path)) return next();

  const sessao = await lerSessao(c.env.DB, c.req.header('Cookie') ?? null, c.env.SESSION_SECRET);
  if (!sessao) return c.json({ erro: 'não autenticado' }, 401);

  // Enquanto a troca de senha for obrigatória, a sessão só serve para trocá-la.
  // Antes disso `deve_trocar_senha` era só um aviso para a tela — e uma dica de
  // interface não é uma regra: bastava fechar o modal para usar tudo.
  const LIVRES_NA_TROCA = new Set(['/api/eu', '/api/trocar-senha', '/api/logout', '/api/mfa']);
  if (sessao.deveTrocarSenha && !LIVRES_NA_TROCA.has(c.req.path)) {
    return c.json({ erro: 'troque sua senha antes de continuar', deveTrocarSenha: true }, 403);
  }

  c.set('sessao', sessao);
  c.set(
    'repo',
    new Repo(
      c.env.DB,
      {
        sessao,
        ip: c.req.header('CF-Connecting-IP') ?? null,
        requestId: c.req.header('CF-Ray') ?? crypto.randomUUID(),
      } satisfies ContextoRequisicao,
      c.env.AUDIT_SEED,
    ),
  );
  return next();
});

/**
 * Violação de unicidade tem nome e dono — não é "erro interno".
 *
 * O banco recusa duplicata com uma mensagem que diz exatamente qual: "UNIQUE
 * constraint failed: empresas.tenant_id, empresas.cnpj". Deixar isso virar 500
 * genérico faz o operador ver "erro interno" ao cadastrar um cliente que já
 * existe — e procurar defeito no sistema em vez de olhar a lista.
 *
 * O mapa traduz as colunas para o que a pessoa reconhece. Constraint que não
 * estiver aqui ainda cai numa frase melhor que "erro interno".
 */
const NOMES_UNICOS: [RegExp, string][] = [
  [/empresas\.[^:]*cnpj/i, 'já existe uma empresa cadastrada com este CNPJ'],
  [/usuarios\.[^:]*email|idx_usuarios_email/i, 'já existe um usuário com este e-mail'],
  [/papeis\.[^:]*nome/i, 'já existe um papel com este nome'],
  [/notas\.[^:]*chave/i, 'esta nota já foi importada'],
  [/fornecedores\.[^:]*cnpj/i, 'este fornecedor já está cadastrado para esta empresa'],
];

function traduzirUnicidade(mensagem: string): string | null {
  if (!/UNIQUE constraint failed/i.test(mensagem)) return null;
  for (const [padrao, texto] of NOMES_UNICOS) if (padrao.test(mensagem)) return texto;
  return 'este registro já existe';
}

app.onError((err, c) => {
  const dupe = traduzirUnicidade(err.message ?? '');
  if (dupe) return c.json({ erro: dupe }, 409);

  // Defeito de configuração tem que aparecer como defeito, e não como
  // "senha inválida" — foi assim que o teto de iterações do PBKDF2 no runtime
  // da Cloudflare passou horas se disfarçando de credencial errada.
  if (err instanceof HashIncompativel) {
    console.error('hash incompatível com o runtime', err.message);
    return c.json({ erro: err.message }, 500);
  }
  if (err instanceof SemPermissao) return c.json({ erro: err.message }, 403);
  if (err instanceof ForaDoEscopo) return c.json({ erro: err.message }, 404);
  if (err instanceof ComplementoInvalido) return c.json({ erro: err.message }, 400);
  if (err instanceof ErroParserNFe) return c.json({ erro: err.message }, 422);
  if (err instanceof z.ZodError) return c.json({ erro: 'dados inválidos', detalhe: err.issues }, 400);
  console.error('erro não tratado', err);
  return c.json({ erro: 'erro interno' }, 500);
});

// ------------------------------------------------------------------ login

/* ------------------------------------------------------------------ limite por origem
 *
 * O bloqueio de 5 tentativas é POR CONTA: trava quem insiste numa conta, e não
 * faz nada contra quem tenta uma senha em cem contas — que é como ataque de
 * verdade funciona. Este limite é por ORIGEM e fecha o buraco.
 *
 * 20 falhas em 15 minutos vindas do mesmo IP. Escritório inteiro sai pelo mesmo
 * endereço, então o número precisa caber num dia ruim de gente distraída sem
 * caber numa varredura automatizada.
 */
/** Código de recuperação: hífen e caixa são enfeite; o valor é o miolo. */
const normalizarRecuperacao = (t: string) => (t ?? '').replace(/[\s-]/g, '').toUpperCase();

/** Confere a senha de quem está agindo. Poder que dá acesso à conta alheia não
 *  pode depender só de um cookie aberto numa máquina esquecida. */
async function reautenticar(db: D1Database, usuarioId: string, senha: string): Promise<boolean> {
  const eu = await db
    .prepare('SELECT senha_hash FROM usuarios WHERE id = ?')
    .bind(usuarioId)
    .first<{ senha_hash: string }>();
  return !!eu && (await conferirSenha(senha, eu.senha_hash));
}


const TETO_FALHAS_IP = 20;
const JANELA_MIN = 15;

/**
 * Origem ausente vira uma origem só, compartilhada — nunca "sem limite".
 *
 * `if (!ip) return false` era falha aberta: bastava o cabeçalho não chegar para
 * o teto deixar de existir. Um balde comum é pior para quem cair nele e
 * infinitamente melhor do que nenhum.
 */
const ORIGEM_DESCONHECIDA = '(sem-ip)';

async function origemBloqueada(db: D1Database, ipBruto: string | null): Promise<boolean> {
  const ip = ipBruto || ORIGEM_DESCONHECIDA;
  const desde = new Date(Date.now() - JANELA_MIN * 60_000).toISOString();
  const r = await db
    .prepare('SELECT COUNT(*) AS n FROM tentativas_login WHERE ip = ? AND quando > ? AND sucesso = 0')
    .bind(ip, desde)
    .first<{ n: number }>();
  return (r?.n ?? 0) >= TETO_FALHAS_IP;
}

async function registrarTentativa(db: D1Database, ipBruto: string | null, sucesso: boolean): Promise<void> {
  const ip = ipBruto || ORIGEM_DESCONHECIDA;
  const agora = new Date().toISOString();
  await db.batch([
    db.prepare('INSERT INTO tentativas_login (ip, quando, sucesso) VALUES (?,?,?)')
      .bind(ip, agora, sucesso ? 1 : 0),
    // Faxina oportunista: a tabela só serve para a janela de 15 minutos, e sem
    // isso ela cresce para sempre guardando IP — dado pessoal que não queremos.
    db.prepare("DELETE FROM tentativas_login WHERE quando < ?")
      .bind(new Date(Date.now() - 24 * 3600_000).toISOString()),
  ]);
}

/**
 * "Manter conectado neste computador" (15/10): 30 dias em vez de 12 horas. Desmarcado
 * por padrão. Pedido do Mateus: o acesso de leitura do Claude caía todo dia. Desativar o
 * usuário ou trocar a senha continua derrubando a sessão na hora.
 */
const DURACAO_LEMBRAR_H = 30 * 24;

/** Abre a sessão e devolve o cabeçalho do cookie. Um lugar só, usado por todos. */
async function abrirSessao(c: any, u: { id: string }, lembrar = false): Promise<void> {
  const horas = lembrar ? DURACAO_LEMBRAR_H : DURACAO_H;
  const sessaoId = crypto.randomUUID();
  const expira = new Date(Date.now() + horas * 3600_000).toISOString();
  await c.env.DB.batch([
    c.env.DB
      .prepare(
        `INSERT INTO sessoes (id, usuario_id, criada_em, expira_em, ip, user_agent, revogada)
         VALUES (?,?,?,?,?,?,0)`,
      )
      .bind(sessaoId, u.id, new Date().toISOString(), expira,
        c.req.header('CF-Connecting-IP') ?? null, c.req.header('User-Agent') ?? null),
    c.env.DB
      .prepare('UPDATE usuarios SET tentativas_falhas = 0, bloqueado_ate = NULL, ultimo_login = ? WHERE id = ?')
      .bind(new Date().toISOString(), u.id),
  ]);
  const valor = `${sessaoId}.${await assinar(sessaoId, c.env.SESSION_SECRET)}`;
  c.header(
    'Set-Cookie',
    `${COOKIE}=${encodeURIComponent(valor)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${horas * 3600}`,
  );
}

/** Hash do código do convite: quem lê o banco não usa convite de ninguém. */
async function hashConvite(codigo: string): Promise<string> {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codigo.trim().toUpperCase()));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

async function convitePorCodigo(
  db: D1Database, codigo: string,
): Promise<{ id: string; papel_id: string; empresas: string | null; papel: string; para: string | null } | null> {
  const c = await db
    .prepare(
      `SELECT c.id, c.papel_id, c.empresas, c.para, p.nome AS papel
         FROM convites c JOIN papeis p ON p.id = c.papel_id
        WHERE c.codigo_hash = ? AND c.revogado = 0 AND c.usos < c.usos_max AND c.expira_em > ?`,
    )
    .bind(await hashConvite(codigo), new Date().toISOString())
    .first<{ id: string; papel_id: string; empresas: string | null; papel: string; para: string | null }>();
  return c ?? null;
}

const CONVITE_INVALIDO = {
  erro: 'este link de cadastro venceu, já foi usado ou foi cancelado. Peça um novo a quem te mandou.',
};

/** A tela de cadastro confere o link assim que abre, antes de a pessoa preencher tudo. */
app.post('/api/convite/ver', async (c) => {
  const { codigo } = z.object({ codigo: z.string().min(4).max(80) }).parse(await c.req.json());
  const ip = c.req.header('CF-Connecting-IP') ?? null;
  if (await origemBloqueada(c.env.DB, ip)) {
    return c.json({ erro: 'muitas tentativas deste computador. Espere alguns minutos.' }, 429);
  }
  const conv = await convitePorCodigo(c.env.DB, codigo);
  if (!conv) {
    await registrarTentativa(c.env.DB, ip, false);
    return c.json(CONVITE_INVALIDO, 404);
  }
  return c.json({ papel: conv.papel });
});

/**
 * Cadastro público. A conta nasce PENDENTE: existe, tem senha, e não faz nada.
 *
 * Uma tela de criar conta é conveniência para o escritório — a pessoa se
 * cadastra sozinha e escolhe a própria senha, sem ninguém trocar senha
 * provisória por mensagem. O preço é uma porta pública, e ela é fechada em três
 * pontos: a conta nasce sem papel nenhum, o limite por origem vale aqui igual ao
 * login, e a resposta é a mesma para e-mail novo e e-mail que já existe.
 *
 * Esse último ponto é o que evita transformar o cadastro num descobridor de
 * usuários: sem ele, tentar "fulano@alfacontabil.net" e receber "já existe"
 * entrega a lista do escritório para quem quiser montá-la.
 */
app.post('/api/cadastrar', async (c) => {
  const { email, nome, senha, convite } = z
    .object({
      email: z.string().email(),
      nome: z.string().min(2).max(80),
      senha: z.string().min(1),
      convite: z.string().optional(),
    })
    .parse(await c.req.json());

  const ip = c.req.header('CF-Connecting-IP') ?? null;
  if (await origemBloqueada(c.env.DB, ip)) {
    return c.json({ erro: 'muitas tentativas deste computador. Espere alguns minutos.' }, 429);
  }

  const forca = avaliarSenha(senha, email);
  if (!forca.ok) return c.json({ erro: forca.problemas.join('; ') }, 400);

  // Resposta única, dita antes de olhar o banco, para o tempo também não denunciar.
  const resposta = {
    ok: true,
    mensagem: 'Pedido registrado. Um administrador precisa liberar seu acesso — '
      + 'avise alguém do escritório. Você receberá o mesmo aviso se já tiver conta aqui.',
  };

  // Com convite válido, a conta já nasce liberada e com o papel do convite.
  // É o que tira o trabalho de aprovar: quem recebeu o link entra e trabalha.
  // O convite é conferido ANTES de olhar se o e-mail existe (23/10): com convite
  // errado a resposta é "convite inválido" exista o e-mail ou não.
  const conv = convite ? await convitePorCodigo(c.env.DB, convite) : null;

  if (convite && !conv) {
    // Convite errado NÃO cria conta pendente em silêncio: quem digitou um código
    // acha que vai entrar direto, e descobriria só depois que ficou esperando.
    return c.json({ erro: 'convite inválido, expirado ou já usado' }, 400);
  }

  const jaExiste = await c.env.DB
    .prepare('SELECT id FROM usuarios WHERE lower(email) = ?')
    .bind(email.toLowerCase())
    .first();

  if (jaExiste && conv) {
    // 23/10 (Amanda): a Taís criou o usuário e depois mandou um convite; a Amanda usou
    // o convite com o mesmo e-mail e ouviu "precisa liberar" — sem nada para liberar.
    // Quem tem convite válido é alguém que o escritório chamou: pode saber que a conta
    // já existe e o que fazer. O convite não é gasto.
    await registrarTentativa(c.env.DB, ip, false);
    return c.json({
      erro: 'este e-mail já tem conta aqui. Entre com a sua senha. Se não sabe qual é, peça '
        + 'a quem te convidou um link de acesso (tela Usuários, botão "Link de acesso").',
      jaTemConta: true,
    }, 409);
  }

  if (jaExiste) {
    // Custo constante: sem isto, "já existe" volta instantâneo e "novo" demora
    // o PBKDF2 — e a diferença de tempo diz o que a mensagem se recusa a dizer.
    await gerarHashSenha(senha);
    await registrarTentativa(c.env.DB, ip, false);
    return c.json(resposta);
  }

  const agora = new Date().toISOString();
  const id = crypto.randomUUID();

  const escritas = [
    c.env.DB
      .prepare(
        `INSERT INTO usuarios (id, tenant_id, email, nome, senha_hash, ativo, pendente,
           deve_trocar_senha, criado_em, solicitado_em, aprovado_em, convite_id)
         VALUES (?,?,?,?,?,?,?,0,?,?,?,?)`,
      )
      .bind(id, 'alfa', email.toLowerCase(), nome, await gerarHashSenha(senha),
        conv ? 1 : 0, conv ? 0 : 1, agora, agora, conv ? agora : null, conv?.id ?? null),
  ];
  if (conv) {
    escritas.push(
      c.env.DB.prepare('INSERT INTO usuario_papeis (usuario_id, papel_id) VALUES (?,?)')
        .bind(id, conv.papel_id),
      // Incremento condicional: dois cliques simultâneos no mesmo link não podem
      // gastar o mesmo uso duas vezes.
      c.env.DB.prepare('UPDATE convites SET usos = usos + 1, usado_por = ? WHERE id = ? AND usos < usos_max')
        .bind(id, conv.id),
    );
    // 23/10: o link já leva as empresas que a gestora marcou. Só entram as que existem
    // (empresa apagada depois de gerar o link fica de fora, sem erro).
    let empresas: string[] = [];
    try { empresas = JSON.parse(conv.empresas ?? '[]'); } catch { empresas = []; }
    for (const e of empresas) {
      escritas.push(
        c.env.DB
          .prepare(
            `INSERT INTO usuario_empresas (usuario_id, empresa_id)
             SELECT ?, id FROM empresas WHERE id = ? AND tenant_id = 'alfa'`,
          )
          .bind(id, e),
      );
    }
  }
  await c.env.DB.batch(escritas);

  await registrarTentativa(c.env.DB, ip, !!conv);
  if (conv) {
    return c.json({
      ok: true,
      liberado: true,
      mensagem: 'Conta criada e liberada. Pode entrar com o e-mail e a senha que você escolheu.',
    });
  }
  return c.json(resposta);
});

/**
 * "Esqueci minha senha": registra o pedido para um administrador atender.
 *
 * O caminho clássico manda um link com token para o e-mail. Não temos serviço de
 * envio, e montar um agora seria acrescentar um serviço externo, uma chave a mais
 * para vazar e um domínio a configurar — num escritório onde todo mundo se fala.
 *
 * Aqui o pedido aparece na tela de usuários e o administrador entrega a senha
 * provisória. Menos automático e, por enquanto, mais seguro: não existe link de
 * redefinição circulando por caixa de entrada nenhuma.
 *
 * A resposta é sempre a mesma, exista o e-mail ou não. Um "não encontramos esse
 * e-mail" seria um verificador de contas com convite na tela de login.
 */
app.post('/api/esqueci', async (c) => {
  const { email } = z.object({ email: z.string().email() }).parse(await c.req.json());
  const ip = c.req.header('CF-Connecting-IP') ?? null;
  if (await origemBloqueada(c.env.DB, ip)) {
    return c.json({ erro: 'muitas tentativas deste computador. Espere alguns minutos.' }, 429);
  }

  await c.env.DB
    .prepare(
      `UPDATE usuarios SET senha_solicitada_em = ?
        WHERE lower(email) = ? AND ativo = 1 AND pendente = 0`,
    )
    .bind(new Date().toISOString(), email.toLowerCase())
    .run();

  await registrarTentativa(c.env.DB, ip, false);
  return c.json({
    ok: true,
    mensagem: 'Pedido registrado. Fale com um administrador do escritório: ele gera um link '
      + 'para você criar uma senha nova. Se este e-mail não tiver conta aqui, nada acontece.',
  });
});

/* ------------------------------------------------------------------ link de acesso
 * 23/10. Criar usuário e "Link de acesso" (na lista de usuários) geram um link de uso
 * único: quem administra manda pelo WhatsApp, a pessoa abre, cria a senha dela e entra.
 * Substitui a senha provisória passando de mão em mão; o sistema continua sem e-mail.
 * O código fica só como hash, vale 7 dias e uma vez; gerar outro revoga os anteriores.
 */
const LINK_DIAS = 7;
const LINK_INVALIDO = {
  erro: 'este link venceu ou já foi usado. Peça um novo a quem te cadastrou.',
};

function codigoDeLink(): string {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return [...crypto.getRandomValues(new Uint8Array(24))].map((b) => A[b % A.length]).join('');
}

async function criarLinkAcesso(
  db: D1Database, tenantId: string, usuarioId: string, motivo: 'primeiro' | 'senha',
  criadoPor: string | null,
): Promise<{ codigo: string; expiraEm: string; motivo: string }> {
  const codigo = codigoDeLink();
  const agora = new Date();
  const expiraEm = new Date(agora.getTime() + LINK_DIAS * 86_400_000).toISOString();
  await db.batch([
    db.prepare(
      `UPDATE links_acesso SET revogado_em = ?
        WHERE usuario_id = ? AND usado_em IS NULL AND revogado_em IS NULL`,
    ).bind(agora.toISOString(), usuarioId),
    db.prepare(
      `INSERT INTO links_acesso (id, tenant_id, usuario_id, codigo_hash, motivo, criado_por,
         criado_em, expira_em) VALUES (?,?,?,?,?,?,?,?)`,
    ).bind(crypto.randomUUID(), tenantId, usuarioId, await hashConvite(codigo), motivo,
      criadoPor, agora.toISOString(), expiraEm),
  ]);
  return { codigo, expiraEm, motivo };
}

async function linkValido(db: D1Database, codigo: string) {
  return db
    .prepare(
      `SELECT l.id, l.usuario_id, l.motivo, l.expira_em, u.email, u.nome, u.tenant_id
         FROM links_acesso l JOIN usuarios u ON u.id = l.usuario_id
        WHERE l.codigo_hash = ? AND l.usado_em IS NULL AND l.revogado_em IS NULL
          AND l.expira_em > ? AND u.ativo = 1 AND u.pendente = 0`,
    )
    .bind(await hashConvite(codigo), new Date().toISOString())
    .first<{ id: string; usuario_id: string; motivo: string; expira_em: string;
      email: string; nome: string; tenant_id: string }>();
}

/** A tela do link pergunta de quem é antes de pedir a senha: "Olá, Amanda". */
app.post('/api/acesso/ver', async (c) => {
  const { codigo } = z.object({ codigo: z.string().min(10).max(80) }).parse(await c.req.json());
  const ip = c.req.header('CF-Connecting-IP') ?? null;
  if (await origemBloqueada(c.env.DB, ip)) {
    return c.json({ erro: 'muitas tentativas deste computador. Espere alguns minutos.' }, 429);
  }
  const l = await linkValido(c.env.DB, codigo);
  if (!l) {
    await registrarTentativa(c.env.DB, ip, false);
    return c.json(LINK_INVALIDO, 404);
  }
  return c.json({ nome: l.nome, email: l.email, motivo: l.motivo, expiraEm: l.expira_em });
});

/** A pessoa cria a senha dela. Depois a tela entra pelo login normal (que pede o 2º fator, se houver). */
app.post('/api/acesso/usar', async (c) => {
  const { codigo, senha } = z
    .object({ codigo: z.string().min(10).max(80), senha: z.string().min(1) })
    .parse(await c.req.json());
  const ip = c.req.header('CF-Connecting-IP') ?? null;
  if (await origemBloqueada(c.env.DB, ip)) {
    return c.json({ erro: 'muitas tentativas deste computador. Espere alguns minutos.' }, 429);
  }
  const l = await linkValido(c.env.DB, codigo);
  if (!l) {
    await registrarTentativa(c.env.DB, ip, false);
    return c.json(LINK_INVALIDO, 404);
  }
  const forca = avaliarSenha(senha, l.email);
  if (!forca.ok) return c.json({ erro: forca.problemas.join('; ') }, 400);

  const hash = await gerarHashSenha(senha);
  const agora = new Date().toISOString();
  // Uso único de verdade: dois cliques ao mesmo tempo, só um marca o link.
  const marca = await c.env.DB
    .prepare('UPDATE links_acesso SET usado_em = ? WHERE id = ? AND usado_em IS NULL AND revogado_em IS NULL')
    .bind(agora, l.id)
    .run();
  if (!marca.meta.changes) return c.json(LINK_INVALIDO, 404);

  await c.env.DB.batch([
    c.env.DB
      .prepare(
        `UPDATE usuarios SET senha_hash = ?, deve_trocar_senha = 0, aguardando_senha = 0,
           tentativas_falhas = 0, bloqueado_ate = NULL, senha_solicitada_em = NULL
         WHERE id = ?`,
      )
      .bind(hash, l.usuario_id),
    c.env.DB.prepare('UPDATE sessoes SET revogada = 1 WHERE usuario_id = ?').bind(l.usuario_id),
    c.env.DB
      .prepare(
        `UPDATE links_acesso SET revogado_em = ?
          WHERE usuario_id = ? AND usado_em IS NULL AND revogado_em IS NULL`,
      )
      .bind(agora, l.usuario_id),
  ]);

  await new Auditoria(c.env.DB, c.env.AUDIT_SEED).registrar({
    tenantId: l.tenant_id, usuarioId: l.usuario_id, usuarioEmail: l.email,
    acao: 'alterar', entidade: 'usuario', entidadeId: l.usuario_id,
    campo: 'senha', valorAntes: null, valorDepois: `criada pelo link (${l.motivo})`,
    origem: 'manual', ip, requestId: c.req.header('CF-Ray') ?? null,
  });
  return c.json({ ok: true, email: l.email });
});

app.post('/api/login', async (c) => {
  const { email, senha, lembrar } = z
    .object({ email: z.string().email(), senha: z.string().min(1), lembrar: z.boolean().optional() })
    .parse(await c.req.json());

  const ip = c.req.header('CF-Connecting-IP') ?? null;
  if (await origemBloqueada(c.env.DB, ip)) {
    return c.json({
      erro: 'muitas tentativas deste computador. Espere alguns minutos.',
    }, 429);
  }

  // Busca SEM filtrar por `ativo`: conta pendente tem ativo = 0, e filtrar aqui
  // fazia ela cair no caminho de "e-mail não existe" — a pessoa recebia
  // "senha inválida" com a senha certa, e ia procurar o problema na senha.
  // Os três casos são separados abaixo, depois de a senha conferir.
  const u = await c.env.DB
    .prepare('SELECT * FROM usuarios WHERE email = ?')
    .bind(email.toLowerCase())
    .first<any>();

  // Resposta idêntica para e-mail que existe e que não existe: não entregamos
  // a lista de usuários do escritório para quem estiver testando de fora.
  const generico = { erro: 'e-mail ou senha inválidos' };

  if (!u) {
    await conferirSenha(senha, HASH_INEXISTENTE); // custo constante, mesmas iterações
    await registrarTentativa(c.env.DB, ip, false);
    return c.json(generico, 401);
  }

  if (u.bloqueado_ate && new Date(u.bloqueado_ate) > new Date()) {
    // Resposta genérica, e não "conta bloqueada": a mensagem específica dizia a
    // quem sondasse que aquele e-mail EXISTE. Cinco tentativas por endereço
    // reconstruíam a lista de usuários do escritório. O custo em PBKDF2 também
    // é pago aqui, senão a resposta instantânea vira o mesmo oráculo pelo tempo.
    await conferirSenha(senha, HASH_INEXISTENTE);
    await registrarTentativa(c.env.DB, ip, false);
    return c.json(generico, 401);
  }

  if (!(await conferirSenha(senha, u.senha_hash))) {
    const falhas = (u.tentativas_falhas ?? 0) + 1;
    const bloqueio = falhas >= 5 ? new Date(Date.now() + 15 * 60_000).toISOString() : null;
    await c.env.DB
      .prepare('UPDATE usuarios SET tentativas_falhas = ?, bloqueado_ate = ? WHERE id = ?')
      .bind(falhas, bloqueio, u.id)
      .run();
    await registrarTentativa(c.env.DB, ip, false);
    return c.json(generico, 401);
  }

  // Conta pendente: só dizemos isso DEPOIS de a senha conferir. Quem acertou a
  // senha é dono da conta e merece saber por que não entra; quem não acertou
  // recebeu a resposta genérica lá em cima e não descobriu nada.
  if (u.pendente === 1) {
    await registrarTentativa(c.env.DB, ip, false);
    return c.json({
      erro: 'sua conta ainda não foi liberada. Peça a um administrador do escritório.',
      pendente: true,
    }, 403);
  }

  // Conta desativada é diferente de pendente: alguém teve acesso e o perdeu.
  // Aqui a resposta volta a ser a genérica — quem foi desligado não precisa de
  // confirmação de que a conta continua existindo, e quem tenta a senha de um
  // ex-funcionário não descobre que ela ainda é válida.
  if (u.ativo !== 1) {
    await registrarTentativa(c.env.DB, ip, false);
    return c.json(generico, 401);
  }

  // Senha certa. Se houver segundo fator, a sessão AINDA NÃO nasce: nasce um
  // desafio de curta duração. Emitir a sessão aqui e "pedir o código depois"
  // seria teatro — o cookie já estaria valendo.
  const mfa = await c.env.DB
    .prepare('SELECT segredo, ativo FROM usuario_mfa WHERE usuario_id = ? AND ativo = 1')
    .bind(u.id)
    .first<{ segredo: string }>();

  if (mfa) {
    const desafio = crypto.randomUUID();
    await c.env.DB
      .prepare(
        `INSERT INTO desafios_mfa (id, usuario_id, expira_em, usado, ip, criado_em)
         VALUES (?,?,?,0,?,?)`,
      )
      .bind(desafio, u.id, new Date(Date.now() + 5 * 60_000).toISOString(),
        ip, new Date().toISOString())
      .run();
    // Emitir desafio NÃO é entrar. Marcar como sucesso zerava o limite por
    // origem para quem já tem a senha — que é exatamente quem sobrou para
    // atacar os seis dígitos.
    await registrarTentativa(c.env.DB, ip, false);
    return c.json({ ok: true, mfaRequerido: true, desafio });
  }

  await abrirSessao(c, u, lembrar === true);
  await registrarTentativa(c.env.DB, ip, true);
  return c.json({ ok: true, nome: u.nome, deveTrocarSenha: u.deve_trocar_senha === 1 });
});

/**
 * Segunda etapa: o código do aplicativo, ou um código de recuperação.
 *
 * O desafio vale 5 minutos e uma vez só. Sem ele não há como chegar aqui, então
 * quem roubou só o código de seis dígitos não entra — precisa da senha também.
 */
app.post('/api/login/mfa', async (c) => {
  const { desafio, codigo, lembrar } = z
    .object({ desafio: z.string().uuid(), codigo: z.string().min(1), lembrar: z.boolean().optional() })
    .parse(await c.req.json());

  const ip = c.req.header('CF-Connecting-IP') ?? null;
  if (await origemBloqueada(c.env.DB, ip)) {
    return c.json({ erro: 'muitas tentativas deste computador. Espere alguns minutos.' }, 429);
  }

  const d = await c.env.DB
    .prepare('SELECT * FROM desafios_mfa WHERE id = ? AND usado = 0')
    .bind(desafio)
    .first<any>();
  if (!d || new Date(d.expira_em) < new Date()) {
    return c.json({ erro: 'esta tentativa de entrada expirou. Comece de novo.', expirado: true }, 401);
  }

  // Seis dígitos são um milhão de combinações; cinco minutos de tentativas sem
  // conta nenhuma mordem um pedaço perigoso disso. O incremento é condicional
  // para não depender de ler-e-depois-gravar sob concorrência.
  const inc = await c.env.DB
    .prepare('UPDATE desafios_mfa SET tentativas = tentativas + 1 WHERE id = ? AND tentativas < 5')
    .bind(desafio)
    .run();
  if (!inc.meta.changes) {
    await c.env.DB.prepare('UPDATE desafios_mfa SET usado = 1 WHERE id = ?').bind(desafio).run();
    await registrarTentativa(c.env.DB, ip, false);
    return c.json({ erro: 'tentativas demais. Comece de novo.', expirado: true }, 401);
  }

  const u = await c.env.DB
    .prepare('SELECT id, nome, deve_trocar_senha FROM usuarios WHERE id = ? AND ativo = 1')
    .bind(d.usuario_id)
    .first<any>();
  if (!u) return c.json({ erro: 'usuário indisponível' }, 401);

  const mfa = await c.env.DB
    .prepare('SELECT segredo, ultimo_contador FROM usuario_mfa WHERE usuario_id = ? AND ativo = 1')
    .bind(u.id)
    .first<{ segredo: string; ultimo_contador: number | null }>();
  if (!mfa) return c.json({ erro: 'segundo fator não configurado' }, 400);

  const contador = await conferirTotp(mfa.segredo, codigo);

  if (contador !== null) {
    // Mesmo código, duas vezes, não. Quem espiou a tela por cima do ombro tem
    // 30 segundos de janela; sem esta trava, tem 30 segundos de conta.
    // Escrita condicional, não "ler, comparar, gravar": duas requisições
    // paralelas com o mesmo código liam o mesmo valor antigo e as duas entravam.
    // Aqui só uma consegue avançar o contador, e quem não conseguir é recusado.
    const avancou = await c.env.DB
      .prepare(
        `UPDATE usuario_mfa SET ultimo_contador = ?
          WHERE usuario_id = ? AND (ultimo_contador IS NULL OR ultimo_contador < ?)`,
      )
      .bind(contador, u.id, contador).run();
    if (!avancou.meta.changes) {
      await registrarTentativa(c.env.DB, ip, false);
      return c.json({ erro: 'este código já foi usado. Espere o próximo.' }, 401);
    }
  } else {
    // Não é código do aplicativo. Pode ser um de recuperação — celular perdido
    // não pode significar conta perdida.
    const candidatos = await c.env.DB
      .prepare('SELECT id, codigo_hash FROM mfa_recuperacao WHERE usuario_id = ? AND usado_em IS NULL')
      .bind(u.id)
      .all<{ id: string; codigo_hash: string }>();

    let usado: string | null = null;
    const limpo = normalizarRecuperacao(codigo);
    for (const cand of candidatos.results) {
      if (await conferirSenha(limpo, cand.codigo_hash)) { usado = cand.id; break; }
    }
    if (!usado) {
      await registrarTentativa(c.env.DB, ip, false);
      return c.json({ erro: 'código inválido' }, 401);
    }
    // Também condicional: dois POSTs simultâneos com o mesmo código encontravam
    // `usado_em IS NULL` e ambos entravam.
    const gastou = await c.env.DB
      .prepare('UPDATE mfa_recuperacao SET usado_em = ? WHERE id = ? AND usado_em IS NULL')
      .bind(new Date().toISOString(), usado).run();
    if (!gastou.meta.changes) {
      await registrarTentativa(c.env.DB, ip, false);
      return c.json({ erro: 'código inválido' }, 401);
    }
  }

  await c.env.DB.prepare('UPDATE desafios_mfa SET usado = 1 WHERE id = ?').bind(desafio).run();
  await abrirSessao(c, u, lembrar === true);
  await registrarTentativa(c.env.DB, ip, true);
  return c.json({ ok: true, nome: u.nome, deveTrocarSenha: u.deve_trocar_senha === 1 });
});

/**
 * Troca de senha pelo próprio usuário.
 *
 * Faltava, e a falta apareceu do pior jeito: no primeiro acesso em produção a
 * senha do admin tinha sido digitada às cegas, sem confirmação, e a única saída
 * era um script na máquina de quem publicou. Um sistema que várias pessoas vão
 * usar não pode depender disso.
 *
 * Três decisões:
 *  - exige a senha ATUAL. Sem isso, uma sessão roubada vira conta roubada.
 *  - revoga todas as sessões e abre uma nova para quem trocou. Trocar senha é o
 *    que se faz quando se desconfia de alguém dentro da conta; deixar as outras
 *    sessões de pé anularia o gesto.
 *  - fica na trilha de auditoria — sem o valor, claro, só o fato.
 */
app.post('/api/trocar-senha', async (c) => {
  const sessao = c.get('sessao');
  const { senhaAtual, senhaNova } = z
    .object({ senhaAtual: z.string().min(1), senhaNova: z.string().min(1) })
    .parse(await c.req.json());

  const u = await c.env.DB
    .prepare('SELECT id, senha_hash FROM usuarios WHERE id = ? AND ativo = 1')
    .bind(sessao.usuarioId)
    .first<{ id: string; senha_hash: string }>();
  if (!u) return c.json({ erro: 'usuário não encontrado' }, 404);

  if (!(await conferirSenha(senhaAtual, u.senha_hash))) {
    return c.json({ erro: 'a senha atual não confere' }, 400);
  }
  if (senhaNova === senhaAtual) {
    return c.json({ erro: 'a senha nova é igual à atual' }, 400);
  }

  const forca = avaliarSenha(senhaNova, sessao.email);
  if (!forca.ok) return c.json({ erro: forca.problemas.join('; ') }, 400);

  const agora = new Date().toISOString();
  const sessaoId = crypto.randomUUID();
  const expira = new Date(Date.now() + DURACAO_H * 3600_000).toISOString();

  await c.env.DB.batch([
    c.env.DB
      .prepare('UPDATE usuarios SET senha_hash = ?, deve_trocar_senha = 0, tentativas_falhas = 0, bloqueado_ate = NULL WHERE id = ?')
      .bind(await gerarHashSenha(senhaNova), u.id),
    // Todas as sessões caem, inclusive a de quem está trocando...
    c.env.DB.prepare('UPDATE sessoes SET revogada = 1 WHERE usuario_id = ?').bind(u.id),
    // ...e uma nova nasce aqui, para quem trocou não ser expulso da própria tela.
    c.env.DB
      .prepare(
        `INSERT INTO sessoes (id, usuario_id, criada_em, expira_em, ip, user_agent, revogada)
         VALUES (?,?,?,?,?,?,0)`,
      )
      .bind(sessaoId, u.id, agora, expira,
        c.req.header('CF-Connecting-IP') ?? null, c.req.header('User-Agent') ?? null),
  ]);

  await new Auditoria(c.env.DB, c.env.AUDIT_SEED).registrar({
    tenantId: sessao.tenantId,
    usuarioId: sessao.usuarioId,
    usuarioEmail: sessao.email,
    acao: 'alterar',
    entidade: 'usuario',
    entidadeId: u.id,
    campo: 'senha',
    // Nem o valor antigo nem o novo entram na trilha. O que importa é o fato.
    valorAntes: null,
    valorDepois: null,
    origem: 'manual',
    ip: c.req.header('CF-Connecting-IP') ?? null,
    requestId: c.req.header('CF-Ray') ?? null,
  });

  const valor = `${sessaoId}.${await assinar(sessaoId, c.env.SESSION_SECRET)}`;
  c.header(
    'Set-Cookie',
    `${COOKIE}=${encodeURIComponent(valor)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${DURACAO_H * 3600}`,
  );
  return c.json({ ok: true, sessoesEncerradas: true });
});

/* ------------------------------------------------------------------ segundo fator
 *
 * Três rotas, todas autenticadas: ver o estado, ligar, desligar. Ligar tem dois
 * passos de propósito — gerar o segredo e CONFIRMAR com um código de verdade.
 * Sem a confirmação, um erro na leitura do QR só apareceria no próximo login,
 * com a pessoa já trancada para fora.
 */
app.get('/api/mfa', async (c) => {
  const s = c.get('sessao');
  const m = await c.env.DB
    .prepare('SELECT ativo, confirmado_em FROM usuario_mfa WHERE usuario_id = ?')
    .bind(s.usuarioId)
    .first<{ ativo: number; confirmado_em: string | null }>();
  const rec = await c.env.DB
    .prepare('SELECT COUNT(*) AS n FROM mfa_recuperacao WHERE usuario_id = ? AND usado_em IS NULL')
    .bind(s.usuarioId)
    .first<{ n: number }>();
  return c.json({
    ativo: m?.ativo === 1,
    confirmadoEm: m?.confirmado_em ?? null,
    codigosRestantes: rec?.n ?? 0,
  });
});

app.post('/api/mfa/iniciar', async (c) => {
  const s = c.get('sessao');
  const jaAtivo = await c.env.DB
    .prepare('SELECT ativo FROM usuario_mfa WHERE usuario_id = ? AND ativo = 1')
    .bind(s.usuarioId).first();
  if (jaAtivo) return c.json({ erro: 'o segundo fator já está ligado' }, 400);

  const segredo = gerarSegredo();
  await c.env.DB
    .prepare(
      `INSERT INTO usuario_mfa (usuario_id, segredo, ativo, criado_em) VALUES (?,?,0,?)
       ON CONFLICT(usuario_id) DO UPDATE SET segredo = excluded.segredo, ativo = 0,
         ultimo_contador = NULL, confirmado_em = NULL`,
    )
    .bind(s.usuarioId, segredo, new Date().toISOString())
    .run();

  return c.json({
    segredo,
    segredoLegivel: segredoLegivel(segredo),
    uri: uriDeProvisionamento(segredo, s.email),
  });
});

app.post('/api/mfa/confirmar', async (c) => {
  const s = c.get('sessao');
  const { codigo } = z.object({ codigo: z.string().min(1) }).parse(await c.req.json());

  // `ativo = 0` é a trava que faltava, e a falta era grave: com o MFA JÁ ligado,
  // quem tivesse a sessão e um único código de seis dígitos — o mesmo que a
  // vítima acabou de digitar no login, dentro da janela de 60s — chamava esta
  // rota direto e recebia oito códigos de recuperação novos. Bypass permanente
  // do segundo fator, e de quebra os códigos que a pessoa guardou eram apagados.
  const m = await c.env.DB
    .prepare('SELECT segredo FROM usuario_mfa WHERE usuario_id = ? AND ativo = 0')
    .bind(s.usuarioId).first<{ segredo: string }>();
  if (!m) {
    return c.json({
      erro: 'não há ativação pendente. Para gerar códigos novos, desligue e ligue de novo.',
    }, 400);
  }

  const contador = await conferirTotp(m.segredo, codigo);
  if (contador === null) {
    return c.json({
      erro: 'código não confere. Confira se o relógio do celular está certo.',
    }, 400);
  }

  // Códigos de recuperação: a saída para celular perdido. Aparecem UMA vez.
  // Sem 0/O e 1/I no alfabeto: quem copia à mão confunde, e o preço do engano é
  // ficar trancado para fora justamente no dia em que precisou do código.
  const ALFABETO_REC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  // A MESMA normalização dos dois lados. O hífen existe só para leitura humana;
  // guardar o hash com ele e conferir sem ele fazia todo código de recuperação
  // ser recusado — e isso só apareceria no dia em que alguém perdesse o celular.
  const codigos = Array.from({ length: 8 }, () => {
    const b = crypto.getRandomValues(new Uint8Array(10));
    const t = [...b].map((x) => ALFABETO_REC[x % ALFABETO_REC.length]).join('');
    return `${t.slice(0, 5)}-${t.slice(5)}`;   // 10 caracteres, ~50 bits
  });

  const agora = new Date().toISOString();
  const linhas = [];
  for (const cod of codigos) {
    linhas.push(
      c.env.DB
        .prepare('INSERT INTO mfa_recuperacao (id, usuario_id, codigo_hash, criado_em) VALUES (?,?,?,?)')
        .bind(crypto.randomUUID(), s.usuarioId, await gerarHashSenha(normalizarRecuperacao(cod)), agora),
    );
  }
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM mfa_recuperacao WHERE usuario_id = ?').bind(s.usuarioId),
    c.env.DB
      .prepare('UPDATE usuario_mfa SET ativo = 1, confirmado_em = ?, ultimo_contador = ? WHERE usuario_id = ?')
      .bind(agora, contador, s.usuarioId),
    ...linhas,
  ]);

  await new Auditoria(c.env.DB, c.env.AUDIT_SEED).registrar({
    tenantId: s.tenantId, usuarioId: s.usuarioId, usuarioEmail: s.email,
    acao: 'alterar', entidade: 'usuario', entidadeId: s.usuarioId,
    campo: 'mfa', valorAntes: 'desligado', valorDepois: 'ligado',
    origem: 'manual', ip: c.req.header('CF-Connecting-IP') ?? null,
    requestId: c.req.header('CF-Ray') ?? null,
  });

  return c.json({ ok: true, codigosRecuperacao: codigos });
});

app.post('/api/mfa/desativar', async (c) => {
  const s = c.get('sessao');
  const { senha, codigo } = z
    .object({ senha: z.string().min(1), codigo: z.string().min(1) })
    .parse(await c.req.json());

  // Senha E código: desligar a proteção exige provar as duas coisas que ela
  // protege. Uma sessão esquecida aberta num computador não basta.
  const u = await c.env.DB
    .prepare('SELECT senha_hash FROM usuarios WHERE id = ?')
    .bind(s.usuarioId).first<{ senha_hash: string }>();
  if (!u || !(await conferirSenha(senha, u.senha_hash))) {
    return c.json({ erro: 'a senha não confere' }, 400);
  }
  const m = await c.env.DB
    .prepare('SELECT segredo, ultimo_contador FROM usuario_mfa WHERE usuario_id = ? AND ativo = 1')
    .bind(s.usuarioId).first<{ segredo: string; ultimo_contador: number | null }>();
  if (!m) return c.json({ erro: 'o segundo fator não está ligado' }, 400);
  const cont = await conferirTotp(m.segredo, codigo);
  if (cont === null) return c.json({ erro: 'código não confere' }, 400);
  // O mesmo código não pode entrar E desligar a proteção. Sem esta condição,
  // o código gasto no login servia para desativar o segundo fator em seguida.
  const avancou = await c.env.DB
    .prepare(
      `UPDATE usuario_mfa SET ultimo_contador = ?
        WHERE usuario_id = ? AND (ultimo_contador IS NULL OR ultimo_contador < ?)`,
    )
    .bind(cont, s.usuarioId, cont).run();
  if (!avancou.meta.changes) {
    return c.json({ erro: 'este código já foi usado. Espere o próximo.' }, 400);
  }

  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM usuario_mfa WHERE usuario_id = ?').bind(s.usuarioId),
    c.env.DB.prepare('DELETE FROM mfa_recuperacao WHERE usuario_id = ?').bind(s.usuarioId),
  ]);

  await new Auditoria(c.env.DB, c.env.AUDIT_SEED).registrar({
    tenantId: s.tenantId, usuarioId: s.usuarioId, usuarioEmail: s.email,
    acao: 'alterar', entidade: 'usuario', entidadeId: s.usuarioId,
    campo: 'mfa', valorAntes: 'ligado', valorDepois: 'desligado',
    origem: 'manual', ip: c.req.header('CF-Connecting-IP') ?? null,
    requestId: c.req.header('CF-Ray') ?? null,
  });
  return c.json({ ok: true });
});

/**
 * O administrador redefine a senha de outra pessoa.
 *
 * Sem isto, quem esquece a senha depende de alguém rodar script na máquina de
 * quem publicou — que foi exatamente o buraco que apareceu no primeiro acesso
 * em produção. Não é "recuperação por e-mail" (isso exige serviço de envio, que
 * ainda não temos); é o caminho que um escritório usa de verdade: a pessoa fala
 * com o administrador.
 *
 * Consequências deliberadas: todas as sessões da pessoa caem, ela é obrigada a
 * trocar a senha no próximo login, e o ato fica na trilha com o nome de quem fez.
 */
/* ------------------------------------------------------------------ administração
 *
 * O admin cria a conta, escolhe o papel, recorta as empresas e, se precisar,
 * marca exceções para aquela pessoa. Não existe cadastro público: ninguém entra
 * sem passar por alguém — e não há porta aberta para atacar.
 */

/** O catálogo, agrupado, para a tela montar as caixinhas. */
app.get('/api/permissoes', async (c) => {
  const s = c.get('sessao');
  exigirAlguma(s, ['usuarios.visualizar', 'papeis.gerenciar']);
  const grupos: Record<string, { chave: string; descricao: string; podeConceder: boolean }[]> = {};
  const minhas = new Set(permissoesQuePodeConceder(s));
  for (const chave of TODAS_PERMISSOES) {
    const info = PERMISSOES[chave];
    (grupos[info.grupo] ??= []).push({
      chave,
      descricao: info.descricao,
      // Quem não tem a permissão não pode dá-la a ninguém — nem a si mesmo.
      podeConceder: minhas.has(chave),
    });
  }
  return c.json(grupos);
});

app.get('/api/papeis', async (c) => {
  const s = c.get('sessao');
  exigirAlguma(s, ['usuarios.visualizar', 'papeis.gerenciar']);
  const { results } = await c.env.DB
    .prepare(
      `SELECT p.id, p.nome, p.descricao, p.sistema,
              (SELECT COUNT(*) FROM papel_permissoes pp WHERE pp.papel_id = p.id) AS n_permissoes,
              (SELECT COUNT(*) FROM usuario_papeis up WHERE up.papel_id = p.id)   AS n_usuarios
         FROM papeis p WHERE p.tenant_id = ? ORDER BY p.sistema DESC, p.nome`,
    )
    .bind(s.tenantId)
    .all<any>();

  const { results: perms } = await c.env.DB
    .prepare(
      `SELECT pp.papel_id, pp.permissao FROM papel_permissoes pp
         JOIN papeis p ON p.id = pp.papel_id WHERE p.tenant_id = ?`,
    )
    .bind(s.tenantId)
    .all<{ papel_id: string; permissao: string }>();

  return c.json(results.map((p) => ({
    ...p,
    sistema: p.sistema === 1,
    permissoes: perms.filter((x) => x.papel_id === p.id).map((x) => x.permissao),
  })));
});

/** Cria ou atualiza um papel. O corpo traz a lista completa de permissões. */
async function gravarPapel(c: any, id: string | null): Promise<Response> {
  const db: D1Database = c.env.DB;
  const s = c.get('sessao');
  exigir(s, 'papeis.gerenciar');
  const corpo = z
    .object({
      nome: z.string().min(2).max(40),
      descricao: z.string().max(200).nullish(),
      permissoes: z.array(z.string()),
    })
    .parse(await c.req.json());

  // Ninguém concede o que não tem. Sem esta trava, quem edita papéis marca
  // todas as caixinhas do próprio papel e vira administrador — o que faria de
  // `papeis.gerenciar` a única permissão que importa no sistema inteiro.
  const permitidas = new Set(permissoesQuePodeConceder(s));
  const excedentes = corpo.permissoes.filter((p) => !permitidas.has(p as Permissao));
  if (excedentes.length) {
    return c.json({
      erro: `você não pode conceder permissões que não possui: ${excedentes.join(', ')}`,
    }, 403);
  }

  const papelId = id ?? crypto.randomUUID();
  if (id) {
    const atual = await db
      .prepare('SELECT sistema FROM papeis WHERE id = ? AND tenant_id = ?')
      .bind(id, s.tenantId).first<{ sistema: number }>();
    if (!atual) return c.json({ erro: 'papel não encontrado' }, 404);
    // O papel Admin é intocável: mexer nele é o jeito mais rápido de o
    // escritório se trancar para fora do próprio sistema.
    if (atual.sistema === 1) return c.json({ erro: 'o papel Admin não pode ser alterado' }, 400);
  }

  const escritas = [
    id
      ? c.env.DB.prepare('UPDATE papeis SET nome = ?, descricao = ? WHERE id = ? AND tenant_id = ?')
        .bind(corpo.nome, corpo.descricao ?? null, id, s.tenantId)
      : c.env.DB.prepare('INSERT INTO papeis (id, tenant_id, nome, descricao, sistema) VALUES (?,?,?,?,0)')
        .bind(papelId, s.tenantId, corpo.nome, corpo.descricao ?? null),
    c.env.DB.prepare('DELETE FROM papel_permissoes WHERE papel_id = ?').bind(papelId),
    ...corpo.permissoes.map((p) =>
      c.env.DB.prepare('INSERT INTO papel_permissoes (papel_id, permissao) VALUES (?,?)')
        .bind(papelId, p)),
  ];
  await c.env.DB.batch(escritas);

  await new Auditoria(c.env.DB, c.env.AUDIT_SEED).registrar({
    tenantId: s.tenantId, usuarioId: s.usuarioId, usuarioEmail: s.email,
    acao: id ? 'alterar' : 'criar', entidade: 'papel', entidadeId: papelId,
    campo: 'permissoes', valorAntes: null, valorDepois: corpo.permissoes.join(','),
    origem: 'manual', ip: c.req.header('CF-Connecting-IP') ?? null,
    requestId: c.req.header('CF-Ray') ?? null,
  });
  return c.json({ id: papelId, ok: true });
}

app.post('/api/papeis', (c) => gravarPapel(c, null));
app.put('/api/papeis/:id', (c) => gravarPapel(c, c.req.param('id')));

app.delete('/api/papeis/:id', async (c) => {
  const s = c.get('sessao');
  exigir(s, 'papeis.gerenciar');
  const id = c.req.param('id');
  const p = await c.env.DB
    .prepare('SELECT sistema FROM papeis WHERE id = ? AND tenant_id = ?')
    .bind(id, s.tenantId).first<{ sistema: number }>();
  if (!p) return c.json({ erro: 'papel não encontrado' }, 404);
  if (p.sistema === 1) return c.json({ erro: 'o papel Admin não pode ser apagado' }, 400);

  const emUso = await c.env.DB
    .prepare('SELECT COUNT(*) AS n FROM usuario_papeis WHERE papel_id = ?')
    .bind(id).first<{ n: number }>();
  if ((emUso?.n ?? 0) > 0) {
    return c.json({ erro: `este papel está em uso por ${emUso!.n} usuário(s)` }, 400);
  }
  await c.env.DB.prepare('DELETE FROM papeis WHERE id = ?').bind(id).run();
  return c.json({ ok: true });
});

app.get('/api/usuarios', async (c) => {
  const s = c.get('sessao');
  exigir(s, 'usuarios.visualizar');
  const { results } = await c.env.DB
    .prepare(
      `SELECT u.id, u.email, u.nome, u.ativo, u.pendente, u.solicitado_em, u.senha_solicitada_em,
              u.ultimo_login, u.criado_em, u.deve_trocar_senha, u.aguardando_senha,
              (SELECT MAX(l.expira_em) FROM links_acesso l
                WHERE l.usuario_id = u.id AND l.usado_em IS NULL AND l.revogado_em IS NULL) AS link_expira,
              (SELECT p.nome FROM usuario_papeis up JOIN papeis p ON p.id = up.papel_id
                WHERE up.usuario_id = u.id LIMIT 1) AS papel,
              (SELECT up.papel_id FROM usuario_papeis up WHERE up.usuario_id = u.id LIMIT 1) AS papel_id,
              (SELECT COUNT(*) FROM usuario_mfa m WHERE m.usuario_id = u.id AND m.ativo = 1) AS mfa,
              (SELECT COUNT(*) FROM usuario_permissoes e WHERE e.usuario_id = u.id) AS excecoes
         FROM usuarios u WHERE u.tenant_id = ?
         ORDER BY u.pendente DESC, (u.senha_solicitada_em IS NOT NULL) DESC, u.ativo DESC, u.nome`,
    )
    .bind(s.tenantId)
    .all<any>();
  return c.json(results.map((u) => ({
    ...u, ativo: u.ativo === 1, pendente: u.pendente === 1,
    pediuSenha: !!u.senha_solicitada_em,
    mfa: u.mfa === 1, deveTrocarSenha: u.deve_trocar_senha === 1,
    aguardandoSenha: u.aguardando_senha === 1,
    // Link aberto (não usado, não revogado) que ainda vale; vencido vira null.
    linkExpira: u.link_expira && u.link_expira > new Date().toISOString() ? u.link_expira : null,
  })));
});

app.get('/api/usuarios/:id', async (c) => {
  const s = c.get('sessao');
  exigir(s, 'usuarios.visualizar');
  const id = c.req.param('id');
  const u = await c.env.DB
    .prepare('SELECT id, email, nome, ativo FROM usuarios WHERE id = ? AND tenant_id = ?')
    .bind(id, s.tenantId).first<any>();
  if (!u) return c.json({ erro: 'usuário não encontrado' }, 404);
  const { results: papeis } = await c.env.DB
    .prepare('SELECT papel_id FROM usuario_papeis WHERE usuario_id = ?').bind(id).all<any>();
  const { results: empresas } = await c.env.DB
    .prepare('SELECT empresa_id FROM usuario_empresas WHERE usuario_id = ?').bind(id).all<any>();
  const { results: excecoes } = await c.env.DB
    .prepare('SELECT permissao, concedida FROM usuario_permissoes WHERE usuario_id = ?').bind(id).all<any>();
  return c.json({
    ...u, ativo: u.ativo === 1,
    papelId: papeis[0]?.papel_id ?? null,
    empresas: empresas.map((e: any) => e.empresa_id),
    excecoes: excecoes.map((e: any) => ({ permissao: e.permissao, concedida: e.concedida === 1 })),
  });
});

app.post('/api/usuarios', async (c) => {
  const s = c.get('sessao');
  exigir(s, 'usuarios.criar');
  const corpo = z
    .object({
      email: z.string().email(),
      nome: z.string().min(2),
      papelId: z.string().min(1),
      empresas: z.array(z.string()).default([]),
      excecoes: z.array(z.object({ permissao: z.string(), concedida: z.boolean() })).default([]),
    })
    .parse(await c.req.json());

  const permitidas = new Set(permissoesQuePodeConceder(s));
  const excedentes = corpo.excecoes
    .filter((e) => e.concedida && !permitidas.has(e.permissao as Permissao))
    .map((e) => e.permissao);
  if (excedentes.length) {
    return c.json({ erro: `você não pode conceder: ${excedentes.join(', ')}` }, 403);
  }

  const email = corpo.email.toLowerCase();
  const jaTem = await c.env.DB
    .prepare('SELECT id FROM usuarios WHERE lower(email) = ?').bind(email).first();
  if (jaTem) return c.json({ erro: 'já existe um usuário com este e-mail' }, 400);

  // 23/10: a conta nasce sem senha conhecida por ninguém (um hash de algo aleatório
  // que não é guardado) e com um link de acesso. Quem criou manda o link; a pessoa
  // cria a senha dela. Antes era uma senha provisória mostrada uma vez na tela —
  // e a Taís esperava um e-mail que o sistema nunca mandou.
  const ninguemSabe = [...crypto.getRandomValues(new Uint8Array(32))]
    .map((b) => b.toString(16).padStart(2, '0')).join('');

  const id = crypto.randomUUID();
  const agora = new Date().toISOString();
  await c.env.DB.batch([
    c.env.DB
      .prepare(
        `INSERT INTO usuarios (id, tenant_id, email, nome, senha_hash, deve_trocar_senha,
           aguardando_senha, ativo, criado_em, criado_por) VALUES (?,?,?,?,?,0,1,1,?,?)`,
      )
      .bind(id, s.tenantId, email, corpo.nome, await gerarHashSenha(ninguemSabe), agora, s.usuarioId),
    c.env.DB.prepare('INSERT INTO usuario_papeis (usuario_id, papel_id) VALUES (?,?)')
      .bind(id, corpo.papelId),
    ...corpo.empresas.map((e) =>
      c.env.DB.prepare('INSERT INTO usuario_empresas (usuario_id, empresa_id) VALUES (?,?)').bind(id, e)),
    ...corpo.excecoes.map((e) =>
      c.env.DB
        .prepare(
          `INSERT INTO usuario_permissoes (usuario_id, permissao, concedida, definida_em, definida_por)
           VALUES (?,?,?,?,?)`,
        )
        .bind(id, e.permissao, e.concedida ? 1 : 0, agora, s.usuarioId)),
  ]);

  await new Auditoria(c.env.DB, c.env.AUDIT_SEED).registrar({
    tenantId: s.tenantId, usuarioId: s.usuarioId, usuarioEmail: s.email,
    acao: 'criar', entidade: 'usuario', entidadeId: id,
    campo: 'papel', valorAntes: null, valorDepois: corpo.papelId,
    origem: 'manual', ip: c.req.header('CF-Connecting-IP') ?? null,
    requestId: c.req.header('CF-Ray') ?? null,
  });

  const link = await criarLinkAcesso(c.env.DB, s.tenantId, id, 'primeiro', s.usuarioId);
  return c.json({ id, email, nome: corpo.nome, link }, 201);
});

/**
 * "Link de acesso" na lista de usuários. Conta que ainda espera a primeira senha: gera
 * outro link (o anterior para de valer). Conta que já tem senha (esqueceu, ou ainda está
 * com senha provisória antiga): gera um link de senha nova — e, como isso dá acesso à
 * conta de outra pessoa, pede a senha de quem gera. A senha atual continua valendo até
 * o link ser usado.
 */
app.post('/api/usuarios/:id/link-acesso', async (c) => {
  const s = c.get('sessao');
  const alvo = c.req.param('id');
  const { minhaSenha } = z
    .object({ minhaSenha: z.string().optional() })
    .parse(await c.req.json().catch(() => ({})));

  const u = await c.env.DB
    .prepare(
      `SELECT id, email, nome, ativo, pendente, aguardando_senha, ultimo_login FROM usuarios
        WHERE id = ? AND tenant_id = ?`,
    )
    .bind(alvo, s.tenantId)
    .first<{ id: string; email: string; nome: string; ativo: number; pendente: number;
      aguardando_senha: number; ultimo_login: string | null }>();
  if (!u) return c.json({ erro: 'usuário não encontrado' }, 404);
  if (u.pendente === 1) {
    return c.json({ erro: 'este pedido de acesso ainda não foi liberado: use Liberar ou Recusar' }, 400);
  }
  if (u.ativo !== 1) return c.json({ erro: 'usuário desativado: reative antes de gerar o link' }, 400);

  // Conta que nunca foi usada (esperando a primeira senha, ou com a senha provisória
  // antiga que ninguém repassou — o caso da Amanda) recebe link de "criar sua senha";
  // as outras, de "senha nova".
  // 23/10 (Mateus): "vamos fazer ela só mandar o link" — não se pede mais a senha de
  // quem gera. Basta a permissão; quem gerou cada link fica na trilha de auditoria.
  const primeiro = u.aguardando_senha === 1 || !u.ultimo_login;
  if (primeiro) exigirAlguma(s, ['usuarios.criar', 'usuarios.redefinir_senha']);
  else exigir(s, 'usuarios.redefinir_senha');
  void minhaSenha; // aceito e ignorado: telas antigas ainda podem mandar

  const link = await criarLinkAcesso(
    c.env.DB, s.tenantId, u.id, primeiro ? 'primeiro' : 'senha', s.usuarioId,
  );
  await new Auditoria(c.env.DB, c.env.AUDIT_SEED).registrar({
    tenantId: s.tenantId, usuarioId: s.usuarioId, usuarioEmail: s.email,
    acao: 'criar', entidade: 'link_acesso', entidadeId: u.id,
    campo: 'motivo', valorAntes: null, valorDepois: link.motivo,
    origem: 'manual', ip: c.req.header('CF-Connecting-IP') ?? null,
    requestId: c.req.header('CF-Ray') ?? null,
  });
  return c.json({ id: u.id, email: u.email, nome: u.nome, link }, 201);
});

app.put('/api/usuarios/:id', async (c) => {
  const s = c.get('sessao');
  exigir(s, 'usuarios.editar');
  const id = c.req.param('id');
  const corpo = z
    .object({
      nome: z.string().min(2),
      papelId: z.string().min(1),
      empresas: z.array(z.string()).default([]),
      excecoes: z.array(z.object({ permissao: z.string(), concedida: z.boolean() })).default([]),
    })
    .parse(await c.req.json());

  const permitidas = new Set(permissoesQuePodeConceder(s));
  const excedentes = corpo.excecoes
    .filter((e) => e.concedida && !permitidas.has(e.permissao as Permissao))
    .map((e) => e.permissao);
  if (excedentes.length) {
    return c.json({ erro: `você não pode conceder: ${excedentes.join(', ')}` }, 403);
  }

  const u = await c.env.DB
    .prepare('SELECT id FROM usuarios WHERE id = ? AND tenant_id = ?')
    .bind(id, s.tenantId).first();
  if (!u) return c.json({ erro: 'usuário não encontrado' }, 404);

  const agora = new Date().toISOString();
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE usuarios SET nome = ? WHERE id = ?').bind(corpo.nome, id),
    c.env.DB.prepare('DELETE FROM usuario_papeis WHERE usuario_id = ?').bind(id),
    c.env.DB.prepare('INSERT INTO usuario_papeis (usuario_id, papel_id) VALUES (?,?)').bind(id, corpo.papelId),
    c.env.DB.prepare('DELETE FROM usuario_empresas WHERE usuario_id = ?').bind(id),
    ...corpo.empresas.map((e) =>
      c.env.DB.prepare('INSERT INTO usuario_empresas (usuario_id, empresa_id) VALUES (?,?)').bind(id, e)),
    c.env.DB.prepare('DELETE FROM usuario_permissoes WHERE usuario_id = ?').bind(id),
    ...corpo.excecoes.map((e) =>
      c.env.DB
        .prepare(
          `INSERT INTO usuario_permissoes (usuario_id, permissao, concedida, definida_em, definida_por)
           VALUES (?,?,?,?,?)`,
        )
        .bind(id, e.permissao, e.concedida ? 1 : 0, agora, s.usuarioId)),
    // Permissão que muda vale AGORA sem derrubar a sessão: papel, exceções e empresas
    // são lidos de novo a cada requisição (lerSessao). Derrubar só deslogava a pessoa
    // (09/11). Desativar e trocar senha continuam derrubando.
  ]);

  await new Auditoria(c.env.DB, c.env.AUDIT_SEED).registrar({
    tenantId: s.tenantId, usuarioId: s.usuarioId, usuarioEmail: s.email,
    acao: 'alterar', entidade: 'usuario', entidadeId: id,
    campo: 'permissoes', valorAntes: null,
    valorDepois: `papel=${corpo.papelId}; excecoes=${corpo.excecoes.map((e) => `${e.concedida ? '+' : '-'}${e.permissao}`).join(',')}`,
    origem: 'manual', ip: c.req.header('CF-Connecting-IP') ?? null,
    requestId: c.req.header('CF-Ray') ?? null,
  });
  return c.json({ ok: true });
});

/**
 * Gera um convite. O código aparece UMA vez, para quem gerou.
 *
 * Resolve o "não quero ter trabalho de aprovar" sem apostar em quem chega
 * primeiro: o poder segue quem recebeu o link, não o relógio.
 */
app.post('/api/convites', async (c) => {
  const s = c.get('sessao');
  exigir(s, 'usuarios.convidar');
  const { papelId, usos, horas, empresas, para } = z
    .object({
      papelId: z.string().min(1),
      usos: z.number().int().min(1).max(50).default(1),
      horas: z.number().int().min(1).max(720).default(72),
      // 23/10: "+ Novo usuário" gera o link já com as empresas e para quem é.
      empresas: z.array(z.string()).max(500).default([]),
      para: z.string().trim().max(80).optional(),
    })
    .parse(await c.req.json());

  // Só empresas desta conta e que quem gera enxerga: ninguém libera o que não vê.
  const empresasOk: string[] = [];
  for (const e of [...new Set(empresas)]) {
    const existe = await c.env.DB
      .prepare('SELECT id FROM empresas WHERE id = ? AND tenant_id = ?')
      .bind(e, s.tenantId).first();
    if (existe && podeVerEmpresa(s, e)) empresasOk.push(e);
  }

  // Não se convida para um papel mais poderoso do que o seu.
  const papel = await c.env.DB
    .prepare(
      `SELECT p.id, p.nome, (SELECT COUNT(*) FROM papel_permissoes pp
          WHERE pp.papel_id = p.id AND pp.permissao NOT IN (
            SELECT permissao FROM papel_permissoes q
             JOIN usuario_papeis up ON up.papel_id = q.papel_id
            WHERE up.usuario_id = ?)) AS acima
         FROM papeis p WHERE p.id = ? AND p.tenant_id = ?`,
    )
    .bind(s.usuarioId, papelId, s.tenantId)
    .first<{ id: string; nome: string; acima: number }>();
  if (!papel) return c.json({ erro: 'papel não encontrado' }, 404);
  if (papel.acima > 0) {
    return c.json({ erro: 'este papel tem permissões que você não possui' }, 403);
  }

  // Sem 0/O e 1/I: o código vai ser lido e digitado por gente.
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const bruto = [...bytes].map((b) => A[b % A.length]).join('');
  const codigo = `${bruto.slice(0, 4)}-${bruto.slice(4, 8)}-${bruto.slice(8)}`;

  const id = crypto.randomUUID();
  await c.env.DB
    .prepare(
      `INSERT INTO convites (id, tenant_id, codigo_hash, papel_id, usos_max, usos,
         expira_em, criado_por, criado_em, revogado, empresas, para)
       VALUES (?,?,?,?,?,0,?,?,?,0,?,?)`,
    )
    .bind(id, s.tenantId, await hashConvite(codigo), papelId, usos,
      new Date(Date.now() + horas * 3600_000).toISOString(), s.usuarioId,
      new Date().toISOString(), empresasOk.length ? JSON.stringify(empresasOk) : null, para || null)
    .run();

  await new Auditoria(c.env.DB, c.env.AUDIT_SEED).registrar({
    tenantId: s.tenantId, usuarioId: s.usuarioId, usuarioEmail: s.email,
    acao: 'criar', entidade: 'convite', entidadeId: id,
    campo: 'papel',
    valorAntes: null,
    valorDepois: `${papel.nome} · ${usos} uso(s) · ${horas}h · ${empresasOk.length} empresa(s)${para ? ` · para ${para}` : ''}`,
    origem: 'manual', ip: c.req.header('CF-Connecting-IP') ?? null,
    requestId: c.req.header('CF-Ray') ?? null,
  });

  const expiraEm = new Date(Date.now() + horas * 3600_000).toISOString();
  return c.json({ codigo, papel: papel.nome, usos, horas, expiraEm, para: para || null, empresas: empresasOk.length }, 201);
});

app.get('/api/convites', async (c) => {
  const s = c.get('sessao');
  exigir(s, 'usuarios.convidar');
  const { results } = await c.env.DB
    .prepare(
      `SELECT c.id, c.usos, c.usos_max, c.expira_em, c.revogado, p.nome AS papel, c.para,
              u.nome AS usado_por_nome, u.email AS usado_por_email
         FROM convites c JOIN papeis p ON p.id = c.papel_id
         LEFT JOIN usuarios u ON u.id = c.usado_por
        WHERE c.tenant_id = ? ORDER BY c.criado_em DESC LIMIT 30`,
    )
    .bind(s.tenantId)
    .all<any>();
  // O código não volta nunca: só o hash existe no banco. Convite perdido se gera
  // de novo, não se recupera.
  return c.json(results.map((r) => ({
    ...r,
    revogado: r.revogado === 1,
    vencido: new Date(r.expira_em) < new Date(),
  })));
});

app.delete('/api/convites/:id', async (c) => {
  const s = c.get('sessao');
  exigir(s, 'usuarios.convidar');
  await c.env.DB
    .prepare('UPDATE convites SET revogado = 1 WHERE id = ? AND tenant_id = ?')
    .bind(c.req.param('id'), s.tenantId)
    .run();
  return c.json({ ok: true });
});

app.post('/api/usuarios/:id/aprovar', async (c) => {
  const s = c.get('sessao');
  exigir(s, 'usuarios.aprovar');
  const id = c.req.param('id');
  const corpo = z
    .object({
      papelId: z.string().min(1),
      empresas: z.array(z.string()).default([]),
      excecoes: z.array(z.object({ permissao: z.string(), concedida: z.boolean() })).default([]),
    })
    .parse(await c.req.json());

  const permitidas = new Set(permissoesQuePodeConceder(s));
  const excedentes = corpo.excecoes
    .filter((e) => e.concedida && !permitidas.has(e.permissao as Permissao))
    .map((e) => e.permissao);
  if (excedentes.length) {
    return c.json({ erro: `você não pode conceder: ${excedentes.join(', ')}` }, 403);
  }
  // Aprovar dá um papel a alguém; conceder um papel que você não tem seria a
  // mesma escalada de privilégio pela porta de trás.
  const papel = await c.env.DB
    .prepare(
      `SELECT p.id, (SELECT COUNT(*) FROM papel_permissoes pp
          WHERE pp.papel_id = p.id AND pp.permissao NOT IN (
            SELECT permissao FROM papel_permissoes q
             JOIN usuario_papeis up ON up.papel_id = q.papel_id
            WHERE up.usuario_id = ?)) AS acima
         FROM papeis p WHERE p.id = ? AND p.tenant_id = ?`,
    )
    .bind(s.usuarioId, corpo.papelId, s.tenantId)
    .first<{ id: string; acima: number }>();
  if (!papel) return c.json({ erro: 'papel não encontrado' }, 404);
  if (papel.acima > 0) {
    return c.json({ erro: 'este papel tem permissões que você não possui' }, 403);
  }

  const u = await c.env.DB
    .prepare('SELECT id, email FROM usuarios WHERE id = ? AND tenant_id = ? AND pendente = 1')
    .bind(id, s.tenantId)
    .first<{ id: string; email: string }>();
  if (!u) return c.json({ erro: 'não há pedido pendente para este usuário' }, 404);

  const agora = new Date().toISOString();
  await c.env.DB.batch([
    c.env.DB
      .prepare(
        `UPDATE usuarios SET pendente = 0, ativo = 1, aprovado_em = ?, aprovado_por = ?
          WHERE id = ?`,
      )
      .bind(agora, s.usuarioId, u.id),
    c.env.DB.prepare('DELETE FROM usuario_papeis WHERE usuario_id = ?').bind(u.id),
    c.env.DB.prepare('INSERT INTO usuario_papeis (usuario_id, papel_id) VALUES (?,?)')
      .bind(u.id, corpo.papelId),
    ...corpo.empresas.map((e) =>
      c.env.DB.prepare('INSERT INTO usuario_empresas (usuario_id, empresa_id) VALUES (?,?)').bind(u.id, e)),
    ...corpo.excecoes.map((e) =>
      c.env.DB
        .prepare(
          `INSERT INTO usuario_permissoes (usuario_id, permissao, concedida, definida_em, definida_por)
           VALUES (?,?,?,?,?)`,
        )
        .bind(u.id, e.permissao, e.concedida ? 1 : 0, agora, s.usuarioId)),
  ]);

  await new Auditoria(c.env.DB, c.env.AUDIT_SEED).registrar({
    tenantId: s.tenantId, usuarioId: s.usuarioId, usuarioEmail: s.email,
    acao: 'alterar', entidade: 'usuario', entidadeId: u.id,
    campo: 'aprovacao', valorAntes: 'pendente', valorDepois: `aprovado; papel=${corpo.papelId}`,
    origem: 'manual', ip: c.req.header('CF-Connecting-IP') ?? null,
    requestId: c.req.header('CF-Ray') ?? null,
  });
  return c.json({ ok: true, email: u.email });
});

/** Recusar: apaga o pedido. Não deixa conta morta ocupando o e-mail. */
app.post('/api/usuarios/:id/recusar', async (c) => {
  const s = c.get('sessao');
  exigir(s, 'usuarios.aprovar');
  const id = c.req.param('id');
  const u = await c.env.DB
    .prepare('SELECT id, email FROM usuarios WHERE id = ? AND tenant_id = ? AND pendente = 1')
    .bind(id, s.tenantId)
    .first<{ id: string; email: string }>();
  if (!u) return c.json({ erro: 'não há pedido pendente para este usuário' }, 404);

  await new Auditoria(c.env.DB, c.env.AUDIT_SEED).registrar({
    tenantId: s.tenantId, usuarioId: s.usuarioId, usuarioEmail: s.email,
    acao: 'excluir', entidade: 'usuario', entidadeId: u.id,
    campo: 'aprovacao', valorAntes: `pendente:${u.email}`, valorDepois: 'recusado',
    origem: 'manual', ip: c.req.header('CF-Connecting-IP') ?? null,
    requestId: c.req.header('CF-Ray') ?? null,
  });
  // A trilha registra ANTES de apagar: depois não haveria a quem se referir.
  await c.env.DB.prepare('DELETE FROM usuarios WHERE id = ? AND pendente = 1').bind(u.id).run();
  return c.json({ ok: true });
});

app.post('/api/usuarios/:id/ativo', async (c) => {
  const s = c.get('sessao');
  exigir(s, 'usuarios.desativar');
  const id = c.req.param('id');
  const { ativo } = z.object({ ativo: z.boolean() }).parse(await c.req.json());

  // Desativar a si mesmo é como trancar a chave dentro do carro.
  if (id === s.usuarioId) return c.json({ erro: 'você não pode desativar a si mesmo' }, 400);

  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE usuarios SET ativo = ?, desativado_em = ? WHERE id = ? AND tenant_id = ?')
      .bind(ativo ? 1 : 0, ativo ? null : new Date().toISOString(), id, s.tenantId),
    c.env.DB.prepare('UPDATE sessoes SET revogada = 1 WHERE usuario_id = ?').bind(id),
  ]);

  await new Auditoria(c.env.DB, c.env.AUDIT_SEED).registrar({
    tenantId: s.tenantId, usuarioId: s.usuarioId, usuarioEmail: s.email,
    acao: 'alterar', entidade: 'usuario', entidadeId: id,
    campo: 'ativo', valorAntes: ativo ? '0' : '1', valorDepois: ativo ? '1' : '0',
    origem: 'manual', ip: c.req.header('CF-Connecting-IP') ?? null,
    requestId: c.req.header('CF-Ray') ?? null,
  });
  return c.json({ ok: true });
});

app.post('/api/usuarios/:id/redefinir-senha', async (c) => {
  const s = c.get('sessao');
  exigir(s, 'usuarios.redefinir_senha');
  const alvo = c.req.param('id');
  const { senhaProvisoria, minhaSenha } = z
    .object({ senhaProvisoria: z.string().min(1), minhaSenha: z.string().min(1) })
    .parse(await c.req.json());
  if (!(await reautenticar(c.env.DB, s.usuarioId, minhaSenha))) {
    return c.json({ erro: 'confirme a SUA senha para redefinir a de outra pessoa' }, 400);
  }

  const forca = avaliarSenha(senhaProvisoria);
  if (!forca.ok) return c.json({ erro: forca.problemas.join('; ') }, 400);

  const u = await c.env.DB
    .prepare('SELECT id, email FROM usuarios WHERE id = ? AND tenant_id = ?')
    .bind(alvo, s.tenantId)
    .first<{ id: string; email: string }>();
  if (!u) return c.json({ erro: 'usuário não encontrado' }, 404);

  await c.env.DB.batch([
    c.env.DB
      .prepare(
        `UPDATE usuarios SET senha_hash = ?, deve_trocar_senha = 1,
           tentativas_falhas = 0, bloqueado_ate = NULL, senha_solicitada_em = NULL
         WHERE id = ?`,
      )
      .bind(await gerarHashSenha(senhaProvisoria), u.id),
    c.env.DB.prepare('UPDATE sessoes SET revogada = 1 WHERE usuario_id = ?').bind(u.id),
  ]);

  await new Auditoria(c.env.DB, c.env.AUDIT_SEED).registrar({
    tenantId: s.tenantId, usuarioId: s.usuarioId, usuarioEmail: s.email,
    acao: 'alterar', entidade: 'usuario', entidadeId: u.id,
    campo: 'senha', valorAntes: null, valorDepois: null,
    origem: 'manual', ip: c.req.header('CF-Connecting-IP') ?? null,
    requestId: c.req.header('CF-Ray') ?? null,
  });

  return c.json({ ok: true, email: u.email, deveTrocarNoProximoLogin: true });
});

/** O administrador desliga o segundo fator de quem perdeu o celular E os códigos. */
app.post('/api/usuarios/:id/desativar-mfa', async (c) => {
  const s = c.get('sessao');
  exigir(s, 'usuarios.desativar_mfa');
  const alvo = c.req.param('id');
  const { minhaSenha } = z.object({ minhaSenha: z.string().min(1) }).parse(await c.req.json());
  if (!(await reautenticar(c.env.DB, s.usuarioId, minhaSenha))) {
    return c.json({ erro: 'confirme a SUA senha para desligar o segundo fator de outra pessoa' }, 400);
  }
  const u = await c.env.DB
    .prepare('SELECT id, email FROM usuarios WHERE id = ? AND tenant_id = ?')
    .bind(alvo, s.tenantId).first<{ id: string; email: string }>();
  if (!u) return c.json({ erro: 'usuário não encontrado' }, 404);

  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM usuario_mfa WHERE usuario_id = ?').bind(u.id),
    c.env.DB.prepare('DELETE FROM mfa_recuperacao WHERE usuario_id = ?').bind(u.id),
    c.env.DB.prepare('UPDATE sessoes SET revogada = 1 WHERE usuario_id = ?').bind(u.id),
  ]);

  await new Auditoria(c.env.DB, c.env.AUDIT_SEED).registrar({
    tenantId: s.tenantId, usuarioId: s.usuarioId, usuarioEmail: s.email,
    acao: 'alterar', entidade: 'usuario', entidadeId: u.id,
    campo: 'mfa', valorAntes: 'ligado', valorDepois: 'desligado',
    origem: 'manual', ip: c.req.header('CF-Connecting-IP') ?? null,
    requestId: c.req.header('CF-Ray') ?? null,
  });
  return c.json({ ok: true, email: u.email });
});

/**
 * Sair encerra só a sessão DESTE navegador (09/11, Mateus: "o manter conectado não está
 * funcionando"). Antes derrubava todas as sessões da pessoa: clicar em Sair num
 * computador deslogava os outros. Derrubar todas continua onde faz sentido: trocar ou
 * redefinir senha, desativar o usuário, mexer no segundo fator.
 */
app.post('/api/logout', async (c) => {
  const sessao = c.get('sessao');
  await c.env.DB
    .prepare('UPDATE sessoes SET revogada = 1 WHERE id = ? AND usuario_id = ?')
    .bind(sessao.sessaoId ?? '', sessao.usuarioId)
    .run();
  c.header('Set-Cookie', `${COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`);
  return c.json({ ok: true });
});

app.get('/api/eu', (c) => {
  const s = c.get('sessao');
  return c.json({
    nome: s.nome,
    email: s.email,
    permissoes: [...s.permissoes],
    campos: TODOS_CAMPOS.map((k) => ({
      chave: k,
      rotulo: CAMPOS[k]!.rotulo,
      tipo: CAMPOS[k]!.tipo,
      escreveNoXml: CAMPOS[k]!.escreveNoXml,
      ajuda: CAMPOS[k]!.ajuda,
    })),
  });
});

// ------------------------------------------------------------------ empresas

app.get('/api/empresas', async (c) => {
  exigir(c.get('sessao'), 'empresas.visualizar');
  return c.json(await c.get('repo').listarEmpresas());
});

/** Pré-visualização do que o CNAE sugere, antes de salvar o cadastro. */
app.post('/api/empresas/sugestao', async (c) => {
  // Serve ao cadastro e à edição: quem pode qualquer um dos dois pode ver a prévia.
  exigirAlguma(c.get('sessao'), ['empresas.criar', 'empresas.editar']);
  const { cnaePrincipal, cnaesSecundarios } = z
    .object({ cnaePrincipal: z.string(), cnaesSecundarios: z.array(z.string()).default([]) })
    .parse(await c.req.json());
  return c.json(analisarCnaes(cnaePrincipal, cnaesSecundarios));
});

app.post('/api/empresas', async (c) => {
  exigir(c.get('sessao'), 'empresas.criar');
  const corpo = z
    .object({
      cnpj: z.string().min(11),
      razaoSocial: z.string().min(2),
      nomeFantasia: z.string().nullish(),
      uf: z.string().length(2).nullish(),
      perfil: z.enum(['revenda', 'industrializacao', 'uso_consumo']),
      regime: z.string().nullish(),
      cnaePrincipal: z.string().nullish(),
      cnaesSecundarios: z.array(z.string()).default([]),
      cfopPadraoDentroUF: z.string().nullish(),
      cfopPadraoForaUF: z.string().nullish(),
      cstEntradaPadrao: z.string().nullish(),
      creditoIcmsPadrao: z.enum(['S', 'N']).nullish(),
      creditoPisPadrao: z.enum(['S', 'N']).nullish(),
      creditoCofinsPadrao: z.enum(['S', 'N']).nullish(),
      observacoes: z.string().nullish(),
      // 22/10 (reunião de 15/10): segmento (restaurante, imobiliária...) e já liberar para todos.
      segmento: z.string().max(60).nullish(),
      liberarParaTodos: z.boolean().default(true),
    })
    .parse(await c.req.json());

  // Confere antes de tentar: a resposta do banco chegaria como exceção, e
  // exceção prevista é caso de negócio, não defeito.
  const cnpj = corpo.cnpj.replace(/\D/g, '');
  const repetido = await c.env.DB
    .prepare('SELECT razao_social FROM empresas WHERE tenant_id = ? AND cnpj = ?')
    .bind(c.get('sessao').tenantId, cnpj)
    .first<{ razao_social: string }>();
  if (repetido) {
    return c.json({
      erro: `este CNPJ já está cadastrado como "${repetido.razao_social}"`,
    }, 409);
  }

  const id = await c.get('repo').criarEmpresa(corpo);

  // 04/11 (Taís): "eu não queria que buscasse para trás, queria que começasse a buscar no
  // SAT dali para frente". Empresa nova já entra com a busca automática ligada, em nome
  // de quem cadastrou. Antes era preciso ligar à mão em "Buscar na SEF", e as três
  // empresas do fim de semana ficaram sem buscar nada.
  // 05/11 (Mateus): começa no dia 01 do mês do cadastro (cadastrou em 05/11, busca desde
  // 01/11), para o mês ficar inteiro. Quem não pode importar notas cadastra sem a busca.
  // Se falhar, o cadastro vale assim mesmo.
  let buscaAutomaticaDesde: string | null = null;
  if (c.get('sessao').permissoes.has('notas.importar')) {
    try {
      const inicio = `${diaBrasilia(new Date()).slice(0, 8)}01`;
      await c.get('repo').configurarBuscaAutomatica(id, true, inicio);
      buscaAutomaticaDesde = inicio;
    } catch (e) {
      console.error(`busca automática não ligou no cadastro de ${id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // 02/12 (Taís, Chopp N1): empresa nova já nasce com a lista de extensões das outras.
  // Se falhar, o cadastro vale assim mesmo.
  let naturezas = 0;
  try {
    naturezas = await c.get('repo').copiarNaturezasModelo(id);
  } catch (e) {
    console.error(`lista de extensões não copiada no cadastro de ${id}: ${e instanceof Error ? e.message : String(e)}`);
  }

  // 30/11 (Mateus): empresa nova já pede o acesso ao Questor pelo SYN, todos os grupos, em
  // segundo plano para não atrasar o cadastro. Só se o SYN estiver configurado. Se o
  // Questor recusar, o cadastro vale assim mesmo e o resumo fica na trilha.
  let questorAcesso = false;
  const cfgSyn = configSyn(c.env);
  if (cfgSyn.ok) {
    const repo = c.get('repo');
    const tarefa = (async () => {
      const cliente = new ClienteSyn(cfgSyn.cfg);
      const grupos = Object.keys(GRUPOS_SYN).map(Number);
      let aceitos = 0;
      for (const g of grupos) {
        try { await cliente.solicitarAcesso(cnpj, g); aceitos++; } catch (e) {
          console.error(`SYN: pedido de acesso ${g} de ${id} recusado: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      await repo.auditoria().registrar({
        tenantId: repo.contexto.sessao.tenantId, usuarioId: repo.contexto.sessao.usuarioId,
        usuarioEmail: repo.contexto.sessao.email, acao: 'exportar', entidade: 'empresa', entidadeId: id,
        valorDepois: `Questor SYN · pedido de acesso no cadastro (todos os grupos) · ${aceitos} de ${grupos.length} aceitos`,
        origem: 'sistema', ip: repo.contexto.ip, requestId: repo.contexto.requestId,
      });
    })().catch((e) => console.error(`SYN: pedido de acesso no cadastro de ${id} falhou: ${e instanceof Error ? e.message : String(e)}`));
    // No Worker roda depois da resposta; fora dele (testes) espera aqui.
    let emSegundoPlano = false;
    try { c.executionCtx.waitUntil(tarefa); emSegundoPlano = true; } catch { /* sem ExecutionContext */ }
    if (!emSegundoPlano) await tarefa;
    questorAcesso = true;
  }
  return c.json({ id, buscaAutomaticaDesde, questorAcesso, naturezas }, 201);
});

app.patch('/api/empresas/:id', async (c) => {
  exigir(c.get('sessao'), 'empresas.editar');
  const mudancas = z.record(z.string().nullable()).parse(await c.req.json());
  await c.get('repo').atualizarEmpresa(c.req.param('id'), mudancas);
  return c.json({ ok: true });
});

/**
 * Quem cuida desta empresa (reunião 25/09): mais de uma pessoa por cliente — nos
 * restaurantes uma faz e a outra confere. É o mesmo vínculo da tela de usuário
 * (usuario_empresas), visto pelo lado da empresa. Quem tem "ver todos os
 * clientes" aparece marcado e travado: o vínculo não muda nada para ela.
 */
app.get('/api/empresas/:id/responsaveis', async (c) => {
  const s = c.get('sessao');
  exigir(s, 'usuarios.visualizar');
  const empresaId = c.req.param('id');
  const emp = await c.env.DB.prepare('SELECT id FROM empresas WHERE id = ? AND tenant_id = ?')
    .bind(empresaId, s.tenantId).first();
  if (!emp) return c.json({ erro: 'empresa não encontrada' }, 404);
  const { results } = await c.env.DB
    .prepare(
      `SELECT u.id, u.nome, u.email, u.ativo, u.pendente,
              EXISTS (SELECT 1 FROM usuario_empresas ue WHERE ue.usuario_id = u.id AND ue.empresa_id = ?) AS vinculado,
              COALESCE(
                (SELECT e.concedida FROM usuario_permissoes e WHERE e.usuario_id = u.id AND e.permissao = 'empresas.todas'),
                EXISTS (SELECT 1 FROM usuario_papeis up JOIN papel_permissoes pp ON pp.papel_id = up.papel_id
                         WHERE up.usuario_id = u.id AND pp.permissao = 'empresas.todas')
              ) AS todas
         FROM usuarios u WHERE u.tenant_id = ? ORDER BY u.nome`,
    )
    .bind(empresaId, s.tenantId)
    .all<any>();
  return c.json({
    usuarios: results.map((u: any) => ({
      id: u.id, nome: u.nome, email: u.email, ativo: u.ativo === 1, pendente: u.pendente === 1,
      vinculado: u.vinculado === 1, todas: u.todas === 1,
    })),
  });
});

app.put('/api/empresas/:id/responsaveis', async (c) => {
  const s = c.get('sessao');
  exigir(s, 'usuarios.editar');
  const empresaId = c.req.param('id');
  const { usuarios } = z.object({ usuarios: z.array(z.string()).max(500) }).parse(await c.req.json());
  const emp = await c.env.DB.prepare('SELECT id FROM empresas WHERE id = ? AND tenant_id = ?')
    .bind(empresaId, s.tenantId).first();
  if (!emp) return c.json({ erro: 'empresa não encontrada' }, 404);

  const { results: doEscritorio } = await c.env.DB
    .prepare('SELECT id FROM usuarios WHERE tenant_id = ?').bind(s.tenantId).all<any>();
  const validos = new Set(doEscritorio.map((u: any) => u.id));
  const pedidos = [...new Set(usuarios)];
  const estranhos = pedidos.filter((id) => !validos.has(id));
  if (estranhos.length) return c.json({ erro: 'usuário não encontrado' }, 404);

  const { results: antes } = await c.env.DB
    .prepare(`SELECT ue.usuario_id FROM usuario_empresas ue JOIN usuarios u ON u.id = ue.usuario_id
               WHERE ue.empresa_id = ? AND u.tenant_id = ?`)
    .bind(empresaId, s.tenantId).all<any>();
  const eram = new Set(antes.map((r: any) => r.usuario_id as string));
  const ficam = new Set(pedidos);
  const entram = pedidos.filter((id) => !eram.has(id));
  const saem = [...eram].filter((id) => !ficam.has(id));
  if (!entram.length && !saem.length) return c.json({ ok: true, mudou: 0 });

  await c.env.DB.batch([
    ...entram.map((id) => c.env.DB
      .prepare('INSERT OR IGNORE INTO usuario_empresas (usuario_id, empresa_id) VALUES (?,?)').bind(id, empresaId)),
    ...saem.map((id) => c.env.DB
      .prepare('DELETE FROM usuario_empresas WHERE usuario_id = ? AND empresa_id = ?').bind(id, empresaId)),
    // Acesso que muda vale na próxima requisição (lerSessao relê as empresas a cada
    // uma). Não derruba mais a sessão de ninguém (09/11).
  ]);

  await new Auditoria(c.env.DB, c.env.AUDIT_SEED).registrar({
    tenantId: s.tenantId, usuarioId: s.usuarioId, usuarioEmail: s.email,
    acao: 'alterar', entidade: 'empresa', entidadeId: empresaId,
    campo: 'responsaveis', valorAntes: [...eram].join(',') || null, valorDepois: pedidos.join(',') || null,
    origem: 'manual', ip: c.req.header('CF-Connecting-IP') ?? null,
    requestId: c.req.header('CF-Ray') ?? null,
  });
  return c.json({ ok: true, mudou: entram.length + saem.length });
});

app.get('/api/empresas/:id/fornecedores', async (c) =>
  c.json(await c.get('repo').listarFornecedores(c.req.param('id'))),
);

// ------------------------------------------------------------------ importação

app.post('/api/empresas/:id/importar', async (c) => {
  exigir(c.get('sessao'), 'notas.importar');
  const empresaId = c.req.param('id');

  const form = await c.req.formData();

  // Duck typing em vez de `instanceof File`: as definições de tipo do Workers e as do
  // Node discordam sobre o que FormData.getAll devolve, e o que importa aqui é ter
  // nome, tamanho e text().
  type ArquivoEnviado = { name: string; size: number; text(): Promise<string> };
  const ehArquivo = (v: unknown): v is ArquivoEnviado =>
    typeof v === 'object' && v !== null && 'text' in v && 'name' in v;

  const enviados = (form.getAll('arquivos') as unknown[]).filter(ehArquivo);
  if (enviados.length === 0) return c.json({ erro: 'nenhum arquivo enviado' }, 400);
  if (enviados.length > 200) return c.json({ erro: 'máximo de 200 arquivos por vez' }, 400);

  const arquivos: { nome: string; conteudo: string }[] = [];
  for (const f of enviados) {
    if (f.size > 5_000_000) {
      // Não lemos o arquivo: entra no lote como recusado, com motivo.
      arquivos.push({ nome: f.name, conteudo: '' });
      continue;
    }
    arquivos.push({ nome: f.name, conteudo: await f.text() });
  }

  // A tela manda um id por envio para os lotes de 20 aparecerem como UMA importação.
  const envioBruto = form.get('envio');
  const envioId =
    typeof envioBruto === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(envioBruto) ? envioBruto : null;

  const resultado = await importarArquivos(
    c.get('repo'), c.env.XML_ORIGINAL, empresaId, arquivos, 'upload', envioId,
  );
  return c.json(resultado);
});

// ------------------------------------------------------------------ notas e itens

app.get('/api/empresas/:id/notas', async (c) =>
  c.json(
    await c.get('repo').listarNotas(c.req.param('id'), c.req.query('competencia') ?? undefined),
  ),
);

/**
 * As importações da empresa (um envio da tela = vários lotes de 20), com o
 * resultado por arquivo — é onde o aviso de evento de cancelamento volta a ser
 * legível depois que a tela de importação foi embora.
 */
app.get('/api/empresas/:id/importacoes', async (c) => {
  exigir(c.get('sessao'), 'notas.visualizar');
  return c.json(await c.get('repo').listarImportacoes(c.req.param('id')));
});

/** As competências que a empresa tem, para os seletores de ano e mês. */
app.get('/api/empresas/:id/competencias', async (c) => {
  exigir(c.get('sessao'), 'notas.visualizar');
  return c.json(await c.get('repo').competenciasDaEmpresa(c.req.param('id')));
});

/**
 * Relatórios de conferência por empresa e competência: por CFOP e por produto.
 * JSON para a tela; `?formato=csv` para a planilha. Regra e formato em
 * src/relatorios/relatorios.ts.
 */
/**
 * Itens importados antes da migração 0013 não têm os valores fiscais: lê o XML
 * ORIGINAL guardado e preenche. Uma vez por nota; depois disso é consulta pura.
 * O original não é tocado (invariante 1) — só lido.
 */
async function garantirValoresFiscais(c: any, empresaId: string, competencia?: string): Promise<void> {
  const repo = c.get('repo');
  const pendentes = await repo.notasSemValoresFiscais(empresaId, competencia);
  for (const n of pendentes) await lerValoresFiscaisDaNota(c, n.id, n.r2_original);
}

/** Uma nota: le o original guardado e grava os valores fiscais dos itens. Falha = fica como estava. */
async function lerValoresFiscaisDaNota(c: any, notaId: string, r2Original: string | null): Promise<boolean> {
  if (!r2Original) return false;
  const obj = await c.env.XML_ORIGINAL.get(r2Original);
  if (!obj) return false;
  let nota;
  try { nota = parseNFe(await obj.text()); } catch { return false; }
  await c.get('repo').gravarValoresFiscais(notaId, nota.itens.map((it: any) => ({ nItem: it.nItem, valores: valoresFiscaisBind(it) })));
  return true;
}

const csvResposta = (corpo: string, nome: string) =>
  new Response(corpo, {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${nome}"`,
      'cache-control': 'no-store',
    },
  });

/**
 * Relatórios de conferência por empresa e competência.
 *   cfop      — sintético por CFOP no formato do livro de entradas (valor contábil, BC, ICMS, ST, IPI)
 *   produtos  — por produto
 *   analitico — um item por linha, com a nota; `?cfop=` filtra pelo CFOP de entrada
 *   notas     — as notas de UM CFOP (`?cfop=`), somando só os itens daquele CFOP
 * JSON para a tela; `?formato=csv` para a planilha. Regra e formato em src/relatorios.
 */
/**
 * Período de emissão dos relatórios (29/09, pedido da Taís): `?de=AAAA-MM-DD&ate=AAAA-MM-DD`,
 * as duas pontas inclusive, cada uma opcional. Vale junto com a competência.
 */
function lerPeriodo(c: any): { periodo?: { de?: string; ate?: string }; erro?: string } {
  const de = c.req.query('de') || undefined;
  const ate = c.req.query('ate') || undefined;
  const ok = (d?: string) => d === undefined || /^\d{4}-\d{2}-\d{2}$/.test(d);
  if (!ok(de) || !ok(ate)) return { erro: 'data inválida (use AAAA-MM-DD)' };
  if (de && ate && de > ate) return { erro: 'a data inicial está depois da final' };
  return { periodo: de || ate ? { de, ate } : undefined };
}

/** Procurar produto em todas as notas da empresa (texto) ou os itens de um produto do relatório. */
app.get('/api/empresas/:id/busca-itens', async (c) => {
  exigir(c.get('sessao'), 'notas.visualizar');
  const texto = (c.req.query('q') ?? '').trim();
  const produto = c.req.query('produto');
  const competencia = c.req.query('competencia') || undefined;
  if (competencia && !/^\d{4}(-\d{2})?$/.test(competencia)) return c.json({ erro: 'competência inválida' }, 400);
  if (produto === undefined && texto.length < 2) return c.json({ erro: 'digite pelo menos 2 letras' }, 400);
  if (texto.length > 80) return c.json({ erro: 'busca longa demais' }, 400);
  const { periodo, erro } = lerPeriodo(c);
  if (erro) return c.json({ erro }, 400);
  // Do relatório por fornecedor (16/10): só daquele fornecedor e daquele CFOP que veio.
  const cnpj = c.req.query('cnpj') || undefined;
  const saida = c.req.query('saida');
  if (cnpj && !/^\d{8,14}$/.test(cnpj)) return c.json({ erro: 'CNPJ inválido' }, 400);
  if (saida !== undefined && saida !== '' && !/^\d{4}$/.test(saida)) return c.json({ erro: 'CFOP inválido' }, 400);
  const repo = c.get('repo');
  const itens = await repo.buscarItens(c.req.param('id'), {
    texto: texto || undefined, produto, unidade: c.req.query('unidade') ?? '', competencia, periodo, cnpj, saida,
  });
  // Nada aqui: diz se existe em outra empresa (a busca e por empresa selecionada).
  const outras = itens.length === 0 && texto ? await repo.buscarEmOutrasEmpresas(c.req.param('id'), texto) : [];
  return c.json({ itens, limite: 200, outras });
});

/** O que mudou por último nos itens (trilha). Mesma permissão do "como estava". */
app.get('/api/empresas/:id/ultimas-alteracoes', async (c) => {
  exigir(c.get('sessao'), 'auditoria.visualizar');
  const limite = Number(c.req.query('limite') ?? 50) || 50;
  return c.json({ alteracoes: await c.get('repo').ultimasAlteracoes(c.req.param('id'), limite) });
});

app.get('/api/empresas/:id/relatorios/:qual', async (c) => {
  exigir(c.get('sessao'), 'notas.visualizar');
  const qual = c.req.param('qual');
  if (!['cfop', 'naturezas', 'produtos', 'fornecedores', 'analitico', 'notas'].includes(qual)) return c.json({ erro: 'relatório desconhecido' }, 404);

  const competencia = c.req.query('competencia') || undefined;
  if (competencia && !/^\d{4}(-\d{2})?$/.test(competencia)) {
    return c.json({ erro: 'competência inválida (use AAAA-MM ou AAAA)' }, 400);
  }
  const cfopFiltro = c.req.query('cfop');
  if (cfopFiltro !== undefined && cfopFiltro !== '(sem CFOP)' && !/^\d{4}$/.test(cfopFiltro)) {
    return c.json({ erro: 'CFOP inválido' }, 400);
  }
  if (qual === 'notas' && cfopFiltro === undefined) return c.json({ erro: 'informe o CFOP' }, 400);
  const { periodo, erro: erroPeriodo } = lerPeriodo(c);
  if (erroPeriodo) return c.json({ erro: erroPeriodo }, 400);

  const repo = c.get('repo');
  const empresaId = c.req.param('id');
  const csv = c.req.query('formato') === 'csv';
  const empresa = await repo.obterEmpresa(empresaId);
  const sufixo = `${empresa?.cnpj ?? 'empresa'}-${competencia ?? 'tudo'}`
    + (periodo ? `-emissao-${periodo.de ?? 'inicio'}-a-${periodo.ate ?? 'fim'}` : '');

  if (qual !== 'produtos' && qual !== 'fornecedores') await garantirValoresFiscais(c, empresaId, competencia);
  const canceladas = await repo.contarCanceladas(empresaId, competencia, periodo);
  const estornos = await repo.estornos(empresaId, competencia, periodo);

  if (qual === 'analitico' || qual === 'notas') {
    const linhas = await repo.relatorioAnalitico(empresaId, competencia, cfopFiltro, periodo);
    const doCfop = cfopFiltro ? `-cfop-${cfopFiltro.replace(/\D/g, '') || 'sem'}` : '';
    if (csv) return csvResposta(csvAnalitico(linhas), `relatorio-analitico-${sufixo}${doCfop}.csv`);
    if (qual === 'notas') {
      const regra = (await repo.regrasIcms(grupoIcms(empresa?.regime))).get(cfopFiltro!) ?? null;
      return c.json({ competencia: competencia ?? null, periodo: periodo ?? null, cfop: cfopFiltro, regra, notas: aplicarRegraNasNotas(notasDoAnalitico(linhas), regra) });
    }
    // Relatório "Por nota" (28/09): a tela aplica a regra de ICMS de cada CFOP
    // item a item, igual ao relatório por CFOP, para os dois baterem.
    const regras = Object.fromEntries(await repo.regrasIcms(grupoIcms(empresa?.regime)));
    return c.json({ competencia: competencia ?? null, periodo: periodo ?? null, cfop: cfopFiltro ?? null, canceladas, estornos, regras, linhas });
  }

  // Por natureza do Questor, CFOP + extensão (03/12, pedido da Taís), com as notas de cada uma.
  if (qual === 'naturezas') {
    const relN = montarRelatorioNaturezas(
      await repo.relatorioAnalitico(empresaId, competencia, undefined, periodo),
      await repo.naturezasDaEmpresa(empresaId), await repo.extensoesDaEmpresa(empresaId),
      empresa?.forma_pagamento ?? null, await repo.regrasIcms(grupoIcms(empresa?.regime)),
    );
    if (csv) return csvResposta(csvNaturezas(relN), `relatorio-naturezas-${sufixo}.csv`);
    return c.json({ competencia: competencia ?? null, periodo: periodo ?? null, canceladas, estornos, ...relN });
  }

  // Por fornecedor e produto, com o CFOP que veio ao lado (16/10, pedido da Taís).
  if (qual === 'fornecedores') {
    const relF = montarRelatorioFornecedores(await repo.relatorioFornecedores(empresaId, competencia, periodo));
    if (csv) return csvResposta(csvFornecedores(relF), `relatorio-fornecedores-${sufixo}.csv`);
    return c.json({ competencia: competencia ?? null, periodo: periodo ?? null, canceladas, estornos, ...relF });
  }

  let rel: any =
    qual === 'cfop'
      ? aplicarRegrasIcms(montarRelatorioCfop(await repo.relatorioCfop(empresaId, competencia, periodo)), await repo.regrasIcms(grupoIcms(empresa?.regime)))
      : montarRelatorioProdutos(await repo.relatorioProdutos(empresaId, competencia, periodo, cfopFiltro));
  // Opções do filtro "CFOP de entrada" do relatório por produto (15/10).
  if (qual === 'produtos') rel = { ...rel, cfopsDoPeriodo: await repo.cfopsDoPeriodo(empresaId, competencia, periodo) };

  // Produtos marcados "não fechou" no mês (28/09). Com soNaoFechou=1, o relatório
  // (e a planilha) vem só com eles - o "relatório do que não fechou".
  let naoFecharam = 0;
  if (qual === 'produtos' && competencia && /^\d{4}-\d{2}$/.test(competencia)) {
    const marcas = await repo.produtosQueNaoFecharam(empresaId, competencia);
    const linhas = rel.linhas.map((l: any) => {
      const m = marcas.get(chaveProduto(l.descricao, l.unidade));
      return m ? { ...l, naoFechou: true, naoFechouPor: m.por, naoFechouEm: m.em } : { ...l, naoFechou: false };
    });
    naoFecharam = linhas.filter((l: any) => l.naoFechou).length;
    if (c.req.query('soNaoFechou') === '1') {
      const so = linhas.filter((l: any) => l.naoFechou);
      const soma = (k: string) => so.reduce((t: number, l: any) => t + Number(l[k] ?? 0), 0);
      rel = { linhas: so, totais: { itens: soma('itens'), conferidos: soma('conferidos'), valor: Math.round(soma('valor') * 100) / 100 } };
    } else {
      rel = { ...rel, linhas };
    }
  }

  if (csv) {
    const doCfop = qual === 'produtos' && cfopFiltro ? `-cfop-${cfopFiltro.replace(/\D/g, '') || 'sem'}` : '';
    return csvResposta(qual === 'cfop' ? csvCfop(rel as any) : csvProdutos(rel as any), `relatorio-${qual}-${sufixo}${doCfop}.csv`);
  }
  // 22/10: o segmento da empresa e os CFOPs que não combinam com ele, para a linha avisar.
  const segmento = await repo.segmentoDaEmpresa(empresaId);
  return c.json({ competencia: competencia ?? null, periodo: periodo ?? null, canceladas, estornos, naoFecharam, segmento, ...rel });
});

/** Auditoria: mesmo produto, mesmo fornecedor, mesma operação, CFOPs diferentes (15/10). Só leitura. */
app.get('/api/empresas/:id/auditoria/divergencias', async (c) => {
  exigir(c.get('sessao'), 'notas.visualizar');
  const competencia = c.req.query('competencia') || undefined;
  if (competencia && !/^\d{4}(-\d{2})?$/.test(competencia)) return c.json({ erro: 'competência inválida' }, 400);
  return c.json({ competencia: competencia ?? null, grupos: await c.get('repo').divergencias(c.req.param('id'), competencia) });
});

/**
 * Nome que veio de OUTRO produto pelo NCM (15/10, Fanta/Sprite/Coca Zero da Cucina).
 * GET mostra, item por item, o nome de agora e o nome certo; POST corrige todos, com
 * cada troca na trilha. Só o nome muda: conferido continua conferido, CFOP fica.
 */
app.get('/api/empresas/:id/nomes-de-outro-produto', async (c) => {
  exigir(c.get('sessao'), 'notas.visualizar');
  const itens = await c.get('repo').nomesDeOutroProduto(c.req.param('id'));
  return c.json({ itens, trocamNome: itens.filter((x: any) => x.trocaNome).length });
});

app.post('/api/empresas/:id/nomes-de-outro-produto/corrigir', async (c) => {
  exigir(c.get('sessao'), 'notas.visualizar');
  exigir(c.get('sessao'), 'notas.editar_descricao');
  return c.json({ ok: true, ...(await c.get('repo').corrigirNomesDeOutroProduto(c.req.param('id'))) });
});

/** Verificação completa dos nomes da empresa (15/10): só leitura. Ver Repo.verificarNomes. */
app.get('/api/empresas/:id/nomes/verificacao', async (c) => {
  exigir(c.get('sessao'), 'notas.visualizar');
  return c.json(await c.get('repo').verificarNomes(c.req.param('id')));
});

/** Regras de ICMS por CFOP (28/09, planilha da Taís): uma por grupo de regime desde 13/10 (grupoIcms). */
app.get('/api/regras-icms', async (c) => {
  exigir(c.get('sessao'), 'notas.visualizar');
  return c.json({ regras: await c.get('repo').listarRegrasIcms() });
});

app.put('/api/regras-icms/:cfop', async (c) => {
  // Muda como o relatório das empresas de um regime mostra base e ICMS: é decisão de quem administra.
  exigir(c.get('sessao'), 'empresas.editar');
  const cfop = c.req.param('cfop');
  if (!/^[123]\d{3}$/.test(cfop)) return c.json({ erro: 'CFOP de entrada inválido (1xxx, 2xxx ou 3xxx)' }, 400);
  const { regra, grupo } = z.object({
    regra: z.enum(['manter', 'outras']),
    grupo: z.enum(['presumido', 'simples', 'simples_fora']),
  }).parse(await c.req.json());
  const mudou = await c.get('repo').definirRegraIcms(grupo, cfop, regra);
  return c.json({ ok: true, mudou });
});

// ------------------------------------------------------------------ certificados A1

/**
 * Certificados A1 da captura no SAT (29/09). O .pfx é lido na memória desta
 * requisição, a chave vai direto para o cofre mTLS da Cloudflare e nada dela é
 * gravado aqui. Pede a senha de quem age, como as outras ações de administrador.
 */
app.get('/api/certificados', async (c) => {
  exigir(c.get('sessao'), 'certificados.gerenciar');
  return c.json({
    configurado: !!ponteConfigurada(c.env as unknown as AmbienteCaptura) || !!(c.env.CF_ACCOUNT_ID && c.env.CF_API_TOKEN),
    certificados: await c.get('repo').listarCertificados(),
  });
});

app.post('/api/certificados', async (c) => {
  const s = c.get('sessao');
  exigir(s, 'certificados.gerenciar');
  const ponte = ponteConfigurada(c.env as unknown as AmbienteCaptura);
  if (!ponte && (!c.env.CF_ACCOUNT_ID || !c.env.CF_API_TOKEN)) {
    return c.json({ erro: 'O cofre de certificados ainda não foi ligado. Fale com a Planee.' }, 503);
  }
  const form = await c.req.formData();
  const arquivo = form.get('arquivo') as unknown;
  const senha = String(form.get('senha') ?? '');
  const minhaSenha = String(form.get('minhaSenha') ?? '');
  const nome = String(form.get('nome') ?? '').trim().slice(0, 60);
  if (!arquivo || typeof arquivo === 'string' || typeof (arquivo as Blob).arrayBuffer !== 'function') {
    return c.json({ erro: 'escolha o arquivo do certificado (.pfx)' }, 400);
  }
  if (!senha) return c.json({ erro: 'informe a senha do certificado' }, 400);
  if (!(await reautenticar(c.env.DB, s.usuarioId, minhaSenha))) {
    return c.json({ erro: 'confirme a SUA senha do sistema para enviar o certificado' }, 400);
  }
  const repo = c.get('repo');
  let cert;
  try {
    cert = lerPfx(new Uint8Array(await (arquivo as Blob).arrayBuffer()), senha);
  } catch (e) {
    if (e instanceof ErroCertificado) return c.json({ erro: e.message }, 400);
    throw e;
  }
  if (!cert.icpBrasil) return c.json({ erro: 'Este certificado não é ICP-Brasil. A SEF só aceita e-CNPJ ou e-CPF ICP-Brasil.' }, 400);
  if (cert.tipo === 'outro') return c.json({ erro: 'Não reconheci o CNPJ/CPF do titular. Envie o e-CNPJ do escritório ou o e-CPF da contadora.' }, 400);
  if (new Date(cert.validoAte).getTime() < Date.now()) {
    return c.json({ erro: `Este certificado venceu em ${cert.validoAte.slice(0, 10).split('-').reverse().join('/')}.` }, 400);
  }
  // O mesmo certificado já enviado ao cofre da Cloudflare (29/09) pode ser enviado de
  // novo para o intermediário: o antigo sai da lista, substituído (01/10).
  const repetido = await repo.certificadoPorSerial(cert.serial);
  if (repetido && (repetido.guardado_em === 'ponte' || !ponte)) return c.json({ erro: 'Este certificado já foi enviado.' }, 409);

  const rotulo = nome || cert.titular;
  let cloudflareId = '';
  let id: string;
  if (ponte) {
    id = repo.novoId();
    try {
      await enviarParaPonte(c.env as unknown as AmbienteCaptura, id, { certificados: cert.certificadosPem, chave: cert.chavePem });
    } catch (e) {
      if (e instanceof ErroSef) return c.json({ erro: e.message }, 502);
      throw e;
    }
    await repo.gravarCertificado({
      id, guardadoEm: 'ponte', nome: rotulo, titular: cert.titular, documento: cert.documento, tipo: cert.tipo,
      emissor: cert.emissor, serial: cert.serial, validoDe: cert.validoDe, validoAte: cert.validoAte, cloudflareId: '',
    });
    if (repetido) await repo.removerCertificado(repetido.id);
  } else {
    try {
      cloudflareId = await enviarParaCloudflare(
        { contaId: c.env.CF_ACCOUNT_ID!, token: c.env.CF_API_TOKEN! },
        `alfa-fiscal ${rotulo}`.slice(0, 100),
        cert,
      );
    } catch (e) {
      if (e instanceof ErroCertificado) return c.json({ erro: e.message }, 502);
      throw e;
    }
    id = await repo.gravarCertificado({
      nome: rotulo, titular: cert.titular, documento: cert.documento, tipo: cert.tipo, emissor: cert.emissor,
      serial: cert.serial, validoDe: cert.validoDe, validoAte: cert.validoAte, cloudflareId,
    });
  }
  // A chave privada não sai desta função: nem na resposta, nem em log.
  return c.json({
    ok: true, id, nome: rotulo, titular: cert.titular, documento: cert.documento, tipo: cert.tipo,
    validoAte: cert.validoAte, cloudflareId,
  });
});

app.delete('/api/certificados/:id', async (c) => {
  const s = c.get('sessao');
  exigir(s, 'certificados.gerenciar');
  const { minhaSenha } = z.object({ minhaSenha: z.string().min(1) }).parse(await c.req.json());
  if (!(await reautenticar(c.env.DB, s.usuarioId, minhaSenha))) {
    return c.json({ erro: 'confirme a SUA senha do sistema para remover o certificado' }, 400);
  }
  const repo = c.get('repo');
  const cert = await repo.obterCertificado(c.req.param('id'));
  if (!cert) return c.json({ erro: 'certificado não encontrado' }, 404);
  if (cert.guardado_em === 'ponte') {
    try {
      await removerDaPonte(c.env as unknown as AmbienteCaptura, cert.id);
    } catch (e) {
      if (e instanceof ErroSef) return c.json({ erro: e.message }, 502);
      throw e;
    }
  } else if (c.env.CF_ACCOUNT_ID && c.env.CF_API_TOKEN) {
    try {
      await removerDaCloudflare({ contaId: c.env.CF_ACCOUNT_ID, token: c.env.CF_API_TOKEN }, cert.cloudflare_id);
    } catch (e) {
      if (e instanceof ErroCertificado) return c.json({ erro: e.message }, 502);
      throw e;
    }
  }
  await repo.removerCertificado(cert.id);
  return c.json({ ok: true });
});

// ------------------------------------------------------------------ busca na SEF

/**
 * Busca de notas na SEF/SC, manual e por período (30/09). Ver src/captura/captura.ts.
 * Buscar e importar usam a permissão de importar; testar a conexão e ver o
 * histórico, a do administrador.
 */
const certificadosDaBusca = async (repo: Repo, env: AmbienteCaptura) =>
  (await repo.listarCertificados()).map((x) => ({
    id: x.id, nome: x.nome, titular: x.titular, tipo: x.tipo, valido_ate: x.valido_ate,
    ligado: !!buscaComCertificado(env, x),
  }));

app.get('/api/empresas/:id/sef', async (c) => {
  exigir(c.get('sessao'), 'notas.importar');
  const repo = c.get('repo');
  const empresaId = c.req.param('id');
  if (!(await repo.obterEmpresa(empresaId))) return c.json({ erro: 'empresa não encontrada' }, 404);
  const e = await repo.estadoSef(empresaId);
  return c.json({
    certificados: await certificadosDaBusca(repo, c.env as unknown as AmbienteCaptura),
    estado: e ? {
      certificadoId: e.certificado_id, certificadoConfirmado: e.certificado_confirmado_em ? e.certificado_id : null,
      liberadaEm: e.proxima_consulta, ultimaConsulta: e.ultima_consulta,
      ultimoMotivo: e.ultimo_motivo, ultimoErro: e.ultimo_erro, naCaixa: e.na_caixa,
    } : null,
    automatica: e ? {
      ligada: !!e.auto_ligada, desde: e.auto_desde, ligadaEm: e.auto_ligada_em,
      ligadaPor: e.auto_ligada_por ? (await c.env.DB.prepare('SELECT nome FROM usuarios WHERE id = ? AND tenant_id = ?')
        .bind(e.auto_ligada_por, c.get('sessao').tenantId).first<{ nome: string }>())?.nome ?? null : null,
      ultima: e.auto_ultima, resultado: e.auto_ultimo_resultado,
    } : { ligada: false, desde: null, ligadaEm: null, ligadaPor: null, ultima: null, resultado: null },
    ...(await situacaoDosMeses(repo, empresaId)),
  });
});

/** Até que dia a SEF já entregou tudo e a situação de cada mês (13/10). */
async function situacaoDosMeses(repo: Repo, empresaId: string) {
  const mov = await repo.movimentoPorMes(empresaId);
  return { cobertura: coberturaDaSef(mov.primeiraConsulta, mov.completoEm), meses: mesesDaSef(mov) };
}

/**
 * Liga ou desliga a busca automática da empresa (01/10). Quem liga é em nome de quem
 * o cron importa depois — por isso exige a permissão de importar.
 */
app.post('/api/empresas/:id/sef/automatica', async (c) => {
  exigir(c.get('sessao'), 'notas.importar');
  const corpo = z.object({
    ligada: z.boolean(),
    desde: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  }).parse(await c.req.json());
  const repo = c.get('repo');
  const empresaId = c.req.param('id');
  if (!(await repo.obterEmpresa(empresaId))) return c.json({ erro: 'empresa não encontrada' }, 404);
  if (corpo.ligada && !corpo.desde) return c.json({ erro: 'Escolha a data de início da busca automática.' }, 400);
  await repo.configurarBuscaAutomatica(empresaId, corpo.ligada, corpo.ligada ? corpo.desde! : null);
  return c.json({ ok: true });
});

app.post('/api/empresas/:id/sef/consultar', async (c) => {
  exigir(c.get('sessao'), 'notas.importar');
  const corpo = z.object({
    de: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    ate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    certificadoId: z.string().min(1).max(64).nullable().optional(),
  }).parse(await c.req.json());
  if (corpo.de > corpo.ate) return c.json({ erro: 'a data inicial é depois da final' }, 400);
  const repo = c.get('repo');
  const env = c.env as unknown as AmbienteCaptura;
  const empresaId = c.req.param('id');
  const empresa = await repo.obterEmpresa(empresaId);
  if (!empresa) return c.json({ erro: 'empresa não encontrada' }, 404);

  const certs = await repo.listarCertificados();
  if (!certs.length) return c.json({ erro: 'Nenhum certificado no cofre. Envie o A1 em Administração › Certificados.' }, 400);
  // Escolhido à mão: só ele. Sem escolha: todos, o que já funcionou para a empresa primeiro.
  let candidatos = certs;
  if (corpo.certificadoId) {
    const escolhido = certs.find((x) => x.id === corpo.certificadoId);
    if (!escolhido) return c.json({ erro: 'Certificado não encontrado.' }, 400);
    candidatos = [escolhido];
  } else {
    const preferido = (await repo.estadoSef(empresaId))?.certificado_id;
    candidatos = [...certs].sort((a, b) => Number(b.id === preferido) - Number(a.id === preferido));
  }

  const download = await baixarDaSef(env, repo, empresa, candidatos);
  const canceladas = await aplicarEventosDaCaixa(env, repo, empresaId);
  const notas = (await repo.notasDaCaixa(empresaId, { de: corpo.de, ate: corpo.ate })).map((n) => ({
    chave: n.chave, numero: n.numero, fornecedor: n.emit_nome, cnpj: n.emit_cnpj, emissao: n.dh_emi, valor: n.valor,
    noSistema: !!n.nota_id, cancelada: !!n.cancelada,
  }));
  const { cobertura } = await situacaoDosMeses(repo, empresaId);
  return c.json({ download, canceladasAplicadas: canceladas, notas, cobertura });
});

app.post('/api/empresas/:id/sef/importar', async (c) => {
  exigir(c.get('sessao'), 'notas.importar');
  const corpo = z.object({
    chaves: z.array(z.string().regex(/^[0-9A-Z]{44}$/)).min(1).max(20),
    envio: z.string().regex(/^[A-Za-z0-9-]{8,64}$/).nullable().optional(),
  }).parse(await c.req.json());
  const repo = c.get('repo');
  const empresaId = c.req.param('id');
  if (!(await repo.obterEmpresa(empresaId))) return c.json({ erro: 'empresa não encontrada' }, 404);
  return c.json(await importarDaCaixa(c.env as unknown as AmbienteCaptura, repo, empresaId, corpo.chaves, corpo.envio ?? null));
});

app.get('/api/captura', async (c) => {
  exigir(c.get('sessao'), 'captura.gerenciar');
  const repo = c.get('repo');
  return c.json({
    certificados: await certificadosDaBusca(repo, c.env as unknown as AmbienteCaptura),
    buscas: await repo.historicoSef(),
  });
});

/**
 * Base nacional da NFS-e (ADN) pelo intermediário, com o certificado guardado nele.
 *
 * 16/11 (Mateus): teste para ver se as notas aparecem lá. 18/11 (Mateus): "tem que liberar
 * pra o chat do cartório conseguir usar o certificado também" - e "precisamos fazer isso
 * logo". O caminho mais rápido é este: a consulta passa pelo site, por quem administra a
 * captura, e o token do intermediário nunca sai do servidor. O primeiro teste (NSU 0, sem
 * parâmetro) voltou REJEICAO sem dizer por quê; por isso o NSU, o CNPJ consultado e o lote
 * agora vêm do pedido.
 *
 * 18/11, à tarde (Mateus, pelo chat do cartório): a serventia está no CPF do titular, não
 * num CNPJ, e desde 01/11/2026 a NFS-e aceita consulta em nome de quem deu procuração. Para
 * testar isso a consulta passa a aceitar um CPF. Duas escolhas de propósito:
 *   - o CPF vem no cabeçalho `x-consulta-cpf`, nunca no endereço: é dado pessoal, e endereço
 *     fica em histórico e em log. Na trilha e nas respostas ele sai mascarado;
 *   - o manual do ADN só documenta `cnpjConsulta` e não diz como se indica um CPF. Por isso
 *     o NOME do parâmetro vem do pedido (`?param=`, só letras; padrão `cpfConsulta`), para
 *     dar para testar sem publicar de novo a cada tentativa.
 *
 * Só consulta (GET em /contribuintes/DFe). Cada consulta fica na trilha.
 */
function lerPedidoAdn(c: any): PedidoAdn | { erro: string } {
  const certId = c.req.param('certId');
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(certId)) return { erro: 'certificado inválido' };
  const nsu = (c.req.query('nsu') ?? '0').trim();
  if (!/^\d{1,20}$/.test(nsu)) return { erro: 'NSU inválido (só números)' };
  const cnpj = (c.req.query('cnpj') ?? '').replace(/\D/g, '');
  if (cnpj && cnpj.length !== 14) return { erro: 'CNPJ inválido (14 números)' };
  const lote = ['1', 'true', 'sim'].includes(String(c.req.query('lote') ?? '').toLowerCase());
  const cpf = (c.req.header('x-consulta-cpf') ?? '').replace(/\D/g, '');
  if (!cpf) return { certId, nsu: String(BigInt(nsu)), cnpj: cnpj || undefined, lote };
  if (!cpfValido(cpf)) return { erro: 'CPF inválido' };
  if (cnpj) return { erro: 'informe o CNPJ ou o CPF, não os dois' };
  const parametroCpf = (c.req.query('param') ?? 'cpfConsulta').trim();
  if (!/^[A-Za-z]{3,40}$/.test(parametroCpf)) return { erro: 'nome de parâmetro inválido (só letras)' };
  return { certId, nsu: String(BigInt(nsu)), cpf, parametroCpf, lote };
}
async function consultarAdn(c: any, pedido: PedidoAdn) {
  const p = ponteConfigurada(c.env as unknown as AmbienteCaptura);
  if (!p) return null;
  // A chamada em si mora em src/captura/adn.ts; o caminho volta com o CPF mascarado.
  const r = await chamarAdn(p, pedido);
  const repo = c.get('repo');
  await repo.auditoria().registrar({
    tenantId: repo.contexto.sessao.tenantId, usuarioId: repo.contexto.sessao.usuarioId, usuarioEmail: repo.contexto.sessao.email,
    acao: 'exportar', entidade: 'certificado', entidadeId: pedido.certId,
    valorDepois: `consulta ADN · NSU ${pedido.nsu}${pedido.cnpj ? ` · CNPJ ${pedido.cnpj}` : ''}`
      + `${pedido.cpf ? ` · CPF ${mascararCpf(pedido.cpf)} (${pedido.parametroCpf})` : ''}${pedido.lote ? ' · lote' : ''} · HTTP ${r.status}`,
    origem: 'manual', ip: repo.contexto.ip, requestId: repo.contexto.requestId,
  });
  return r;
}

/** O resumo: código HTTP, quantos documentos, o prestador das primeiras notas e o maior NSU. */
app.get('/api/captura/adn-teste/:certId', async (c) => {
  exigir(c.get('sessao'), 'captura.gerenciar');
  const pedido = lerPedidoAdn(c);
  if ('erro' in pedido) return c.json(pedido, 400);
  const r = await consultarAdn(c, pedido);
  if (!r) return c.json({ erro: 'o intermediário não está configurado' }, 400);
  return c.json(await resumirRespostaAdn(r.status, r.caminho, r.texto));
});

/**
 * A resposta inteira do ADN (18/11, para o chat do cartório usar o certificado): o JSON
 * como veio, com os documentos (o XML de cada nota vem em base64 compactado, como o ADN
 * manda). Mesmos parâmetros do teste: ?nsu=&cnpj=&lote=1, ou o CPF no cabeçalho
 * `x-consulta-cpf` (com `?param=` para o nome do parâmetro, se não for `cpfConsulta`).
 */
app.get('/api/captura/adn/:certId', async (c) => {
  exigir(c.get('sessao'), 'captura.gerenciar');
  const pedido = lerPedidoAdn(c);
  if ('erro' in pedido) return c.json(pedido, 400);
  const r = await consultarAdn(c, pedido);
  if (!r) return c.json({ erro: 'o intermediário não está configurado' }, 400);
  let resposta: unknown = r.texto;
  try { resposta = JSON.parse(r.texto); } catch { /* não é JSON: vai como texto */ }
  return c.json({ status: r.status, caminho: r.caminho, resposta });
});

app.post('/api/captura/testar', async (c) => {
  exigir(c.get('sessao'), 'captura.gerenciar');
  const { certificadoId } = z.object({ certificadoId: z.string().min(1).max(64) }).parse(await c.req.json());
  const cert = await c.get('repo').obterCertificado(certificadoId);
  if (!cert) return c.json({ erro: 'certificado não encontrado' }, 404);
  return c.json(await testarConexao(c.env as unknown as AmbienteCaptura, cert));
});

/**
 * Conferência com o Questor (02/10, pedido da Taís): ela sobe o PDF do relatório
 * "Totais ICMS por Produto" do Questor e o sistema aponta, produto por produto, o
 * que não bate com o nosso relatório por produto. O PDF é aberto no navegador; aqui
 * chega o texto dele. Nada é guardado. Ver src/relatorios/questor.ts.
 */
app.post('/api/empresas/:id/relatorios/produtos/questor', async (c) => {
  exigir(c.get('sessao'), 'notas.visualizar');
  const repo = c.get('repo');
  const empresaId = c.req.param('id');
  const empresa = await repo.obterEmpresa(empresaId);
  if (!empresa) return c.json({ erro: 'empresa não encontrada' }, 404);
  // O navegador abre o PDF e manda os pedaços de texto com a posição (ver lerPaginasQuestor).
  const corpo = z.object({
    paginas: z.array(z.array(z.object({
      str: z.string().max(2000), x: z.number(), y: z.number(), largura: z.number().optional(),
    })).max(20000)).min(1).max(300),
  }).safeParse(await c.req.json().catch(() => null));
  if (!corpo.success) return c.json({ erro: 'Não consegui ler o PDF do Questor. Escolha o arquivo de novo.' }, 400);

  let q;
  try {
    q = lerPaginasQuestor(corpo.data.paginas);
  } catch (e) {
    if (e instanceof ErroQuestor) return c.json({ erro: e.message }, 400);
    throw e;
  }
  const doc = (v: unknown) => String(v ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '');
  if (q.cnpj && doc(empresa.cnpj) && q.cnpj !== doc(empresa.cnpj)) {
    const outra = await repo.empresaPorCnpj(q.cnpj);
    return c.json({
      erro: `Este relatório do Questor é de outra empresa (CNPJ ${q.cnpj.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5')}`
        + `${outra ? `, ${outra.razao_social}` : q.empresa ? `, ${q.empresa}` : ''}), não de ${empresa.razao_social}. `
        + (outra ? 'Troque a empresa no topo e suba de novo.' : 'Confira o arquivo.'),
    }, 400);
  }
  // Mês inteiro: é assim que o nosso relatório por produto é tirado.
  const ultimoDia = (iso: string) => new Date(Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)), 0)).toISOString().slice(0, 10);
  if (!q.de.endsWith('-01') || q.ate !== ultimoDia(q.de)) {
    const br = (d: string) => d.split('-').reverse().join('/');
    return c.json({
      erro: `O relatório do Questor é de ${br(q.de)} a ${br(q.ate)}. A conferência é por mês fechado: `
        + 'tire o relatório do dia 1º ao último dia do mês.',
    }, 400);
  }
  const competencia = q.de.slice(0, 7);
  const itens = (await repo.itensParaConferencia(empresaId, competencia)).map((i: any) => ({
    original: String(i.original ?? ''), padronizado: String(i.padronizado ?? ''), unidade: String(i.unidade ?? ''),
    ncm: String(i.ncm ?? ''), quantidade: Number(i.quantidade ?? 0), valor: Number(i.valor ?? 0),
    nota: String(i.nota ?? ''), fornecedor: String(i.fornecedor ?? ''),
  }));
  if (!itens.length) {
    return c.json({ erro: `Não há notas de ${competencia.slice(5)}/${competencia.slice(0, 4)} desta empresa no Alfa Fiscal para comparar.` }, 400);
  }
  return c.json({
    competencia,
    questor: { empresa: q.empresa, cnpj: q.cnpj, de: q.de, ate: q.ate, total: q.total, produtos: q.linhas.length },
    ...conferirComQuestor(q.linhas, itens),
  });
});

// ------------------------------------------------------------------ antecipação e DIFAL

/**
 * Antecipação de ICMS e DIFAL, primeira parte (09/10): as notas candidatas do mês, a
 * marca da contadora (fica / não fica) e o relatório para o cliente com os PDFs.
 * Sem cálculo de guia ainda. Ver src/relatorios/apuracao.ts.
 */
async function candidatasDaApuracao(c: any, empresaId: string, tipo: TipoApuracao, competencia: string) {
  const repo = c.get('repo') as Repo;
  const empresa = await repo.obterEmpresa(empresaId);
  if (!empresa) return null;
  const crit = CRITERIOS[tipo];
  let aviso: string | null = null;
  let bloqueada = false;
  if (tipo === 'antecipacao') {
    if (!empresa.regime) aviso = 'O regime tributário desta empresa não está preenchido. A antecipação só vale para empresas do Simples: confira o cadastro.';
    else if (!ehSimples(empresa.regime)) { aviso = 'Esta empresa não é do Simples Nacional: não tem antecipação.'; bloqueada = true; }
  }
  await garantirValoresFiscais(c, empresaId, competencia);
  const itens = bloqueada ? [] : await repo.itensParaApuracao(empresaId, competencia, crit.cfops);
  const r = montarCandidatas(tipo, itens, await repo.marcasApuracao(empresaId, tipo, competencia), { ufEmpresa: empresa.uf ?? null });
  return { empresa, criterio: crit, aviso, ...r, brutos: itens };
}

const competenciaValida = (v: string | undefined) => !!v && /^\d{4}-\d{2}$/.test(v);

app.get('/api/empresas/:id/apuracao/:tipo', async (c) => {
  exigir(c.get('sessao'), 'notas.visualizar');
  const tipo = c.req.param('tipo');
  if (!ehTipoApuracao(tipo)) return c.json({ erro: 'tipo desconhecido' }, 404);
  const competencia = c.req.query('competencia');
  if (!competenciaValida(competencia)) return c.json({ erro: 'escolha o mês (AAAA-MM)' }, 400);
  const r = await candidatasDaApuracao(c, c.req.param('id'), tipo, competencia!);
  if (!r) return c.json({ erro: 'empresa não encontrada' }, 404);
  const { empresa, brutos: _brutos, ...resto } = r;
  return c.json({ tipo, competencia, regime: empresa.regime ?? null, ...resto });
});

/**
 * DIFAL de uma nota pelo simulador do ITCNET (09/11, pedido do Mateus). Para cada item
 * da nota que entra no DIFAL, preenche o simulador com os valores do XML e traz o
 * resultado. Desde 16/12 (Taís: "na antecipação precisa ter também... que nem tem ali no
 * Difal") vale igual para a antecipação. Nada é gravado: o cálculo volta para a tela. Ver src/relatorios/itc.ts.
 */
app.post('/api/empresas/:id/apuracao/:tipo/itc', async (c) => {
  exigir(c.get('sessao'), 'notas.editar_escrituracao');
  const tipo = c.req.param('tipo');
  if (!ehTipoApuracao(tipo)) return c.json({ erro: 'tipo desconhecido' }, 404);
  const corpo = z.object({
    competencia: z.string().regex(/^\d{4}-\d{2}$/),
    notaId: z.string().min(1),
    aliquotaInterna: z.number().min(1).max(40).default(17),
  }).safeParse(await c.req.json().catch(() => null));
  if (!corpo.success) return c.json({ erro: 'Escolha o mês, a nota e a alíquota interna.' }, 400);
  if (!c.env.ITC_USUARIO || !c.env.ITC_SENHA) {
    return c.json({ erro: 'O robô do ITC ainda não está configurado: falta cadastrar o login do ITCNET (ITC_USUARIO e ITC_SENHA) nos segredos do Cloudflare.' }, 400);
  }
  const r = await candidatasDaApuracao(c, c.req.param('id'), tipo, corpo.data.competencia);
  if (!r) return c.json({ erro: 'empresa não encontrada' }, 404);
  const nota = r.notas.find((n) => n.notaId === corpo.data.notaId);
  if (!nota) return c.json({ erro: `Esta nota não está entre as da ${tipo === 'difal' ? 'DIFAL' : 'antecipação'} deste mês.` }, 404);
  const entram = new Set(nota.itens.map((i) => i.nItem));
  // Alíquota interestadual de cada item: a da nota ou, sem ICMS (Simples de fora), 12%.
  const daNota = new Map(nota.itens.map((i) => [i.nItem, i]));
  const itens = r.brutos.filter((i: any) => i.nota_id === nota.notaId && entram.has(Number(i.n_item)));
  if (itens.length > 200) return c.json({ erro: 'Nota com mais de 200 itens: calcule no ITC à mão.' }, 400);

  const itc = new SessaoItc(c.env.ITC_USUARIO, c.env.ITC_SENHA);
  const n = (v: unknown) => Number(v ?? 0) || 0;
  const cent = (v: number) => Math.round(v * 100) / 100;
  const saida: (ResultadoItc & { nItem: number; descricao: string; aliquota: number; icmsNota: number; semIcms?: boolean })[] = [];
  try {
    for (const i of itens) {
      const item = {
        valorProduto: n(i.valor_produto), frete: n(i.frete), seguro: n(i.seguro), outras: n(i.outras),
        desconto: n(i.desconto), ipi: n(i.ipi), base: n(i.base), icms: n(i.icms),
      };
      const cand = daNota.get(Number(i.n_item));
      const aliquota = cand?.semIcms ? cand.aliquota : aliquotaInterestadual(item.base, item.icms);
      const res = await itc.simular(camposDoItem(item, corpo.data.aliquotaInterna, aliquota));
      saida.push({
        nItem: Number(i.n_item), descricao: i.descricao, aliquota,
        icmsNota: item.icms, ...res, ...(cand?.semIcms ? { semIcms: true } : {}),
      });
    }
  } catch (e) {
    if (e instanceof ErroItc) return c.json({ erro: e.message }, 502);
    console.error('itc', e);
    return c.json({ erro: 'Não consegui falar com o ITC agora. Tente de novo em alguns minutos.' }, 502);
  }
  const soma = (k: 'difal' | 'fcp' | 'total' | 'icmsNota' | 'icmsProprio' | 'baseDifal') => cent(saida.reduce((t, x) => t + x[k], 0));
  return c.json({
    notaId: nota.notaId, aliquotaInterna: corpo.data.aliquotaInterna, itens: saida,
    total: { difal: soma('difal'), fcp: soma('fcp'), total: soma('total'), icmsNota: soma('icmsNota'), icmsItc: soma('icmsProprio'), baseDifal: soma('baseDifal') },
  });
});

app.put('/api/empresas/:id/apuracao/:tipo/:notaId', async (c) => {
  // Decidir se a nota entra na antecipação/DIFAL é decisão fiscal: a mesma permissão da escrituração.
  exigir(c.get('sessao'), 'notas.editar_escrituracao');
  const tipo = c.req.param('tipo');
  if (!ehTipoApuracao(tipo)) return c.json({ erro: 'tipo desconhecido' }, 404);
  const { situacao } = z.object({ situacao: z.enum(['fica', 'sai']).nullable() }).parse(await c.req.json());
  const ok = await c.get('repo').marcarApuracao(c.req.param('id'), tipo, c.req.param('notaId'), situacao);
  if (!ok) return c.json({ erro: 'nota não encontrada nesta empresa' }, 404);
  return c.json({ ok: true });
});

/**
 * O relatório para o cliente: uma folha de resumo com as notas que ficam e, depois,
 * o DANFE de cada uma. Página pronta para "Salvar como PDF" — um arquivo só.
 */
app.get('/api/empresas/:id/apuracao/:tipo/relatorio', async (c) => {
  exigir(c.get('sessao'), 'notas.visualizar');
  const tipo = c.req.param('tipo');
  if (!ehTipoApuracao(tipo)) return c.text('Tipo desconhecido.', 404);
  const competencia = c.req.query('competencia');
  if (!competenciaValida(competencia)) return c.text('Escolha o mês.', 400);
  const r = await candidatasDaApuracao(c, c.req.param('id'), tipo, competencia!);
  if (!r) return c.text('Empresa não encontrada.', 404);
  const fica = r.notas.filter((n) => n.situacao === 'fica');
  const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (x) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[x]!);
  const moeda = (v: number) => Number(v ?? 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const data = (iso: string) => (iso ?? '').slice(0, 10).split('-').reverse().join('/');
  const cnpj = (d: string) => String(d ?? '').replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
  const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
  const mes = `${MESES[Number(competencia!.slice(5)) - 1]} de ${competencia!.slice(0, 4)}`;

  const folhas: string[] = [];
  const semXml: string[] = [];
  for (const n of fica) {
    const nota = await c.get('repo').obterNotaComItens(n.notaId);
    const obj = nota?.nota.r2_original ? await c.env.XML_ORIGINAL.get(nota.nota.r2_original) : null;
    if (!obj) { semXml.push(n.numero); continue; }
    folhas.push(danfeFolha(lerNotaOriginal(await obj.text())));
  }
  const linhas = fica.map((n) => `<tr><td>${esc(n.numero)}</td><td>${esc(data(n.emissao))}</td><td>${esc(n.fornecedor)}<br><small>${esc(cnpj(n.cnpj ?? ''))}</small></td>
    <td>${esc(n.uf)}</td><td>${esc(n.cfops.join(', '))}</td><td>${esc(n.aliquotas.map((a) => a + '%').join(', '))}</td>
    <td class="n">${moeda(n.valorContabil)}</td><td class="n">${moeda(n.base)}</td><td class="n">${moeda(n.icms)}</td></tr>`).join('');
  const t = { vc: fica.reduce((s, n) => s + n.valorContabil, 0), b: fica.reduce((s, n) => s + n.base, 0), i: fica.reduce((s, n) => s + n.icms, 0) };
  const html = `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8">
<title>${esc(r.criterio.nome)} - ${esc(r.empresa.razao_social)} - ${esc(competencia)}</title>
<style>${DANFE_CSS}
  .resumo { font: 11px/1.4 Arial, Helvetica, sans-serif; padding: 6mm 4mm; }
  .resumo h1 { font-size: 17px; margin: 0 0 2px; }
  .resumo h2 { font-size: 13px; margin: 0 0 10px; font-weight: normal; }
  .resumo table th, .resumo table td { font-size: 9.5px; padding: 3px 4px; }
  .resumo tfoot td { font-weight: bold; }
  .resumo .nota-rodape { margin-top: 10px; font-size: 9px; color: #444; }
</style></head>
<body>
<div class="barra">
  <button type="button" onclick="window.print()">Salvar em PDF / imprimir</button>
  <span>Resumo + ${folhas.length} nota(s). Na janela que abrir, escolha <b>“Salvar como PDF”</b>.</span>
</div>
<div class="folha resumo">
  <h1>${esc(r.criterio.nome)} — ${esc(mes)}</h1>
  <h2>${esc(r.empresa.razao_social)} · CNPJ ${esc(cnpj(r.empresa.cnpj))}</h2>
  ${fica.length ? `<table><thead><tr><th>Nota</th><th>Emissão</th><th>Fornecedor</th><th>UF</th><th>CFOP</th><th>Alíq. ICMS</th>
    <th>Valor contábil</th><th>Base ICMS</th><th>ICMS da nota</th></tr></thead><tbody>${linhas}</tbody>
    <tfoot><tr><td colspan="6">Total · ${fica.length} nota(s)</td><td class="n">${moeda(t.vc)}</td><td class="n">${moeda(t.b)}</td><td class="n">${moeda(t.i)}</td></tr></tfoot></table>`
    : '<p>Nenhuma nota marcada para este mês.</p>'}
  <p class="nota-rodape">Valores somente dos itens que entram (${esc(r.criterio.descricao)}).${semXml.length ? ` Sem o XML guardado (PDF não incluído): nota(s) ${esc(semXml.join(', '))}.` : ''}</p>
</div>
${folhas.join('\n')}
</body></html>`;
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
});

/** Marca/desmarca um produto do relatório como "não fechou" (28/09). */
app.put('/api/empresas/:id/relatorios/produtos/marca', async (c) => {
  // Anotação de conferência, não dado fiscal - mas é trabalho gravado: pede poder editar nota.
  exigir(c.get('sessao'), 'notas.visualizar');
  exigirAlguma(c.get('sessao'), EDITAR_NOTA);
  const corpo = z.object({
    competencia: z.string().regex(/^\d{4}-\d{2}$/),
    descricao: z.string().min(1).max(300),
    unidade: z.string().max(20),
    naoFechou: z.boolean(),
  }).parse(await c.req.json());
  const mudou = await c.get('repo').marcarProdutoNaoFechou(
    c.req.param('id'), corpo.competencia, corpo.descricao, corpo.unidade, corpo.naoFechou,
  );
  return c.json({ ok: true, mudou, naoFechou: corpo.naoFechou });
});

/* ------------------------------------------------------------------ segmentos (22/10)
 * Reunião de 15/10, a Taís: "eu abro o segmento imobiliária lá em cima. Aí que eu posso
 * escrever pra ela: imobiliária não tem compra de mercadoria, então não pode ter nada no
 * 1102". O segmento fica no cadastro da empresa; as regras são por segmento e valem para
 * todas as empresas dele. É conferência, não decide nada: a linha só avisa.
 */
app.get('/api/segmentos', async (c) => {
  exigir(c.get('sessao'), 'empresas.visualizar');
  return c.json({ segmentos: await c.get('repo').segmentos() });
});

app.post('/api/segmentos/regras', async (c) => {
  // Mesma permissão das regras de ICMS: é regra de conferência de todas as empresas do segmento.
  exigir(c.get('sessao'), 'empresas.editar');
  const corpo = z.object({
    segmento: z.string().trim().min(2).max(60),
    cfop: z.string().regex(/^[123]\d{3}$/, 'use um CFOP de entrada (1xxx, 2xxx ou 3xxx)'),
    observacao: z.string().max(300).nullish(),
  }).parse(await c.req.json());
  const r = await c.get('repo').criarRegraSegmento(corpo.segmento, corpo.cfop, corpo.observacao);
  return c.json({ ok: true, ...r }, r.nova ? 201 : 200);
});

app.post('/api/segmentos/regras/:id/remover', async (c) => {
  exigir(c.get('sessao'), 'empresas.editar');
  const ok = await c.get('repo').removerRegraSegmento(c.req.param('id'));
  if (!ok) return c.json({ erro: 'regra não encontrada' }, 404);
  return c.json({ ok: true });
});

/* ------------------------------------------------------------------ aviso na linha (22/10)
 * Reunião de 15/10: "Aí tu aperta nele: ó, chat, isso aqui tinha que ser 1910". Ela escreve
 * na própria linha da nota o que está errado; o Mateus lê na tela de revisão e a conferência
 * diária também. Só registro: não muda nada na nota.
 */
app.post('/api/itens/:id/avisos', async (c) => {
  const sessao = c.get('sessao');
  exigir(sessao, 'notas.visualizar');
  exigirAlguma(sessao, EDITAR_NOTA);
  const corpo = z.object({ texto: z.string().trim().min(1).max(1000) }).parse(await c.req.json());
  const r = await c.get('repo').avisarNoItem(c.req.param('id'), corpo.texto);
  return c.json({ ok: true, ...r }, 201);
});

app.get('/api/avisos', async (c) => {
  exigir(c.get('sessao'), 'auditoria.visualizar');
  const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
  const hoje = diaBrasilia(new Date());
  const de = dia.catch(hoje).parse(c.req.query('de') ?? hoje);
  const ate = dia.catch(de).parse(c.req.query('ate') ?? de);
  const inicio = new Date(`${de}T00:00:00-03:00`);
  const fim = new Date(new Date(`${ate}T00:00:00-03:00`).getTime() + 24 * 3600_000);
  if (Number.isNaN(inicio.getTime()) || Number.isNaN(fim.getTime()) || fim <= inicio) return c.json({ erro: 'período inválido' }, 400);
  return c.json({ de, ate, avisos: await c.get('repo').avisosDoPeriodo(inicio.toISOString(), fim.toISOString()) });
});

/**
 * Assistente (16/10, pedido da Taís): ela conversa e a IA procura os produtos e PROPÕE
 * marcas ("automático" / "precisa atenção"). Nada é gravado aqui: as propostas voltam
 * para a tela e só viram marca no POST /marcas-produto, com o clique dela.
 */
app.post('/api/empresas/:id/assistente', async (c) => {
  exigir(c.get('sessao'), 'notas.visualizar');
  const corpo = z.object({
    mensagens: z.array(z.object({ papel: z.enum(['ela', 'assistente']), texto: z.string().max(2000) })).min(1).max(200),
    // 19/10: a conversa fica gravada; a tela devolve o id que recebeu na primeira resposta.
    conversaId: z.string().max(60).optional(),
  }).parse(await c.req.json());
  // Conversa longa (um dia inteiro de uso): a IA recebe só o fim dela.
  corpo.mensagens = corpo.mensagens.slice(-30);
  if (!c.env.OPENAI_API_KEY) {
    return c.json({ erro: 'O assistente ainda não foi ligado no servidor (falta a chave da IA). Avise o Mateus.', desligado: true }, 503);
  }
  const repo = c.get('repo');
  const empresaId = c.req.param('id');
  // Antes de gastar com a IA: a empresa tem que ser dela.
  if (!podeVerEmpresa(c.get('sessao'), empresaId)) throw new ForaDoEscopo();
  const empresa = await repo.obterEmpresa(empresaId);
  if (!empresa) return c.json({ erro: 'empresa não encontrada' }, 404);
  const modelo = c.env.IA_MODELO || MODELO_PADRAO;
  const ela = [...corpo.mensagens].reverse().find((m) => m.papel === 'ela')?.texto ?? '';
  const inicio = Date.now();
  /* 19/10: grava a troca (o que ela escreveu, o que a IA procurou, viu, propôs e
     respondeu). Se a gravação falhar, a resposta dela não para por isso. */
  const gravar = async (t: Omit<Parameters<Repo['gravarTrocaAssistente']>[2], 'ela' | 'ms' | 'modelo'>) => {
    try {
      return await repo.gravarTrocaAssistente(empresaId, corpo.conversaId, { ela, ms: Date.now() - inicio, modelo, ...t });
    } catch (e) {
      console.log(JSON.stringify({ assistente: 'nao_gravou', erro: String((e as Error)?.message ?? e).slice(0, 200) }));
      return null;
    }
  };
  try {
    const r = await conversar({
      chave: c.env.OPENAI_API_KEY, modelo: c.env.IA_MODELO, url: c.env.IA_URL, empresa: empresa.razao_social,
      mensagens: corpo.mensagens,
      ferramentas: {
        procurar: (texto) => repo.produtosParaAssistente(empresaId, texto),
        validar: (p) => repo.validarMarcaProduto(empresaId, p),
      },
    });
    // Medir o gasto e o cache: aparece nos logs do Worker (nada da conversa, só números).
    console.log(JSON.stringify({ assistente: 'uso', modelo, ...r.uso, propostas: r.propostas.length, ajustes: r.ajustes.length }));
    const g = await gravar({ texto: r.texto, passos: r.passos, propostas: r.propostas, uso: r.uso, ajustes: r.ajustes });
    // `uso` (só números: tokens e quanto veio do cache) vai junto para medir o custo no teste.
    return c.json({ texto: r.texto, propostas: r.propostas, uso: r.uso, conversaId: g?.conversaId ?? null, mensagemId: g?.mensagemId ?? null });
  } catch (e) {
    if (e instanceof ErroAssistente) {
      const g = await gravar({ texto: e.message, erro: e.message });
      return c.json({ erro: e.message, conversaId: g?.conversaId ?? null }, 502);
    }
    throw e;
  }
});

/**
 * O que ela fez com uma resposta da IA (19/10): deixou uma proposta de lado ou escreveu,
 * no "Ajustar", o que estava errado. Confirmar é gravado na própria rota da marca.
 */
app.post('/api/assistente/mensagens/:id/eventos', async (c) => {
  exigir(c.get('sessao'), 'notas.visualizar');
  const corpo = z.discriminatedUnion('tipo', [
    z.object({ tipo: z.literal('descartou'), proposta: z.record(z.unknown()) }),
    z.object({ tipo: z.literal('ajuste'), texto: z.string().trim().min(1).max(1000) }),
  ]).parse(await c.req.json());
  const ok = await c.get('repo').eventoAssistente(c.req.param('id'), corpo);
  if (!ok) return c.json({ erro: 'resposta não encontrada' }, 404);
  return c.json({ ok: true });
});

/**
 * Conversas do assistente para revisar (19/10): por dia (horário de Brasília), com os
 * números de cada uma. Só leitura, para quem consulta a trilha.
 */
const diaBrasilia = (d: Date) => new Date(d.getTime() - 3 * 3600_000).toISOString().slice(0, 10);
app.get('/api/assistente/conversas', async (c) => {
  exigir(c.get('sessao'), 'auditoria.visualizar');
  const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
  const hoje = diaBrasilia(new Date());
  const de = dia.catch(hoje).parse(c.req.query('de') ?? hoje);
  const ate = dia.catch(de).parse(c.req.query('ate') ?? de);
  const inicio = new Date(`${de}T00:00:00-03:00`);
  const fim = new Date(new Date(`${ate}T00:00:00-03:00`).getTime() + 24 * 3600_000);
  if (Number.isNaN(inicio.getTime()) || Number.isNaN(fim.getTime()) || fim <= inicio) return c.json({ erro: 'período inválido' }, 400);
  const conversas = await c.get('repo').conversasDoAssistente(inicio.toISOString(), fim.toISOString(), c.req.query('comAjuste') === '1');
  return c.json({ de, ate, conversas });
});

app.get('/api/assistente/conversas/:id', async (c) => {
  exigir(c.get('sessao'), 'auditoria.visualizar');
  const r = await c.get('repo').conversaDoAssistente(c.req.param('id'));
  if (!r) return c.json({ erro: 'conversa não encontrada' }, 404);
  return c.json(r);
});

/** Produtos com "precisa atenção" ligado nesta empresa. */
app.get('/api/empresas/:id/marcas-produto', async (c) => {
  exigir(c.get('sessao'), 'notas.visualizar');
  const m = await c.get('repo').atencoesDaEmpresa(c.req.param('id'));
  return c.json({
    atencao: [...m.entries()].map(([k, v]) => ({ cnpj: k.split('|')[0], codigo: k.slice(k.indexOf('|') + 1), ...v })),
  });
});

/**
 * Aplica UMA marca que ela confirmou. Confere tudo de novo no banco (a proposta veio do
 * navegador): o produto existe nesta empresa, e cada tipo pede a permissão de sempre -
 * "automático" é fixar padrão (regras.fixar), "atenção" é trabalho de nota.
 */
app.post('/api/empresas/:id/marcas-produto', async (c) => {
  const sessao = c.get('sessao');
  exigir(sessao, 'notas.visualizar');
  const corpo = z.object({
    tipo: z.enum(['automatico', 'atencao', 'tirar_atencao']),
    cnpj: z.string().min(8).max(20), codigo: z.string().min(1).max(60),
    cfopVeio: z.string().max(4).nullable().optional(), cfop: z.string().max(4).optional(),
    observacao: z.string().max(300).optional(),
    // 19/10: a resposta da IA de onde veio a proposta (para a revisão saber o que ela confirmou).
    mensagemId: z.string().max(60).optional(),
  }).parse(await c.req.json());
  if (corpo.tipo === 'automatico') exigir(sessao, 'regras.fixar');
  else exigirAlguma(sessao, EDITAR_NOTA);
  const repo = c.get('repo');
  const empresaId = c.req.param('id');
  const v = await repo.validarMarcaProduto(empresaId, { ...corpo, cfopVeio: corpo.cfopVeio ?? undefined });
  if (!v.ok) return c.json({ erro: v.erro }, 400);
  const p = v.proposta;
  const mudou = p.tipo === 'automatico'
    ? await repo.fixarProduto(empresaId, p.cnpj, p.codigo, p.cfopVeio!, p.cfop!)
    : await repo.marcarAtencao(empresaId, p.cnpj, p.codigo, p.produto, p.observacao, p.tipo === 'atencao');
  if (corpo.mensagemId) {
    // Só registro: se falhar, a marca já foi feita e ela não precisa saber.
    await repo.eventoAssistente(corpo.mensagemId, { tipo: 'confirmou', proposta: { ...p, mudou } }).catch(() => false);
  }
  return c.json({ ok: true, mudou, proposta: p });
});

/**
 * A nota com os itens, os alertas de divergência e o resumo do topo da tela.
 *
 * É aqui que "quando não bater, chamar a atenção" vira dado. A tela não decide o que
 * é grave — ela recebe pronto, para que o critério seja um só e esteja testado.
 */
app.get('/api/notas/:id', async (c) => {
  // Ler nota é ver CNPJ, valor e item de cliente de terceiro: precisa de
  // permissão explícita. O recorte por empresa não substitui isso.
  exigir(c.get('sessao'), 'notas.visualizar');
  // Ler nota é ver CNPJ, valor e item de cliente de terceiro: precisa de
  // permissão explícita. O recorte por empresa não substitui isso.
  exigir(c.get('sessao'), 'notas.visualizar');
  const repo = c.get('repo');
  let r = await repo.obterNotaComItens(c.req.param('id'));
  if (!r) return c.json({ erro: 'nota não encontrada' }, 404);
  // Nota importada antes da 0013: frete/despesas/ICMS por item ainda nao foram lidos.
  // Le do original guardado na primeira abertura (so leitura do XML; nada que ela fez muda).
  if (r.itens.some((i: any) => Number(i.valores_lidos) !== 1)) {
    if (await lerValoresFiscaisDaNota(c, r.nota.id, r.nota.r2_original)) {
      r = (await repo.obterNotaComItens(r.nota.id))!;
    }
  }

  // O que foi ensinado depois da importação vale para o que ainda não foi conferido (13/10).
  // Só para quem pode editar CFOP: abrir a nota com o papel "Somente leitura" não muda nada.
  // Nem pela tela nova em teste (15/10): lá é só para olhar.
  if (c.get('sessao').permissoes.has('notas.editar_cfop') && !ehTelaEmTeste(c) && await atualizarPalpitesDaNota(repo, r.nota, r.itens)) {
    r = (await repo.obterNotaComItens(r.nota.id))!;
  }

  const historico = await repo.carregarHistoricoProdutos(
    r.nota.empresa_id, r.nota.emit_cnpj, r.nota.id,
  );
  // Produtos deste fornecedor que ela pediu para sempre olhar (16/10, assistente).
  const atencoes = await repo.atencoesDaEmpresa(r.nota.empresa_id, r.nota.emit_cnpj);
  // 22/10: CFOPs que ela disse que não combinam com o segmento da empresa, e os avisos já escritos na nota.
  const segmento = await repo.segmentoDaEmpresa(r.nota.empresa_id);
  const avisosPorItem = new Map<string, any[]>();
  for (const a of await repo.avisosDaNota(r.nota.id)) {
    if (!avisosPorItem.has(a.item_id)) avisosPorItem.set(a.item_id, []);
    avisosPorItem.get(a.item_id)!.push({ texto: a.texto, por: a.usuario_nome, em: a.criado_em });
  }

  const idsRegra = r.itens
    .flatMap((i: any) => [i.cfop_origem, i.x_prod_origem])
    .filter((o: string | null) => typeof o === 'string' && o.startsWith('regra:'))
    .map((o: string) => o.slice('regra:'.length));
  const fichas = await repo.regrasDeOrigem(r.nota.empresa_id, idsRegra);
  // Padrao fixado deste fornecedor, para a linha mostrar o "PADRAO FIXADO" logo
  // depois do "e sempre assim" (antes so aparecia na proxima nota).
  const listaFixadas = await repo.regrasFixadasDoFornecedor(r.nota.empresa_id, r.nota.emit_cnpj);
  const fixadas = new Set(listaFixadas.map((x: any) => `${x.nivel} ${x.chave} ${x.valor}`));
  // O padrão fixado de cada produto (nível 1 ou 2), para avisar a linha que está diferente (27/10).
  const fixadaPorChave = new Map<string, string>(listaFixadas.map((x: any) => [`${x.nivel} ${x.chave}`, String(x.valor)]));

  // De onde veio o valor que a contadora esta vendo. O CFOP manda, porque e o campo
  // que ela de fato decide; a descricao acompanha. Sem isto a tela nao tem como
  // diferenciar o padrao que ela fixou do chute do perfil da empresa - e foi
  // exatamente isso que ela pediu no primeiro uso real.
  const procedenciaDe = (origem: string | null, valorLinha?: string | null): Procedencia => {
    if (typeof origem !== 'string') return { fonte: 'nenhuma' };
    if (origem === 'perfil') return { fonte: 'perfil' };
    // 22/10: palpite pelo CFOP que veio (5910 → 1910, 5949 → 1949). Também ninguém ensinou.
    if (origem === 'saida') return { fonte: 'saida' };
    // 03/12: nota de débito de juros e multa — sempre outras entradas (x949), extensão 050.
    if (origem === 'sistema:juros-multa') return { fonte: 'juros' };
    // 27/10: NCM dividido - ninguém tratou este produto e o NCM já entrou com CFOPs diferentes.
    if (origem.startsWith(ORIGEM_NCM_DIVIDIDO)) {
      return { fonte: 'dividido', opcoes: origem.slice(ORIGEM_NCM_DIVIDIDO.length).split(',').filter(Boolean) };
    }
    // 'manual' e 'manual:fixada' sao o que alguem digitou nesta nota. Sem este
    // caso a linha que a contadora acabou de preencher voltava SEM marca nenhuma -
    // visto em producao: nota tratada por ela, sete linhas, procedencia "nenhuma"
    // nas sete. O trabalho dela sumia exatamente na tela feita para mostra-lo.
    if (origem.startsWith('manual')) return { fonte: 'manual' };
    if (!origem.startsWith('regra:')) return { fonte: 'nenhuma' };
    const ficha = fichas.get(origem.slice('regra:'.length));
    if (!ficha) return { fonte: 'nenhuma' };
    // A regra pode ter mudado depois que a linha foi conferida (caso da Sprite, 15/10):
    // a linha diz 1102, a regra hoje diz 1403. A tela precisa dizer isso, nao so "ensinaram".
    const linha = String(valorLinha ?? '').trim();
    const mudou = linha !== '' && ficha.valor !== '' && ficha.valor !== linha ? { regraAgora: ficha.valor } : {};
    if (ficha.fixada) return { fonte: 'fixada', ...mudou };
    // Niveis 4 e 6 = outro produto com o mesmo NCM (do mesmo fornecedor ou de qualquer um).
    if (ficha.nivel === 4 || ficha.nivel === 6) return { fonte: 'parecido', usos: ficha.usos, ...mudou };
    return { fonte: 'aprendida', usos: ficha.usos, ...mudou };
  };

  const itens = r.itens.map((i: any) => {
    const item = {
      nItem: i.n_item, cProd: i.c_prod, cEAN: i.c_ean, xProd: i.x_prod_original,
      NCM: i.ncm, CEST: i.cest, CFOP: i.cfop_original, uCom: i.unidade,
      qCom: i.quantidade, vUnCom: i.valor_unitario, vProd: i.valor_total,
      cstIcms: i.cst_origem ?? null, temIbsCbs: false,
    };
    const cfopDaLinha = String(i.cfop_novo ?? '').trim();
    const ehPadraoFixado =
      cfopDaLinha !== '' &&
      ([1, 2] as const).some((n) => {
        const k = chaveDoNivel(item as any, r!.nota.emit_cnpj, n, 'cfop');
        return k !== null && fixadas.has(`${n} ${k} ${cfopDaLinha}`);
      });

    const usouRegraSuspeita = [i.cfop_origem, i.x_prod_origem].some(
      (o: string | null) =>
        typeof o === 'string' && o.startsWith('regra:') && fichas.get(o.slice(6))?.suspeita === true,
    );

    // O valor da linha E o padrao que a contabilidade fixou para este produto nesta
    // operacao: isso e o que a marca precisa dizer, venha de onde vier o valor.
    const procedencia: Procedencia = ehPadraoFixado ? { fonte: 'fixada' } : procedenciaDe(i.cfop_origem, i.cfop_novo);

    // Descricao padronizada ainda igual a do fornecedor = ninguem ensinou.
    // Nao trava a linha (quem decide e o CFOP), mas nao some da tela.
    const daOperacao = historicoDaOperacao(historico.get(String(i.c_prod ?? '').trim().toUpperCase()), i.cfop_original);
    const ctxAlerta = {
      historico: daOperacao.historico,
      operacaoNova: daOperacao.operacaoNova,
      cfopEntrada: i.cfop_novo,
      confianca: i.confianca,
      regraSuspeita: usouRegraSuspeita,
      descricaoDoFornecedor:
        !i.x_prod_novo || String(i.x_prod_novo).trim() === String(i.x_prod_original ?? '').trim(),
    };
    const alertas = detectarAlertas(item, ctxAlerta);
    const pediu = atencoes.get(`${r!.nota.emit_cnpj}|${String(i.c_prod ?? '').trim()}`);
    if (pediu) {
      alertas.push({
        codigo: 'pediu-atencao', severidade: 'atencao', titulo: 'Você pediu para sempre olhar',
        detalhe: pediu.observacao ? `Marcado pelo assistente: ${pediu.observacao}` : 'Marcado pelo assistente para sempre conferir.',
        bloqueia: false,
      });
    }
    // 26/10 (Taís): todo item que vem no 5910/6910 "cai no precisa de atenção", mesmo com
    // o CFOP certo. Some quando ela confere a linha, como os outros avisos.
    const veio = String(i.cfop_original ?? '').trim();
    if (CFOP_SAIDA_COM_ATENCAO.has(veio) && !r!.nota.cancelada_em) {
      const fixo = CFOP_PELA_SAIDA[veio]!;
      alertas.push({
        codigo: 'cfop-saida-atencao', severidade: 'atencao',
        titulo: `Veio ${veio} (${fixo.nome}): precisa de atenção`,
        detalhe: `Regra da contabilidade: todo item que vem no ${veio} entra como ${fixo.cfop} e sempre é conferido.`,
        bloqueia: false,
      });
    }
    const cfopLinha = String(i.cfop_novo ?? '').trim();
    // 27/10 (queijo coalho, auditoria): a linha diz uma coisa e o padrão FIXADO do produto
    // diz outra. Corrigir a linha não muda o padrão, e a próxima nota voltaria com o padrão.
    if (cfopLinha && !CFOP_PELA_SAIDA[veio] && !r!.nota.cancelada_em) {
      const padrao = ([1, 2] as const)
        .map((n) => { const k = chaveDoNivel(item as any, r!.nota.emit_cnpj, n, 'cfop'); return k === null ? undefined : fixadaPorChave.get(`${n} ${k}`); })
        .find((v) => v !== undefined);
      if (padrao !== undefined && padrao !== cfopLinha) {
        alertas.push({
          codigo: 'difere-do-padrao', severidade: 'atencao',
          titulo: `Padrão fixado deste produto: ${padrao}`,
          detalhe: `Esta linha está ${cfopLinha}. Se o certo é ${cfopLinha}, troque o padrão em "☆ é sempre assim"; se não, volte a linha para ${padrao}.`,
          bloqueia: false,
        });
      }
    }
    if (segmento.nome && cfopLinha && cfopLinha in segmento.proibidos && !r!.nota.cancelada_em) {
      const motivo = segmento.proibidos[cfopLinha];
      alertas.push({
        codigo: 'segmento_cfop', severidade: 'atencao', titulo: `${cfopLinha} não combina com ${segmento.nome}`,
        detalhe: `Regra do segmento ${segmento.nome}: o ${cfopLinha} não pode aparecer${motivo ? ` — ${motivo}` : ''}. Confira se o CFOP está certo.`,
        bloqueia: false,
      });
    }

    return {
      ...i,
      avisos: avisosPorItem.get(i.id) ?? [],
      alertas,
      procedencia,
      descricaoDoFornecedor: ctxAlerta.descricaoDoFornecedor,
      estilo: estiloDaLinha(i.confianca, alertas, i.revisado === 1, procedencia),
      // Terceiro eixo (9c): o quanto a nota foge do normal. Nao mexe no estilo.
      marcas: marcasDaLinha(i.cfop_original, alertas),
    };
  });

  const resumo = resumirNota(
    itens.map((i: any) => ({
      confianca: i.confianca, alertas: i.alertas, procedencia: i.procedencia,
      revisado: i.revisado === 1, descricaoDoFornecedor: i.descricaoDoFornecedor,
    })),
  );

  // Rodape da tela: total por CFOP desta nota, produto e valor contabil (pedido de 22/09).
  const totaisCfop = totaisPorCfopDaNota(r.itens, r.nota.valor_total);
  // Nota cancelada vale zero: o rodape diz isso em vez de somar.
  if (r.nota.cancelada_em) Object.assign(totaisCfop, { cancelada: true });

  // 16/11: os complementos de natureza da empresa, só para quem cuida do contábil.
  const naturezas = c.get('sessao').permissoes.has('notas.complemento') ? await repo.naturezasDaEmpresa(r.nota.empresa_id) : [];
  // 01/12: à vista ou a prazo da empresa, para aparecer na tela de quem cuida da extensão.
  const formaPagamento = naturezas.length ? ((await repo.obterEmpresa(r.nota.empresa_id))?.forma_pagamento ?? null) : null;
  // 03/12: a extensão lembrada do produto aparece onde a linha não tem uma escolhida.
  const itensComExtensao = naturezas.length
    ? comExtensoesAprendidas(itens, await repo.extensoesAprendidas(r.nota.empresa_id, r.nota.emit_cnpj, r.nota.competencia), naturezas, formaPagamento)
    : itens;

  return c.json({ nota: r.nota, itens: itensComExtensao, resumo, totaisCfop, naturezas, formaPagamento });
});

/**
 * Complemento da natureza (16/11, pedido do Mateus, para o contábil). No Questor a
 * natureza é o CFOP mais 3 dígitos (1.556.008), e é ela que leva a nota para a conta
 * contábil. A lista é de cada empresa; um complemento por CFOP pode ser o padrão.
 * Ver, carregar a lista e escolher no item: permissão `notas.complemento`, dada por pessoa.
 */
app.get('/api/empresas/:id/naturezas', async (c) => {
  exigir(c.get('sessao'), 'notas.complemento');
  return c.json({ naturezas: await c.get('repo').naturezasDaEmpresa(c.req.param('id')) });
});

app.put('/api/empresas/:id/naturezas', async (c) => {
  exigir(c.get('sessao'), 'notas.complemento');
  const { naturezas } = z.object({
    naturezas: z.array(z.object({
      cfop: z.string().regex(/^[123]\d{3}$/),
      complemento: z.string().regex(/^\d{3}$/),
      descricao: z.string().max(120).nullish(),
      padrao: z.boolean().default(false),
    })).max(500),
  }).parse(await c.req.json());
  const repo = c.get('repo');
  if (!(await repo.obterEmpresa(c.req.param('id')))) return c.json({ erro: 'empresa não encontrada' }, 404);
  const total = await repo.substituirNaturezas(c.req.param('id'), naturezas);
  return c.json({ ok: true, total, naturezas: await repo.naturezasDaEmpresa(c.req.param('id')) });
});

app.put('/api/itens/:id/complemento', async (c) => {
  exigir(c.get('sessao'), 'notas.complemento');
  const { complemento } = z.object({ complemento: z.string().regex(/^(\d{3})?$/) }).parse(await c.req.json());
  await c.get('repo').definirComplemento(c.req.param('id'), complemento, { aprender: true });
  return c.json({ ok: true });
});

/**
 * À vista ou a prazo da empresa (01/12, Taís: "que ficasse aparecendo na tela que essa
 * empresa é sempre à vista e que aí ele já me sugira à vista"). Muda o padrão de cada
 * CFOP para a extensão da forma escolhida (1102.002 → 1102.001). O que já foi escolhido
 * nos itens fica como está. Vazio = sem forma fixa, os padrões ficam como estão.
 */
app.put('/api/empresas/:id/forma-pagamento', async (c) => {
  exigir(c.get('sessao'), 'notas.complemento');
  const { forma } = z.object({ forma: z.enum(['vista', 'prazo']).nullable() }).parse(await c.req.json());
  const repo = c.get('repo');
  const id = c.req.param('id');
  if (!(await repo.obterEmpresa(id))) return c.json({ erro: 'empresa não encontrada' }, 404);
  await repo.definirFormaPagamento(id, forma);
  let trocados = 0;
  if (forma) {
    const nova = padroesParaForma(await repo.naturezasDaEmpresa(id), forma);
    trocados = nova.trocados;
    if (trocados) await repo.substituirNaturezas(id, nova.lista);
  }
  return c.json({ ok: true, forma, trocados, naturezas: await repo.naturezasDaEmpresa(id) });
});

/**
 * Extensão na nota toda (01/12, Mateus: "sabe o cfop que dá pra colocar pra todos? quero
 * o mesmo tipo de seleção para isso"). `alvo` é uma extensão (001: todo item cujo CFOP
 * tem a 001 nesta empresa) ou a forma (`vista`/`prazo`: cada item vai para o par da sua
 * extensão, 1556.008 → 1556.007). Item sem a extensão ou sem par fica como estava e volta
 * na resposta, com o motivo.
 */
app.post('/api/notas/:id/aplicar-complemento', async (c) => {
  exigir(c.get('sessao'), 'notas.complemento');
  const { alvo, itens } = z.object({
    alvo: z.union([z.enum(['vista', 'prazo']), z.string().regex(/^\d{3}$/)]),
    itens: z.array(z.string()).max(2000).optional(),
  }).parse(await c.req.json());
  const repo = c.get('repo');
  const r = await repo.obterNotaComItens(c.req.param('id'));
  if (!r) return c.json({ erro: 'nota não encontrada' }, 404);
  if (r.nota.cancelada_em || Number(r.nota.estorno) === 1) {
    return c.json({ erro: 'nota cancelada ou de estorno: a extensão não muda' }, 400);
  }
  const lista = await repo.naturezasDaEmpresa(r.nota.empresa_id);
  const forma = (await repo.obterEmpresa(r.nota.empresa_id))?.forma_pagamento ?? null;
  const linhas = comExtensoesAprendidas(r.itens as any[], await repo.extensoesAprendidas(r.nota.empresa_id, r.nota.emit_cnpj, r.nota.competencia), lista, forma);
  const quais = itens ? new Set(itens) : null;
  const nomeForma = alvo === 'vista' ? 'à vista' : 'a prazo';
  let aplicados = 0;
  let iguais = 0;
  let semForma = 0;
  const pulados: { id: string; nItem: number; produto: string; cfop: string; motivo: string }[] = [];
  for (const i of linhas) {
    if (quais && !quais.has(i.id)) continue;
    const cfop = String(i.cfop_novo ?? '').trim();
    const produto = String(i.x_prod_novo || i.x_prod_original || '');
    const pular = (motivo: string) => pulados.push({ id: i.id, nItem: Number(i.n_item), produto, cfop, motivo });
    const ops = lista.filter((o) => o.cfop === cfop);
    if (!cfop) { pular('sem CFOP'); continue; }
    // CFOP sem extensão no Questor (1917) vai só com o CFOP: não há o que aplicar.
    if (!ops.length) { semForma++; continue; }
    // O que a linha vale hoje: o escolhido nela ou, sem escolha, o padrão da empresa.
    const atual: string = ops.some((o) => o.complemento === i.complemento) ? i.complemento : (ops.find((o) => o.padrao)?.complemento ?? '');
    let novo: string | null;
    if (alvo === 'vista' || alvo === 'prazo') {
      if (!atual) { pular('sem extensão para comparar'); continue; }
      if (!formaDaNatureza(ops.find((o) => o.complemento === atual)?.descricao)) { semForma++; continue; }
      novo = parDaForma(lista, cfop, atual, alvo);
      if (!novo) { pular(`${cfop}.${atual} não tem par ${nomeForma}`); continue; }
    } else {
      novo = ops.some((o) => o.complemento === alvo) ? alvo : null;
      if (!novo) { pular(`o CFOP ${cfop} não tem a extensão ${alvo}`); continue; }
    }
    if (novo === atual) { iguais++; continue; }
    // Extensão escolhida para a nota (010 em tudo) fica lembrada nos produtos; à vista/a
    // prazo é da compra, não do produto, e não fica.
    await repo.definirComplemento(i.id, novo, { aprender: alvo !== 'vista' && alvo !== 'prazo' });
    aplicados++;
  }
  return c.json({ ok: true, aplicados, iguais, semForma, pulados });
});

/**
 * Troca a extensão de todas as notas do mês numa natureza (04/12, Taís: "tem como tu fazer
 * tipo um utilitário que eu consiga trocar as extensões tudo de uma vez só do mês?").
 * Pega os itens que hoje vão ao Questor como `cfop`.`de` (escolhida, lembrada ou padrão,
 * igual ao relatório por natureza) e põe `para`. Canceladas e estornos ficam de fora.
 * Não ensina o produto. Nota que já foi ao Questor precisa ir de novo.
 */
app.post('/api/empresas/:id/trocar-extensao', async (c) => {
  exigir(c.get('sessao'), 'notas.complemento');
  const { competencia, cfop, de, para } = z.object({
    competencia: z.string().regex(/^\d{4}-\d{2}$/),
    cfop: z.string().regex(/^[123]\d{3}$/),
    de: z.string().regex(/^\d{3}$/),
    para: z.string().regex(/^\d{3}$/),
  }).parse(await c.req.json());
  if (de === para) return c.json({ erro: 'escolha uma extensão diferente da atual' }, 400);
  const repo = c.get('repo');
  const empresaId = c.req.param('id');
  const empresa = await repo.obterEmpresa(empresaId);
  if (!empresa) return c.json({ erro: 'empresa não encontrada' }, 404);
  const lista = await repo.naturezasDaEmpresa(empresaId);
  if (!lista.some((n) => n.cfop === cfop && n.complemento === para)) {
    return c.json({ erro: `o CFOP ${cfop} não tem a extensão ${para} nesta empresa` }, 400);
  }
  const linhas = await repo.relatorioAnalitico(empresaId, competencia, cfop);
  const naturezas = naturezasDasLinhas(linhas, lista, await repo.extensoesDaEmpresa(empresaId), empresa.forma_pagamento ?? null);
  const alvo = linhas.filter((_, k) => naturezas[k] === `${cfop}${de}`);
  const trocados = await repo.trocarComplementoEmLote(empresaId, cfop, alvo.map((l) => ({ id: String(l.item_id), antes: l.complemento ?? null })), para);
  return c.json({ ok: true, trocados, notas: new Set(alvo.map((l) => l.nota_id)).size });
});

/**
 * Altera campos de um item e ensina o sistema.
 *
 * `fixar: true` = a contabilidade está dizendo "para esta empresa e este fornecedor é
 * assim, ponto". A regra nasce verde e não é rebaixada por divergência.
 *
 * `escopo: 'fornecedor'` = aplica o padrão a todo o fornecedor, não só a este produto.
 */
/**
 * Um produto, um CFOP (17/11, Mateus: "isso não pode acontecer de forma alguma").
 *
 * Toda rota que decide o CFOP de um item (digitar, aplicar na nota, conferir) passa por
 * aqui ANTES de gravar. Se o mesmo produto - mesmo fornecedor, mesmo código, mesmo CFOP
 * que veio - já está decidido com outro CFOP em outra nota, nada é gravado sem a escolha
 * dela: `igualar` (as anteriores passam para o CFOP de agora) ou `manter` (as anteriores
 * ficam como estão, de propósito). Sem a escolha, 409 com a lista das anteriores, e a
 * tela pergunta. Assim, produto com dois CFOPs só existe se alguém decidiu, e fica na
 * trilha quem e quando.
 *
 * Devolve a resposta quando é para parar; `undefined` quando a rota pode seguir.
 */
const ESCOLHA_ANTERIORES = z.enum(['igualar', 'manter']).optional();
/**
 * Taís, 17/11: "o certo é o último, mas só de 01.11 pra frente". Com `igualar`, `desde`
 * (AAAA-MM) troca só as notas daquele mês para cá; as mais antigas ficam como estão, de
 * propósito (mês já fechado). Sem `desde`, troca todas.
 */
const DESDE_ANTERIORES = z.string().regex(/^\d{4}-\d{2}$/).optional();
type AlvoCfop = { id: string; nItem: number; produto: string; cProd: string | null; saida: string | null; cfop: string };
const alvoDoItem = (i: any, cfop: string): AlvoCfop => ({
  id: i.id, nItem: Number(i.n_item), produto: String(i.x_prod_novo || i.x_prod_original || ''),
  cProd: i.c_prod ?? null, saida: i.cfop_original ?? null, cfop,
});
const cfopJaDecidido = (i: any) => Number(i.revisado) === 1 || String(i.cfop_origem ?? '').startsWith('manual');

async function travaOutroCfop(
  c: any, repo: Repo, nota: { id: string; competencia: string | null }, alvos: AlvoCfop[],
  escolha: 'igualar' | 'manter' | undefined, desde?: string,
): Promise<Response | undefined> {
  const notaId = nota.id;
  if (alvos.length === 0) return undefined;
  // Duas linhas do mesmo produto, no mesmo pedido, com CFOPs diferentes: não há "de agora"
  // para igualar. Ela acerta as linhas ou confere uma de cada vez (aí a segunda pergunta).
  const vistos = new Map<string, { nItem: number; cfop: string }>();
  for (const a of alvos) {
    const cod = String(a.cProd ?? '').trim().toUpperCase();
    const cfop = a.cfop.trim();
    if (!cod || !cfop) continue;
    const k = `${cod}|${String(a.saida ?? '').trim()}`;
    const v = vistos.get(k);
    if (!v) vistos.set(k, { nItem: a.nItem, cfop });
    else if (v.cfop !== cfop) {
      return c.json({
        erro: `Nesta nota, os itens ${v.nItem} e ${a.nItem} são o mesmo produto e estão com CFOPs diferentes (${v.cfop} e ${cfop}). Deixe os dois iguais ou confira um de cada vez.`,
      }, 409);
    }
  }
  const conflitos: ConflitoCfop[] = await repo.outroCfopNasAnteriores(notaId, alvos);
  if (conflitos.length === 0) return undefined;
  if (!escolha) {
    return c.json({
      // A frase é para a tela antiga, aberta antes desta versão: a nova abre a pergunta.
      erro: 'Este produto já está com outro CFOP em notas conferidas, e nada foi gravado. Atualize a página (Ctrl+F5) para escolher o que fazer com as anteriores.',
      codigo: 'outro-cfop',
      conflitos,
      // O mês desta nota: a tela propõe trocar as anteriores dele para cá.
      mes: nota.competencia ?? null,
    }, 409);
  }
  // Mexer no CFOP de outra nota (ou marcá-la) é editar CFOP.
  exigir(c.get('sessao'), 'notas.editar_cfop');
  await repo.resolverOutroCfop(conflitos, escolha, desde);
  return undefined;
}

app.patch('/api/itens/:id', async (c) => {
  const sessao = c.get('sessao');
  const repo = c.get('repo');

  const corpo = z
    .object({
      // Vazio e valido de proposito: e o "conferi e concordo com o que esta ai".
      mudancas: z.array(z.object({ campo: z.string(), valor: z.string() })).default([]),
      fixar: z.boolean().default(false),
      escopo: z.enum(['item', 'fornecedor']).default('item'),
      // 17/11: o que fazer com as notas anteriores do mesmo produto que estão com outro CFOP.
      anteriores: ESCOLHA_ANTERIORES,
      desde: DESDE_ANTERIORES,
    })
    .parse(await c.req.json());

  const linha = await c.env.DB
    .prepare(
      `SELECT i.*, n.emit_cnpj, n.emit_uf, n.empresa_id, n.competencia AS nota_competencia FROM itens i
       JOIN notas n ON n.id = i.nota_id WHERE i.tenant_id = ? AND i.id = ?`,
    )
    .bind(sessao.tenantId, c.req.param('id'))
    .first<any>();
  if (!linha) return c.json({ erro: 'item não encontrado' }, 404);

  const empresa = await repo.obterEmpresa(linha.empresa_id);
  if (!empresa) return c.json({ erro: 'empresa fora do seu acesso' }, 404);

  // valida campo por campo, e confere permissão de cada um
  const validadas: { campo: Campo; valor: string }[] = [];
  for (const m of corpo.mudancas) {
    if (!ehCampoValido(m.campo)) return c.json({ erro: `campo desconhecido: ${m.campo}` }, 400);
    const problema = validarValor(m.campo, m.valor);
    if (problema) return c.json({ erro: `${CAMPOS[m.campo]!.rotulo}: ${problema}` }, 400);
    exigir(sessao, CAMPOS[m.campo]!.permissao as Permissao);
    validadas.push({ campo: m.campo, valor: m.valor });
  }

  // Fixar o padrao do fornecedor vale para tudo que vier dele, inclusive o que
  // ninguem viu ainda - e por isso tem permissao propria no catalogo. So que
  // nenhuma rota exigia essa permissao: quem podia editar CFOP de um item podia,
  // de quebra, fixar o padrao do fornecedor inteiro. A permissao existia no papel
  // e nao valia nada na pratica.
  if (corpo.fixar || corpo.escopo === 'fornecedor') exigir(sessao, 'regras.fixar');
  if (corpo.fixar && validadas.some((m) => m.campo === 'cfop' && m.valor.trim() === '')) {
    return c.json({ erro: 'Preencha o CFOP antes de salvar como padrão.' }, 400);
  }

  // 17/11: um produto, um CFOP. Vale quando o CFOP da linha muda, e também quando a linha
  // passa a estar decidida com o CFOP que já tinha (qualquer alteração marca conferido).
  {
    const digitado = validadas.find((m) => m.campo === 'cfop')?.valor.trim();
    const atual = String(linha.cfop_novo ?? '').trim();
    const final = digitado ?? atual;
    if (final !== '' && ((digitado !== undefined && digitado !== atual) || !cfopJaDecidido(linha))) {
      const parar = await travaOutroCfop(
        c, repo, { id: linha.nota_id, competencia: linha.nota_competencia ?? null }, [alvoDoItem(linha, final)],
        corpo.anteriores, corpo.desde,
      );
      if (parar) return parar;
    }
  }

  const item = {
    nItem: linha.n_item, cProd: linha.c_prod, cEAN: linha.c_ean, xProd: linha.x_prod_original,
    NCM: linha.ncm, CEST: linha.cest, CFOP: linha.cfop_original, uCom: linha.unidade,
    qCom: linha.quantidade, vUnCom: linha.valor_unitario, vProd: linha.valor_total,
    cstIcms: null, temIbsCbs: false,
  };

  const contexto: ContextoNota = {
    perfil: (empresa.perfil ?? 'revenda') as PerfilEmpresa,
    ufEmitente: linha.emit_uf,
    ufDestinatario: empresa.uf,
  };

  const candidatas = regrasDoItem(
    item, linha.emit_cnpj,
    await repo.carregarRegrasCandidatas(empresa.id, chavesParaBuscar(item, linha.emit_cnpj)),
  );

  // Aplicar a todo o fornecedor = aprender só no nível 5 (padrão do fornecedor).
  //
  // Fixar UM item ("é sempre assim") é outra coisa e precisa ser contido: sem
  // limite, `fixar` gravaria regra fixa também no nível 6 - mesmo NCM, QUALQUER
  // fornecedor - e uma regra fixada nasce verde e nunca é rebaixada. NCM é
  // classificação tributária, não produto: dezenas de mercadorias diferentes
  // dividem o mesmo. A contadora aponta uma linha e diz "esse aqui é assim";
  // ela não está falando de tudo que compartilha o NCM, nem dos outros
  // fornecedores. Por isso o item fixado só grava o que identifica AQUELE
  // produto DAQUELE fornecedor: nível 1 (código do produto) e nível 2 (código
  // de barras). Fora isso, a invariante 5 seria contornada por um botão.
  const apenasNiveis =
    corpo.escopo === 'fornecedor'
      ? ([5] as const).slice()
      : corpo.fixar
        ? ([1, 2] as const).slice()
        : undefined;

  // O item primeiro, o aprendizado depois (13/10, Filomena): o que ela escolheu
  // para a linha nunca pode se perder por causa de um problema ao aprender.
  await repo.alterarItem(
    c.req.param('id'),
    validadas.map((m) => ({ ...m, origem: corpo.fixar ? 'manual:fixada' : 'manual' })),
  );

  // 27/10 (queijo coalho): corrigir a linha de um produto com padrão FIXADO não muda o
  // padrão. A tela pergunta se é para trocar; aqui só se diz qual é o padrão de hoje.
  const novoCfop = validadas.find((m) => m.campo === 'cfop')?.valor.trim();
  const padraoDoProduto = !corpo.fixar && corpo.escopo === 'item' && novoCfop
    ? candidatas.find((r) => r.campo === 'cfop' && r.fixada && r.ativa && (r.nivel === 1 || r.nivel === 2) && r.valor !== novoCfop)
    : undefined;

  for (const m of validadas) {
    // Apagar o CFOP não é decisão: não ensina nada (27/10, auditoria - gravava regra vazia
    // nos seis níveis, inclusive no NCM, que vale para outros produtos).
    if (m.campo === 'cfop' && m.valor.trim() === '') continue;
    const sugestaoAnterior = sugerir(m.campo, item, candidatas, contexto);
    await repo.aplicarAprendizado(
      empresa.id,
      aprender({
        item, emitCnpj: linha.emit_cnpj, campo: m.campo, valorFinal: m.valor,
        sugestao: sugestaoAnterior, fixar: corpo.fixar, apenasNiveis: apenasNiveis as any,
      }),
    );
  }

  return c.json(padraoDoProduto ? { ok: true, padraoFixado: { valor: padraoDoProduto.valor } } : { ok: true });
});

/**
 * Conferir itens sem alterar valor nenhum.
 *
 * Nasceu do primeiro uso real: a contadora abriu as notas, conferiu item a item,
 * concordou com o que o motor tinha preenchido — e o sistema entendeu que ela não
 * tinha feito nada, porque nenhum valor mudou. Todas as notas voltaram como
 * "a revisar". Concordar é a ação mais comum que ela faz, e precisava existir.
 */
/**
 * Fixa o padrão de vários itens de uma vez — cada um com o SEU próprio CFOP.
 *
 * Existe porque a versão que cabia na tela era um laço de requisições no
 * navegador, uma por item. Numa nota grande isso é minutos, e uma falha no meio
 * deixa metade feito sem ninguém saber. O leiaute da NF-e admite até 990 itens
 * por nota, então o lote é o caminho normal, não a exceção.
 */
/**
 * A trilha de alterações de um item.
 *
 * Fecha duas pendências de uma vez: o último pedido da contadora no primeiro uso
 * real — *"me arrependi, não quero mais, quero ver como que tava"* — e o
 * compromisso de contrato de manter "registro de quem lançou e alterou o quê".
 * A trilha era gravada desde o primeiro dia e não havia como ler: a permissão
 * `auditoria.visualizar` podia ser concedida e não levava a lugar nenhum.
 */
/** O que falta tratar em cada empresa que a pessoa vê (13/10): o quadro de cima e o seletor. */
app.get('/api/pendencias', async (c) => {
  exigir(c.get('sessao'), 'notas.visualizar');
  return c.json({ empresas: await c.get('repo').pendenciasPorEmpresa() });
});

/** "De onde veio isto": a regra que deu o CFOP da linha e as decisões que a ensinaram (13/10). */
app.get('/api/itens/:id/de-onde-veio', async (c) => {
  exigir(c.get('sessao'), 'notas.visualizar');
  return c.json(await c.get('repo').deOndeVeio(c.req.param('id')));
});

app.get('/api/itens/:id/trilha', async (c) => {
  const sessao = c.get('sessao');
  exigir(sessao, 'auditoria.visualizar');
  return c.json(await c.get('repo').trilhaDoItem(c.req.param('id')));
});

app.post('/api/notas/:id/fixar-padrao', async (c) => {
  const sessao = c.get('sessao');
  exigir(sessao, 'notas.visualizar');
  // Mesma permissão do botão de um item só: fixar em lote não pode ser a porta
  // dos fundos para quem não pode fixar.
  exigir(sessao, 'regras.fixar');

  const corpo = z
    .object({ itens: z.array(z.string()).max(1000).optional() })
    .parse(await c.req.json().catch(() => ({})));

  const repo = c.get('repo');
  const r = await repo.obterNotaComItens(c.req.param('id'));
  if (!r) return c.json({ erro: 'nota não encontrada' }, 404);

  // Sem lista = a nota inteira.
  const ids = corpo.itens ?? r.itens.map((i: any) => i.id);
  const { fixados, semCfop, naoDecididos } = await repo.fixarPadraoDeItens(r.nota.id, ids);

  return c.json({ ok: true, fixados, semCfop, naoDecididos });
});

/**
 * Marcar / desmarcar a nota como cancelada (23/09, NF 419887). Para o caso em que a
 * nota chegou mas o evento de cancelamento nao (ela viu no SAT). Reversivel, na trilha.
 */
app.post('/api/notas/:id/cancelada', async (c) => {
  const sessao = c.get('sessao');
  exigir(sessao, 'notas.importar');
  const corpo = z
    .object({ cancelada: z.boolean(), motivo: z.string().max(200).optional() })
    .parse(await c.req.json());
  const motivo = corpo.motivo?.trim() || (corpo.cancelada ? 'marcada à mão (cancelada na SEFAZ)' : 'desmarcada à mão');
  const mudou = await c.get('repo').marcarCancelada(c.req.param('id'), corpo.cancelada, motivo, 'manual');
  return c.json({ ok: true, mudou });
});

/**
 * Aplicar UM CFOP a varios itens da nota (botao "Aplicar na nota toda" e "Fixar para o
 * fornecedor"). Uma requisicao so, com o aprendizado em lote. Antes a tela mandava uma
 * requisicao por item, em fila: numa nota grande levava minutos, sem aviso, e uma falha
 * no meio parava o resto calada (audio da Taís, 23/09: "demora um tempao").
 */
app.post('/api/notas/:id/aplicar-cfop', async (c) => {
  const sessao = c.get('sessao');
  exigir(sessao, 'notas.editar_cfop');
  const corpo = z
    .object({
      cfop: z.string(),
      // A tela manda em fatias de ate 200: nota de 990 itens nao cabe numa invocacao so.
      itens: z.array(z.string()).min(1).max(200),
      escopo: z.enum(['item', 'fornecedor']).default('item'),
      anteriores: ESCOLHA_ANTERIORES,
      desde: DESDE_ANTERIORES,
    })
    .parse(await c.req.json());
  if (corpo.escopo === 'fornecedor') exigir(sessao, 'regras.fixar');
  const problema = validarValor('cfop', corpo.cfop);
  if (problema) return c.json({ erro: `CFOP de entrada: ${problema}` }, 400);
  const cfop = corpo.cfop.trim();

  const repo = c.get('repo');
  const r = await repo.obterNotaComItens(c.req.param('id'));
  if (!r) return c.json({ erro: 'nota não encontrada' }, 404);
  const alvo = new Set(corpo.itens);
  const linhas = (r.itens as any[]).filter((i) => alvo.has(i.id));

  // 17/11: um produto, um CFOP - antes de aprender e de gravar.
  {
    const parar = await travaOutroCfop(
      c, repo, { id: r.nota.id, competencia: r.nota.competencia ?? null },
      linhas.filter((i) => String(i.cfop_novo ?? '').trim() !== cfop || !cfopJaDecidido(i)).map((i) => alvoDoItem(i, cfop)),
      corpo.anteriores, corpo.desde,
    );
    if (parar) return parar;
  }

  const fixar = corpo.escopo === 'fornecedor';
  const acoes: { acao: any; valor: string }[] = [];
  for (const i of linhas) {
    const item = {
      nItem: i.n_item, cProd: i.c_prod, cEAN: i.c_ean, xProd: i.x_prod_original,
      NCM: i.ncm, CEST: i.cest, CFOP: i.cfop_original, uCom: i.unidade,
      qCom: i.quantidade, vUnCom: i.valor_unitario, vProd: i.valor_total,
      cstIcms: null, temIbsCbs: false,
    };
    const origem = String(i.cfop_origem ?? '');
    const sugestao = origem.startsWith('regra:')
      ? ({ valor: String(i.cfop_novo ?? ''), campo: 'cfop', origem, regraId: origem.slice(6) } as any)
      : null;
    for (const acao of aprender({
      item, emitCnpj: r.nota.emit_cnpj, campo: 'cfop', valorFinal: cfop, sugestao,
      fixar, apenasNiveis: fixar ? [5] : undefined,
    })) acoes.push({ acao, valor: String(i.cfop_novo ?? '') });
  }
  await repo.aprenderEmLote(r.nota.empresa_id, acoes);
  const res = await repo.aplicarCfopEmLote(r.nota.id, linhas, cfop, fixar ? 'manual:fixada' : 'manual');
  return c.json({ ok: true, ...res });
});

/**
 * Conferir, desconferir e marcar "não fechou" gravam trabalho: pedem alguma permissão de
 * edição de nota (15/10). Antes bastava ver a nota - e o papel "Somente leitura" poderia
 * conferir. Quem confere sem poder editar CFOP continua conferindo sem ensinar.
 */
const EDITAR_NOTA: Permissao[] = ['notas.editar_cfop', 'notas.editar_descricao', 'notas.editar_escrituracao'];

app.post('/api/notas/:id/conferir', async (c) => {
  const sessao = c.get('sessao');
  exigir(sessao, 'notas.visualizar');
  exigirAlguma(sessao, EDITAR_NOTA);

  const corpo = z
    .object({
      itens: z.array(z.string()).max(500).optional(),
      // 27/10 (auditoria): o CFOP que ela VIU em cada linha. Se a linha mudou no meio do
      // caminho (gravação atrasada, palpite atualizado ao abrir), aquela não é conferida.
      esperado: z.record(z.string(), z.string()).optional(),
      anteriores: ESCOLHA_ANTERIORES,
      desde: DESDE_ANTERIORES,
    })
    .parse(await c.req.json().catch(() => ({})));

  const repo = c.get('repo');
  const r = await repo.obterNotaComItens(c.req.param('id'));
  if (!r) return c.json({ erro: 'nota não encontrada' }, 404);

  // Sem lista = a nota inteira.
  let ids = corpo.itens ?? r.itens.map((i: any) => i.id);
  const divergentes: { itemId: string; nItem: number; agora: string; esperado: string }[] = [];
  if (corpo.esperado) {
    const porId = new Map(r.itens.map((i: any) => [i.id, i]));
    ids = ids.filter((id) => {
      const viu = corpo.esperado![id];
      const i: any = porId.get(id);
      if (viu === undefined || !i) return true;
      const agora = String(i.cfop_novo ?? '').trim();
      if (agora === viu.trim()) return true;
      divergentes.push({ itemId: id, nItem: i.n_item, agora, esperado: viu.trim() });
      return false;
    });
  }

  // 17/11: um produto, um CFOP. Conferir é decidir o CFOP que está na linha.
  {
    const naNota = new Map((r.itens as any[]).map((i) => [i.id, i]));
    const parar = await travaOutroCfop(
      c, repo, { id: r.nota.id, competencia: r.nota.competencia ?? null },
      ids.map((id) => naNota.get(id)).filter((i) => i && Number(i.revisado) !== 1 && String(i.cfop_novo ?? '').trim() !== '')
        .map((i) => alvoDoItem(i, String(i.cfop_novo).trim())),
      corpo.anteriores, corpo.desde,
    );
    if (parar) return parar;
  }

  // Conferir ensina (22/09): o CFOP que ela conferiu vira padrao aprendido, como se
  // tivesse digitado o mesmo valor. So o CFOP - descricao conferida pode ser a do
  // fornecedor, que nao e decisao de ninguem. Linha digitada a mao ja ensinou na hora.
  // Quem so pode ver a nota confere, mas nao ensina: ensinar CFOP e editar CFOP.
  const acoes = sessao.permissoes.has('notas.editar_cfop')
    ? aprendizadoDaConferencia(r.itens, r.nota.emit_cnpj, ids)
    : [];
  await repo.aprenderEmLote(r.nota.empresa_id, acoes);

  const conferidos = await repo.conferirItens(r.nota.id, ids);

  return c.json({ ok: true, conferidos, divergentes });
});

/** Desfaz a conferência de um item — o "me arrependi, quero olhar de novo". */
app.post('/api/itens/:id/desconferir', async (c) => {
  exigir(c.get('sessao'), 'notas.visualizar');
  exigirAlguma(c.get('sessao'), EDITAR_NOTA);
  await c.get('repo').desconferirItem(c.req.param('id'));
  return c.json({ ok: true });
});

// ------------------------------------------------------------------ regras

app.get('/api/empresas/:id/regras', async (c) => {
  exigir(c.get('sessao'), 'regras.visualizar');
  return c.json(
    await c.get('repo').listarRegras(c.req.param('id'), {
      suspeitas: c.req.query('suspeitas') === '1',
    }),
  );
});

// 27/10 (auditoria): padrão do produto que não bate com o que a contabilidade decidiu
// por último ao conferir. Mostra; corrigir é outro passo, escolhido na tela.
app.get('/api/empresas/:id/regras/desencontradas', async (c) => {
  exigir(c.get('sessao'), 'regras.visualizar');
  return c.json(await c.get('repo').regrasDesencontradas(c.req.param('id')));
});

app.post('/api/empresas/:id/regras/desencontradas/corrigir', async (c) => {
  exigir(c.get('sessao'), 'regras.aprovar');
  const corpo = z
    .object({ regras: z.array(z.object({ regraId: z.string(), valor: z.string() })).min(1).max(500) })
    .parse(await c.req.json().catch(() => ({})));
  return c.json({ ok: true, ...(await c.get('repo').corrigirRegrasDesencontradas(c.req.param('id'), corpo.regras)) });
});

// ------------------------------------------------------------------ Questor SYN

/**
 * 25/11 (Mateus: "o Questor tem que aceitar como a gente mandar"). O XML só leva o CFOP;
 * pelo SYN a nota vai com a natureza inteira, item por item (src/questor/). Só quem tem
 * `questor.enviar`. Nada aqui devolve o código de acesso nem o token.
 */
app.get('/api/questor/syn', (c) => {
  exigir(c.get('sessao'), 'questor.enviar');
  const cfg = configSyn(c.env);
  return c.json(cfg.ok ? { configurado: true, url: cfg.cfg.url } : { configurado: false, falta: cfg.falta });
});

async function arquivoQuestorDaNota(c: any, notaId: string): Promise<
  { resposta: Response } | { nota: any; empresa: any; arquivo: string; dataDocumentos: string }
> {
  const repo: Repo = c.get('repo');
  let r = await repo.obterNotaComItens(notaId);
  if (!r) return { resposta: c.json({ erro: 'nota não encontrada' }, 404) };
  // Valores fiscais a reler (0042, desonerado): o arquivo sai com os valores certos.
  if (r.itens.some((i: any) => Number(i.valores_lidos) !== 1) && await lerValoresFiscaisDaNota(c, r.nota.id, r.nota.r2_original)) {
    r = (await repo.obterNotaComItens(notaId))!;
  }
  const empresa = await repo.obterEmpresa(r.nota.empresa_id);
  if (!empresa) return { resposta: c.json({ erro: 'empresa fora do seu acesso' }, 404) };
  const obj = await c.env.XML_ORIGINAL.get(r.nota.r2_original);
  if (!obj) return { resposta: c.json({ erro: 'XML original não encontrado no arquivo' }, 500) };
  const naturezas = await repo.naturezasDaEmpresa(empresa.id);
  // 03/12: item sem extensão escolhida vai com a lembrada do produto, se houver.
  const itens = comExtensoesAprendidas(r.itens, await repo.extensoesAprendidas(empresa.id, r.nota.emit_cnpj, r.nota.competencia), naturezas, empresa.forma_pagamento);
  const m = notaParaEntrada(r.nota, itens, await obj.text(), naturezas, empresa.cnpj);
  if (!m.ok) return { resposta: c.json({ erro: `não dá para mandar ao Questor: ${m.erro}` }, 422) };
  const arquivo = montarEntradas200([m.entrada], await repo.regrasIcms(grupoIcms(empresa.regime)));
  return { nota: r.nota, empresa, arquivo, dataDocumentos: dataBr(m.entrada.dataEmissao) };
}

/** O arquivo que iria ao Questor, sem mandar: para conferir antes. */
app.get('/api/notas/:id/questor/arquivo', async (c) => {
  exigir(c.get('sessao'), 'questor.enviar');
  const a = await arquivoQuestorDaNota(c, c.req.param('id'));
  if ('resposta' in a) return a.resposta;
  return new Response(a.arquivo, {
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'content-disposition': `inline; filename="questor-entradas-${String(a.nota.numero ?? 'nota').replace(/\D/g, '')}.txt"`,
    },
  });
});

function clienteSyn(c: any): { cliente: ClienteSyn } | { resposta: Response } {
  const cfg = configSyn(c.env);
  if (!cfg.ok) return { resposta: c.json({ erro: 'O Questor SYN ainda não está configurado.', falta: cfg.falta }, 503) };
  return { cliente: new ClienteSyn(cfg.cfg) };
}

function erroDoSyn(c: any, e: unknown) {
  if (e instanceof ErroSyn) return c.json({ erro: e.message, status: e.status }, 502);
  throw e;
}

/** Situação do pedido de acesso desta empresa no Questor (a Alfa aprova lá). */
app.get('/api/empresas/:id/questor/acesso', async (c) => {
  exigir(c.get('sessao'), 'questor.enviar');
  const empresa = await c.get('repo').obterEmpresa(c.req.param('id'));
  if (!empresa) return c.json({ erro: 'empresa não encontrada' }, 404);
  const grupo = Number(c.req.query('grupo') ?? GRUPO_ENTRADAS);
  if (!(grupo in GRUPOS_SYN)) return c.json({ erro: 'grupo inválido', validos: Object.keys(GRUPOS_SYN).map(Number) }, 400);
  const s = clienteSyn(c);
  if ('resposta' in s) return s.resposta;
  try {
    const r = await s.cliente.buscarAcesso(empresa.cnpj, grupo);
    return c.json({ status: r.status, resposta: r.corpo });
  } catch (e) { return erroDoSyn(c, e); }
});

/**
 * Pede ao Questor acesso desta empresa. Corpo opcional `{ grupos: 'todos' | number[] }`;
 * sem corpo, só entradas (200). Um grupo recusado não impede os outros; o resultado
 * de cada grupo volta na resposta e o resumo fica na trilha.
 */
async function pedirAcessoSyn(c: any, cnpj: string, gruposBrutos: unknown, entidade: string, entidadeId: string) {
  const repo = c.get('repo');
  const grupos = gruposPedidos(gruposBrutos);
  if (!grupos) return c.json({ erro: 'grupo inválido', validos: Object.keys(GRUPOS_SYN).map(Number) }, 400);
  const s = clienteSyn(c);
  if ('resposta' in s) return s.resposta;

  const resultados: { grupo: number; nome: string; status: number; resposta?: unknown; erro?: string }[] = [];
  for (const grupo of grupos) {
    try {
      const r = await s.cliente.solicitarAcesso(cnpj, grupo);
      resultados.push({ grupo, nome: GRUPOS_SYN[grupo]!, status: r.status, resposta: r.corpo });
    } catch (e) {
      if (!(e instanceof ErroSyn)) throw e;
      resultados.push({ grupo, nome: GRUPOS_SYN[grupo]!, status: e.status, erro: e.message });
    }
  }
  const aceitos = resultados.filter((r) => !r.erro).length;
  await repo.auditoria().registrar({
    tenantId: repo.contexto.sessao.tenantId, usuarioId: repo.contexto.sessao.usuarioId,
    usuarioEmail: repo.contexto.sessao.email, acao: 'exportar', entidade, entidadeId,
    valorDepois: `Questor SYN · pedido de acesso (${grupos.map((g) => GRUPOS_SYN[g]).join(', ')}) · ${aceitos} de ${grupos.length} aceitos`,
    origem: 'manual', ip: repo.contexto.ip, requestId: repo.contexto.requestId,
  });
  if (!aceitos) return c.json({ erro: resultados[0]?.erro ?? 'o Questor recusou', resultados }, 502);
  return c.json({ status: 200, aceitos, resultados, resposta: resultados.length === 1 ? resultados[0]!.resposta : undefined });
}

app.post('/api/empresas/:id/questor/acesso', async (c) => {
  exigir(c.get('sessao'), 'questor.enviar');
  const empresa = await c.get('repo').obterEmpresa(c.req.param('id'));
  if (!empresa) return c.json({ erro: 'empresa não encontrada' }, 404);
  const corpo = (await c.req.json().catch(() => ({}))) as { grupos?: unknown };
  return pedirAcessoSyn(c, empresa.cnpj, corpo?.grupos, 'empresa', empresa.id);
});

/**
 * Só leitura: o que o escritório publicou no SYN para esta empresa (dados do escritório).
 * Filtros opcionais: ?grupo=&tipo=&de=&ate=&take= (passam direto para o SYN).
 */
app.get('/api/empresas/:id/questor/dados', async (c) => {
  exigir(c.get('sessao'), 'questor.enviar');
  const empresa = await c.get('repo').obterEmpresa(c.req.param('id'));
  if (!empresa) return c.json({ erro: 'empresa não encontrada' }, 404);
  const num = (v: string | undefined) => (v === undefined || v === '' || !Number.isFinite(Number(v)) ? undefined : Number(v));
  const s = clienteSyn(c);
  if ('resposta' in s) return s.resposta;
  try {
    const r = await s.cliente.buscarDadosEscritorio(empresa.cnpj, {
      grupo: num(c.req.query('grupo')), tipo: num(c.req.query('tipo')),
      de: c.req.query('de') || undefined, ate: c.req.query('ate') || undefined, take: num(c.req.query('take')),
    });
    return c.json({ status: r.status, resposta: r.corpo });
  } catch (e) { return erroDoSyn(c, e); }
});

/** Manda UMA nota ao Questor pelo SYN. Cada envio fica registrado; reenviar cria outra linha. */
app.post('/api/notas/:id/questor/enviar', async (c) => {
  exigir(c.get('sessao'), 'questor.enviar');
  const repo = c.get('repo');
  const a = await arquivoQuestorDaNota(c, c.req.param('id'));
  if ('resposta' in a) return a.resposta;
  const s = clienteSyn(c);
  if ('resposta' in s) return s.resposta;

  const sessao = c.get('sessao');
  const id = crypto.randomUUID();
  const agora = new Date().toISOString();
  const sha = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(a.arquivo))))
    .map((b) => b.toString(16).padStart(2, '0')).join('');
  let situacao = 'enviado';
  let dadoId: string | null = null;
  let resumo = '';
  let status = 200;
  try {
    const r = await s.cliente.inserirEntradas(a.empresa.cnpj, a.dataDocumentos, a.arquivo);
    dadoId = extrairDadoId(r.corpo);
    resumo = (typeof r.corpo === 'string' ? r.corpo : JSON.stringify(r.corpo)).slice(0, 500);
  } catch (e) {
    if (!(e instanceof ErroSyn)) throw e;
    situacao = 'erro';
    resumo = e.message.slice(0, 500);
    status = 502;
  }
  await c.env.DB.prepare(
    `INSERT INTO questor_envios (id, tenant_id, empresa_id, nota_id, data_documentos, dado_id, situacao, resposta,
       arquivo_sha256, criado_por, criado_em) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  ).bind(id, sessao.tenantId, a.empresa.id, a.nota.id, a.dataDocumentos, dadoId, situacao, resumo, sha, sessao.usuarioId, agora).run();
  await repo.auditoria().registrar({
    tenantId: sessao.tenantId, usuarioId: sessao.usuarioId, usuarioEmail: sessao.email,
    acao: 'exportar', entidade: 'nota', entidadeId: a.nota.id,
    valorDepois: `Questor SYN · ${situacao}${dadoId ? ` · dado ${dadoId}` : ''}`, origem: 'manual',
    ip: repo.contexto.ip, requestId: repo.contexto.requestId,
  });
  return c.json({ id, situacao, dadoId, resposta: resumo }, status as 200);
});

/** Os envios desta nota ao Questor, do mais novo para o mais antigo. */
app.get('/api/notas/:id/questor/envios', async (c) => {
  exigir(c.get('sessao'), 'questor.enviar');
  const nota = await c.get('repo').obterNotaComItens(c.req.param('id'));
  if (!nota) return c.json({ erro: 'nota não encontrada' }, 404);
  const { results } = await c.env.DB.prepare(
    `SELECT e.id, e.data_documentos, e.dado_id, e.situacao, e.resposta, e.criado_em, e.atualizado_em, u.nome AS criado_por_nome
       FROM questor_envios e LEFT JOIN usuarios u ON u.id = e.criado_por
      WHERE e.tenant_id = ? AND e.nota_id = ? ORDER BY e.criado_em DESC`,
  ).bind(c.get('sessao').tenantId, nota.nota.id).all();
  return c.json(results);
});

/**
 * Último envio ao Questor de cada nota da empresa num mês (tela XML corrigido, botão
 * "Enviar conferidas ao Questor", 30/11). Só o que precisa para marcar a nota e não
 * mandar duas vezes.
 */
app.get('/api/empresas/:id/questor/envios', async (c) => {
  exigir(c.get('sessao'), 'questor.enviar');
  const empresa = await c.get('repo').obterEmpresa(c.req.param('id'));
  if (!empresa) return c.json({ erro: 'empresa não encontrada' }, 404);
  const competencia = c.req.query('competencia') ?? '';
  if (!/^\d{4}-\d{2}$/.test(competencia)) return c.json({ erro: 'competência AAAA-MM' }, 400);
  const { results } = await c.env.DB.prepare(
    `SELECT e.nota_id, e.situacao, e.criado_em, e.dado_id
       FROM questor_envios e JOIN notas n ON n.id = e.nota_id
      WHERE e.tenant_id = ? AND e.empresa_id = ? AND n.competencia = ?
      ORDER BY e.criado_em DESC`,
  ).bind(c.get('sessao').tenantId, empresa.id, competencia).all<any>();
  // Vale o último envio de cada nota; um "enviado" anterior a um erro continua valendo.
  // `vezes` (03/12): quantas vezes a nota já foi, para a tela mostrar "2ª vez".
  const porNota = new Map<string, any>();
  const vezes = new Map<string, number>();
  for (const e of results) {
    if (e.situacao === 'enviado') vezes.set(e.nota_id, (vezes.get(e.nota_id) ?? 0) + 1);
    const atual = porNota.get(e.nota_id);
    if (!atual || (atual.situacao !== 'enviado' && e.situacao === 'enviado')) porNota.set(e.nota_id, e);
  }
  return c.json([...porNota.values()].map((e) => ({ ...e, vezes: vezes.get(e.nota_id) ?? 0 })));
});

/** Pergunta ao Questor como ficou um envio e guarda a resposta. */
app.get('/api/questor/envios/:id', async (c) => {
  exigir(c.get('sessao'), 'questor.enviar');
  const sessao = c.get('sessao');
  const envio = await c.env.DB.prepare('SELECT * FROM questor_envios WHERE tenant_id = ? AND id = ?')
    .bind(sessao.tenantId, c.req.param('id')).first<any>();
  if (!envio) return c.json({ erro: 'envio não encontrado' }, 404);
  // a nota precisa estar no escopo de quem pergunta
  if (!(await c.get('repo').obterNotaComItens(envio.nota_id))) return c.json({ erro: 'envio não encontrado' }, 404);
  if (!envio.dado_id && envio.resposta) {
    // Envios gravados antes de o sistema conhecer o campo `dadosId`: o id está na resposta guardada.
    let corpo: unknown = envio.resposta;
    try { corpo = JSON.parse(envio.resposta); } catch { /* texto */ }
    const achado = typeof corpo === 'object' ? extrairDadoId(corpo) : null;
    if (achado) {
      await c.env.DB.prepare('UPDATE questor_envios SET dado_id = ? WHERE id = ?').bind(achado, envio.id).run();
      envio.dado_id = achado;
    }
  }
  if (!envio.dado_id) return c.json({ ...envio, consulta: null });
  const s = clienteSyn(c);
  if ('resposta' in s) return s.resposta;
  try {
    const r = await s.cliente.buscarLog(envio.dado_id);
    const resumo = (typeof r.corpo === 'string' ? r.corpo : JSON.stringify(r.corpo)).slice(0, 2000);
    await c.env.DB.prepare('UPDATE questor_envios SET resposta = ?, atualizado_em = ? WHERE id = ?')
      .bind(resumo, new Date().toISOString(), envio.id).run();
    return c.json({ ...envio, consulta: r.corpo });
  } catch (e) { return erroDoSyn(c, e); }
});

/**
 * Notas de juros e multa que entraram antes de o sistema guardar a finalidade (03/12,
 * Taís: "tu conseguiria fazer desde 1º do 11?"). Lê finNFe/tpNFDebito do XML original de
 * cada nota do mês ainda sem finalidade e, nas de débito de juros e multa, põe x949.050
 * como o importador faz hoje. Em fatias (`limite`, `depois`), para rodar o mês inteiro.
 */
app.post('/api/notas/finalidade/acertar', async (c) => {
  const sessao = c.get('sessao');
  exigir(sessao, 'notas.editar_cfop');
  exigir(sessao, 'empresas.todas');
  const { competencia, limite, depois } = z.object({
    competencia: z.string().regex(/^\d{4}-\d{2}$/),
    limite: z.number().int().min(1).max(200).default(50),
    depois: z.string().max(60).default(''),
  }).parse(await c.req.json());
  const repo: Repo = c.get('repo');
  const { results } = await c.env.DB.prepare(
    `SELECT n.id, n.numero, n.r2_original, n.emit_nome, e.razao_social AS empresa
       FROM notas n JOIN empresas e ON e.id = n.empresa_id
      WHERE n.tenant_id = ? AND n.competencia = ? AND n.fin_nfe IS NULL AND n.id > ?
      ORDER BY n.id LIMIT ?`,
  ).bind(sessao.tenantId, competencia, depois, limite).all<any>();
  const jurosMulta: { notaId: string; numero: string | null; empresa: string; fornecedor: string | null; itens: number }[] = [];
  const semXml: string[] = [];
  for (const n of results) {
    const obj = n.r2_original ? await c.env.XML_ORIGINAL.get(n.r2_original) : null;
    if (!obj) { semXml.push(n.id); continue; }
    const f = finalidadeDoXml(await obj.text());
    const itens = await repo.acertarFinalidade(n.id, f.finNFe, f.tpNFDebito);
    if (notaDeJurosEMulta(f)) jurosMulta.push({ notaId: n.id, numero: n.numero ?? null, empresa: n.empresa, fornecedor: n.emit_nome ?? null, itens });
  }
  return c.json({
    lidas: results.length - semXml.length, jurosMulta, semXml,
    proximo: results.length === limite ? results[results.length - 1].id : null,
  });
});

// ------------------------------------------------------------------ exportação

// Apagar nota: some com os itens, o XML guardado no R2 e a nota. As REGRAS
// aprendidas ficam — elas sao conhecimento do escritorio sobre o fornecedor, nao
// pertencem a nota que por acaso as ensinou. Quem quiser tirar a regra tem
// `regras.apagar` para isso.
app.delete('/api/notas/:id', async (c) => {
  const s = c.get('sessao');
  exigir(s, 'notas.apagar');
  const id = c.req.param('id');

  const nota = await c.env.DB
    .prepare('SELECT id, chave, numero, r2_original FROM notas WHERE tenant_id = ? AND id = ?')
    .bind(s.tenantId, id)
    .first<any>();
  if (!nota) return c.json({ erro: 'nota não encontrada' }, 404);

  // A auditoria vem ANTES: se o R2 falhar, o registro de que alguem mandou
  // apagar nao pode sumir junto.
  await new Auditoria(c.env.DB, c.env.AUDIT_SEED).registrar({
    tenantId: s.tenantId, usuarioId: s.usuarioId, usuarioEmail: s.email,
    acao: 'excluir', entidade: 'nota', entidadeId: id,
    campo: 'chave', valorAntes: nota.chave, valorDepois: null,
    origem: 'manual', ip: c.req.header('CF-Connecting-IP') ?? null,
    requestId: c.req.header('CF-Ray') ?? null,
  });

  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM itens WHERE tenant_id = ? AND nota_id = ?').bind(s.tenantId, id),
    c.env.DB.prepare('DELETE FROM apuracao_marcas WHERE tenant_id = ? AND nota_id = ?').bind(s.tenantId, id),
    c.env.DB.prepare('DELETE FROM notas WHERE tenant_id = ? AND id = ?').bind(s.tenantId, id),
  ]);

  if (nota.r2_original) {
    // O arquivo some depois das linhas: XML orfao no R2 e desperdicio, linha
    // apontando para arquivo que nao existe e erro na tela.
    try {
      await c.env.XML_ORIGINAL.delete(nota.r2_original);
    } catch {
      // Nao desfaz a exclusao por causa do arquivo.
    }
  }

  return c.json({ ok: true });
});

// Apagar empresa: leva junto notas, itens, XMLs, regras e fornecedores dela.
// Destrutivo de verdade — por isso exige o CNPJ digitado, como confirmacao.
app.delete('/api/empresas/:id', async (c) => {
  const s = c.get('sessao');
  exigir(s, 'empresas.apagar');
  const id = c.req.param('id');

  const empresa = await c.env.DB
    .prepare('SELECT id, cnpj, razao_social FROM empresas WHERE tenant_id = ? AND id = ?')
    .bind(s.tenantId, id)
    .first<any>();
  if (!empresa) return c.json({ erro: 'empresa não encontrada' }, 404);

  const confirmacao = (c.req.query('confirmar') ?? '').replace(/\D/g, '');
  if (confirmacao !== empresa.cnpj) {
    return c.json(
      { erro: 'para apagar, confirme o CNPJ do cliente', cnpjEsperado: empresa.cnpj },
      400,
    );
  }

  const { results: notas } = await c.env.DB
    .prepare('SELECT id, r2_original FROM notas WHERE tenant_id = ? AND empresa_id = ?')
    .bind(s.tenantId, id)
    .all<any>();

  await new Auditoria(c.env.DB, c.env.AUDIT_SEED).registrar({
    tenantId: s.tenantId, usuarioId: s.usuarioId, usuarioEmail: s.email,
    acao: 'excluir', entidade: 'empresa', entidadeId: id,
    campo: 'razao_social', valorAntes: `${empresa.razao_social} (${notas.length} nota(s))`,
    valorDepois: null, origem: 'manual', ip: c.req.header('CF-Connecting-IP') ?? null,
    requestId: c.req.header('CF-Ray') ?? null,
  });

  await c.env.DB.batch([
    c.env.DB.prepare(
      'DELETE FROM itens WHERE tenant_id = ? AND nota_id IN (SELECT id FROM notas WHERE tenant_id = ? AND empresa_id = ?)',
    ).bind(s.tenantId, s.tenantId, id),
    c.env.DB.prepare('DELETE FROM notas WHERE tenant_id = ? AND empresa_id = ?').bind(s.tenantId, id),
    c.env.DB.prepare('DELETE FROM regras WHERE tenant_id = ? AND empresa_id = ?').bind(s.tenantId, id),
    c.env.DB.prepare('DELETE FROM fornecedores WHERE tenant_id = ? AND empresa_id = ?').bind(s.tenantId, id),
    c.env.DB.prepare('DELETE FROM lotes_importacao WHERE tenant_id = ? AND empresa_id = ?').bind(s.tenantId, id),
    c.env.DB.prepare('DELETE FROM produtos_nao_fecharam WHERE tenant_id = ? AND empresa_id = ?').bind(s.tenantId, id),
    c.env.DB.prepare('DELETE FROM produto_atencao WHERE tenant_id = ? AND empresa_id = ?').bind(s.tenantId, id),
    c.env.DB.prepare('DELETE FROM apuracao_marcas WHERE tenant_id = ? AND empresa_id = ?').bind(s.tenantId, id),
    c.env.DB.prepare('DELETE FROM usuario_empresas WHERE empresa_id = ?').bind(id),
    // 04/11: captura_empresas aponta para a empresa (chave estrangeira). Sem esta linha,
    // apagar empresa com a busca no SAT ligada dava erro 500.
    c.env.DB.prepare('DELETE FROM captura_empresas WHERE tenant_id = ? AND empresa_id = ?').bind(s.tenantId, id),
    c.env.DB.prepare('DELETE FROM naturezas_empresa WHERE tenant_id = ? AND empresa_id = ?').bind(s.tenantId, id),
    c.env.DB.prepare('DELETE FROM empresas WHERE tenant_id = ? AND id = ?').bind(s.tenantId, id),
  ]);

  for (const n of notas) {
    if (!n.r2_original) continue;
    try {
      await c.env.XML_ORIGINAL.delete(n.r2_original);
    } catch {
      // idem
    }
  }

  return c.json({ ok: true, notasApagadas: notas.length });
});

/**
 * A nota ORIGINAL, legível, cruzada com o que o app guarda. Só leitura.
 * `?formato=xml` baixa o arquivo exatamente como o fornecedor assinou.
 */
app.get('/api/notas/:id/original', async (c) => {
  exigir(c.get('sessao'), 'notas.visualizar');
  const r = await c.get('repo').obterNotaComItens(c.req.param('id'));
  if (!r) return c.json({ erro: 'nota não encontrada' }, 404);

  const obj = r.nota.r2_original ? await c.env.XML_ORIGINAL.get(r.nota.r2_original) : null;
  if (!obj) return c.json({ erro: 'XML original não encontrado no arquivo' }, 404);
  const xml = await obj.text();

  if (c.req.query('formato') === 'xml') {
    return new Response(xml, {
      headers: {
        'Content-Type': 'application/xml; charset=utf-8',
        'Content-Disposition': `attachment; filename="${r.nota.chave}-original.xml"`,
        'cache-control': 'no-store',
      },
    });
  }

  const nota = lerNotaOriginal(xml);
  const comparacao = compararComApp(nota, r.itens);
  // A chave e o total do cabeçalho também são cópia: conferimos junto.
  const cabecalho: { campo: string; noXml: string; noApp: string }[] = [];
  if ((nota.chave ?? '') !== String(r.nota.chave ?? '')) {
    cabecalho.push({ campo: 'chave', noXml: nota.chave ?? '—', noApp: String(r.nota.chave ?? '—') });
  }
  if (nota.totais['vNF'] !== null && Math.abs((nota.totais['vNF'] ?? 0) - Number(r.nota.valor_total ?? 0)) > 0.005) {
    cabecalho.push({ campo: 'valor total', noXml: String(nota.totais['vNF']), noApp: String(r.nota.valor_total) });
  }

  return c.json({
    notaId: r.nota.id,
    hashGuardado: r.nota.hash_original ?? null,
    nota: { ...nota, itens: undefined },
    itens: comparacao.itens,
    soNoApp: comparacao.soNoApp,
    divergenciasCabecalho: cabecalho,
    divergencias: comparacao.divergencias + cabecalho.length,
  });
});

/**
 * O DANFE da nota para salvar em PDF e mandar ao cliente (reunião 25/09). Página
 * de impressão montada do XML original guardado — nada do que foi tratado entra.
 */
app.get('/api/notas/:id/danfe', async (c) => {
  exigir(c.get('sessao'), 'notas.visualizar');
  const r = await c.get('repo').obterNotaComItens(c.req.param('id'));
  if (!r) return c.text('Nota não encontrada.', 404);
  const obj = r.nota.r2_original ? await c.env.XML_ORIGINAL.get(r.nota.r2_original) : null;
  if (!obj) return c.text('XML original não encontrado no arquivo.', 404);
  // ?imprimir=0: a tela da antecipação/DIFAL mostra o DANFE ao lado, sem abrir a impressão.
  const html = danfeHtml(lerNotaOriginal(await obj.text()), { cancelada: !!r.nota.cancelada_em, imprimir: c.req.query('imprimir') !== '0' });
  return new Response(html, {
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
});

/**
 * Monta o XML corrigido de uma nota e diz o que mudou. Não grava nem audita:
 * quem chama decide se isto é prévia (tela) ou exportação (arquivo).
 */
async function montarCorrigido(c: any, notaId: string) {
  const r = await c.get('repo').obterNotaComItens(notaId);
  if (!r) return null;
  const obj = r.nota.r2_original ? await c.env.XML_ORIGINAL.get(r.nota.r2_original) : null;
  if (!obj) return { r, erro: 'XML original não encontrado no arquivo' as const };
  const original: string = await obj.text();

  const { xml } = gerarXmlCorrigido(
    original,
    r.itens.map((i: any) => ({ nItem: i.n_item, cfop: i.cfop_novo, xProd: i.x_prod_novo })),
  );
  const invariantes = verificarInvariantes(original, xml);

  const alteracoes: { nItem: number; campo: 'CFOP' | 'xProd'; antes: string; depois: string }[] = [];
  for (const i of r.itens) {
    const cfop = String(i.cfop_novo ?? '').trim();
    if (cfop && cfop !== String(i.cfop_original ?? '')) {
      alteracoes.push({ nItem: i.n_item, campo: 'CFOP', antes: String(i.cfop_original ?? ''), depois: cfop });
    }
    const desc = String(i.x_prod_novo ?? '').trim();
    if (desc && desc !== String(i.x_prod_original ?? '').trim()) {
      alteracoes.push({ nItem: i.n_item, campo: 'xProd', antes: String(i.x_prod_original ?? ''), depois: desc });
    }
  }
  const semCfop = r.itens.filter((i: any) => !String(i.cfop_novo ?? '').trim()).length;
  const conferidos = r.itens.filter((i: any) => i.revisado === 1).length;
  return { r, xml, invariantes, alteracoes, semCfop, conferidos, falhas: invariantes.filter((i) => !i.ok) };
}

/** Prévia do XML corrigido DE VERDADE (o mesmo que seria baixado), com o que mudou. Só leitura. */
app.get('/api/notas/:id/xml-corrigido/previa', async (c) => {
  exigir(c.get('sessao'), 'notas.visualizar');
  const m = await montarCorrigido(c, c.req.param('id'));
  if (!m) return c.json({ erro: 'nota não encontrada' }, 404);
  if ('erro' in m) return c.json({ erro: m.erro }, 404);
  return c.json({
    notaId: m.r.nota.id, numero: m.r.nota.numero, emitNome: m.r.nota.emit_nome, chave: m.r.nota.chave,
    itens: m.r.itens.length, conferidos: m.conferidos, semCfop: m.semCfop,
    alteracoes: m.alteracoes, invariantes: m.invariantes,
    exportavel: m.falhas.length === 0 && m.semCfop === 0,
    xml: m.xml,
  });
});

/**
 * Todos os XML corrigidos da competência num .zip.
 *
 * Entra só nota 100% CONFERIDA: item que ninguém olhou sairia com o palpite do
 * sistema, e palpite não entra no Questor com cara de decisão (cláusulas 3.1 "d" e
 * 9.4). O que ficou de fora não some: vai listado, com motivo, no LEIA-ME do zip.
 */
app.get('/api/empresas/:id/xml-corrigidos.zip', async (c) => {
  exigir(c.get('sessao'), 'notas.exportar');
  const repo = c.get('repo');
  const empresaId = c.req.param('id');
  const competencia = c.req.query('competencia') || undefined;
  if (!competencia || !/^\d{4}-\d{2}$/.test(competencia)) {
    return c.json({ erro: 'escolha a competência (AAAA-MM) para exportar em lote' }, 400);
  }
  const empresa = await repo.obterEmpresa(empresaId);
  if (!empresa) return c.json({ erro: 'empresa não encontrada' }, 404);

  const notas = await repo.listarNotas(empresaId, competencia);
  const arquivos: { nome: string; conteudo: string }[] = [];
  const dentro: string[] = [];
  const fora: string[] = [];

  for (const n of notas) {
    const rotulo = `NF ${n.numero} · ${n.emit_nome ?? n.emit_cnpj}`;
    if (n.cancelada_em) { fora.push(`${rotulo} — cancelada (não entra na escrituração)`); continue; }
    if (Number(n.estorno) === 1) { fora.push(`${rotulo} — ESTORNO: lançar manualmente nas saídas`); continue; }
    if (Number(n.itens_sem_cfop) > 0) { fora.push(`${rotulo} — ${n.itens_sem_cfop} item(ns) sem CFOP de entrada`); continue; }
    if (Number(n.itens_revisados) < Number(n.total_itens)) {
      fora.push(`${rotulo} — ${n.itens_revisados} de ${n.total_itens} itens conferidos`);
      continue;
    }
    const m = await montarCorrigido(c, n.id);
    if (!m || 'erro' in m) { fora.push(`${rotulo} — XML original não encontrado`); continue; }
    if (m.falhas.length > 0) {
      fora.push(`${rotulo} — não passou na validação: ${m.falhas.map((f) => f.nome).join('; ')}`);
      continue;
    }
    arquivos.push({ nome: `${n.chave}-corrigido.xml`, conteudo: m.xml });
    dentro.push(rotulo);
  }

  if (arquivos.length === 0) {
    return c.json({
      erro: 'nenhuma nota desta competência está 100% conferida ainda',
      falhas: fora.slice(0, 50).map((f) => ({ nome: f })),
    }, 422);
  }

  const leiaMe =
    `XML corrigidos — ${empresa.razao_social} (${empresa.cnpj}) — competência ${competencia}\r\n` +
    `Gerado em ${repo.agora()} por ${c.get('sessao').email}\r\n\r\n` +
    `NESTE ARQUIVO: ${dentro.length} nota(s), todas com todos os itens conferidos.\r\n` +
    dentro.map((d) => `  ✓ ${d}`).join('\r\n') +
    `\r\n\r\nFICARAM DE FORA: ${fora.length} nota(s).\r\n` +
    (fora.length ? fora.map((f) => `  ✕ ${f}`).join('\r\n') : '  (nenhuma)') +
    `\r\n\r\nSó CFOP e descrição do produto são alterados no XML. O original assinado continua guardado, sem alteração.\r\n`;
  arquivos.push({ nome: 'LEIA-ME.txt', conteudo: '\uFEFF' + leiaMe });

  await repo.auditoria().registrar({
    tenantId: repo.contexto.sessao.tenantId,
    usuarioId: repo.contexto.sessao.usuarioId,
    usuarioEmail: repo.contexto.sessao.email,
    acao: 'exportar', entidade: 'empresa', entidadeId: empresaId,
    valorDepois: `xml corrigidos em lote · ${competencia} · ${dentro.length} nota(s), ${fora.length} de fora`,
    origem: 'manual', ip: repo.contexto.ip, requestId: repo.contexto.requestId,
  });

  return new Response(montarZip(arquivos), {
    headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="xml-corrigidos-${empresa.cnpj}-${competencia}.zip"`,
      'cache-control': 'no-store',
    },
  });
});

app.get('/api/notas/:id/xml-corrigido', async (c) => {
  exigir(c.get('sessao'), 'notas.exportar');
  const repo = c.get('repo');
  const r = await repo.obterNotaComItens(c.req.param('id'));
  if (!r) return c.json({ erro: 'nota não encontrada' }, 404);

  const obj = await c.env.XML_ORIGINAL.get(r.nota.r2_original);
  if (!obj) return c.json({ erro: 'XML original não encontrado no arquivo' }, 500);
  const original = await obj.text();

  // 27/10, auditoria: item sem CFOP de entrada saía com o CFOP de SAÍDA do fornecedor (5102).
  // Agora acontece de propósito no NCM dividido; o .zip já recusava, a nota avulsa não.
  const semEntrada = r.itens.filter((i: any) => !/^[123]\d{3}$/.test(String(i.cfop_novo ?? '').trim()));
  if (semEntrada.length > 0) {
    return c.json({
      erro: `exportação bloqueada: ${semEntrada.length === 1 ? 'o item' : 'os itens'} ${semEntrada.map((i: any) => i.n_item).join(', ')} ${semEntrada.length === 1 ? 'está' : 'estão'} sem CFOP de entrada`,
    }, 422);
  }

  const correcoes = r.itens.map((i: any) => ({
    nItem: i.n_item,
    cfop: i.cfop_novo,
    xProd: i.x_prod_novo,
  }));

  const { xml } = gerarXmlCorrigido(original, correcoes);
  const invariantes = verificarInvariantes(original, xml);
  const falhas = invariantes.filter((i) => !i.ok);

  // Nota corrompida não sai daqui.
  if (falhas.length > 0) {
    return c.json({ erro: 'exportação bloqueada: a nota não passou na validação', falhas }, 422);
  }

  await repo.auditoria().registrar({
    tenantId: repo.contexto.sessao.tenantId,
    usuarioId: repo.contexto.sessao.usuarioId,
    usuarioEmail: repo.contexto.sessao.email,
    acao: 'exportar', entidade: 'nota', entidadeId: r.nota.id,
    valorDepois: `xml corrigido · ${r.itens.length} itens`, origem: 'manual',
    ip: repo.contexto.ip, requestId: repo.contexto.requestId,
  });

  return new Response(xml, {
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Content-Disposition': `attachment; filename="${r.nota.chave}-corrigido.xml"`,
    },
  });
});

/** Dados de escrituração que NÃO vão para o XML (ver src/rules/campos.ts). */
app.get('/api/notas/:id/escrituracao.csv', async (c) => {
  exigir(c.get('sessao'), 'notas.exportar');
  const r = await c.get('repo').obterNotaComItens(c.req.param('id'));
  if (!r) return c.json({ erro: 'nota não encontrada' }, 404);

  const cab = [
    'chave', 'item', 'codigo_fornecedor', 'ean', 'ncm', 'descricao_original',
    'descricao_corrigida', 'cfop_original', 'cfop_entrada', 'cst_entrada',
    'conta_contabil', 'credito_icms', 'credito_pis', 'credito_cofins',
    'valor', 'origem_cfop', 'revisado',
  ];
  const linhas = r.itens.map((i: any) =>
    [
      r.nota.chave, i.n_item, i.c_prod, i.c_ean, i.ncm, i.x_prod_original,
      i.x_prod_novo, i.cfop_original, i.cfop_novo, i.cst_entrada, i.conta_contabil,
      i.credito_icms, i.credito_pis, i.credito_cofins, i.valor_total,
      i.cfop_origem, i.revisado === 1 ? 'S' : 'N',
    ]
      .map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`)
      .join(';'),
  );

  return new Response([cab.join(';'), ...linhas].join('\n'), {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${r.nota.chave}-escrituracao.csv"`,
    },
  });
});

/** Publica de proposito - ver o middleware. */
app.get('/api/saude', (c) => c.json({ ok: true, ambiente: c.env.AMBIENTE }));

/**
 * Credenciais de teste, para a tela de login preencher sozinha no ambiente local.
 *
 * Existe porque durante os testes com o pessoal da ALFA a senha e digitada dezenas
 * de vezes por dia e errar a digitacao vira ruido no lugar de sinal.
 *
 * Responde 404 quando LOGIN_DEMO nao esta definido - que e o caso de qualquer
 * deploy, ja que .dev.vars nao sobe. Sem chave, sem rota: nao ha caminho em que
 * uma instalacao publica sirva senha para quem pedir.
 */
app.get('/api/local', (c) => {
  // Duas travas, não uma. A ausência de LOGIN_DEMO já bastaria — mas um
  // `wrangler secret put` feito por engano, ou uma linha copiada do dev para o
  // `vars`, e a produção passaria a servir credencial de admin a quem pedir.
  if (c.env.AMBIENTE === 'producao') return c.json({ erro: 'rota não encontrada' }, 404);
  const bruto = c.env.LOGIN_DEMO;
  if (!bruto) return c.json({ erro: 'rota não encontrada' }, 404);
  const corte = bruto.indexOf('|');
  if (corte < 1) return c.json({ erro: 'rota não encontrada' }, 404);
  return c.json({
    email: bruto.slice(0, corte),
    senha: bruto.slice(corte + 1),   // a senha da cria a cada `preparar-local`
  });
});

// Rota de API não encontrada devolve JSON, e não a tela — senão o cliente recebe
// HTML onde esperava erro e o problema aparece como "JSON inválido" três camadas adiante.
app.all('/api/*', (c) => c.json({ erro: 'rota não encontrada' }, 404));

/** Qualquer outro caminho é a aplicação: serve o arquivo, ou o index.html. */
app.all('*', async (c) => {
  const r = await c.env.ASSETS.fetch(c.req.raw);
  if (r.status !== 404) return r;
  const url = new URL(c.req.url);
  url.pathname = '/index.html';
  return c.env.ASSETS.fetch(new Request(url.toString(), c.req.raw));
});

/**
 * Ponto de entrada interno, só para a plataforma do cartório (outro Worker da mesma
 * conta, ligado por service binding). Não é rota: de fora não se chega aqui. Ver
 * src/interno.ts.
 */
export { ConsultaAdnCartorio } from './interno';

/**
 * Cron (wrangler.jsonc, a cada 15 minutos): a busca automática na SEF. Cada rodada
 * cuida de uma empresa só e faz pouco — ver executarBuscaAutomatica.
 */
export default {
  fetch: app.fetch,
  async scheduled(_ev: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil((async () => {
      try {
        const r = await executarBuscaAutomatica(env as unknown as AmbienteCaptura & { AUDIT_SEED: string });
        if (r) console.log(`busca automática: ${r.empresa}: ${r.resultado}`);
      } catch (e) {
        console.error(`busca automática falhou: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
      }
    })());
  },
};
