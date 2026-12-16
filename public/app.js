/* Alfa Fiscal — cliente.
 *
 * Sem framework e sem passo de build: o protótipo era assim, o app é pequeno, e uma
 * dependência a menos é uma coisa a menos para quebrar num deploy.
 *
 * Regra que atravessa este arquivo: a TELA NÃO DECIDE O QUE É GRAVE. O servidor manda
 * `estilo` e `alertas` prontos por item, e `resumo` da nota. Assim o critério é um só e
 * está coberto por teste — a tela só pinta.
 */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const estado = {
  filtroNotas: 'todas',
  // Vieram prontas (27/10): notas com os itens abertos (▸) na lista e onde ela estava,
  // para a lista não voltar ao começo depois de salvar, conferir ou voltar de uma nota.
  notasAbertasNaLista: new Set(),
  // O CFOP que a lista das que vieram prontas MOSTROU em cada item (nota -> item -> CFOP).
  // Vai junto no "✓ Conferir": se a linha mudou por trás, aquela não é conferida (27/10).
  miniVistos: new Map(),
  // Notas "prontas" em que, ao conferir, ficou item com aviso (preço fora do normal, NCM
  // mudou...): saem das prontas e vão para "precisam de você" (05/11).
  notasComAviso: new Set(),
  rolagemNotas: null, // { notaId, topo } da nota aberta pela lista: o "← Notas" volta para ela
  reabrindo: null,
  pendenciasNaTela: null,
  dataDe: '',   // período de emissão em Notas carregadas (AAAA-MM-DD), pedido da Taís 29/09
  dataAte: '',
  importacoes: [],
  importacaoId: '',
  agruparFornecedor: false,
  fornecedoresFechados: new Set(),
  eu: null,
  empresas: [],
  empresaId: null,
  demo: null,   // par de teste do modo local, quando /api/local responde
  desafioMfa: null,
  competencia: '',
  competencias: [],
  notas: [],
  notaAberta: null,
  filtro: 'todos',
  busca: '',
};

// ------------------------------------------------------------------ api

/**
 * O que a pessoa logada pode. Vive aqui no escopo do módulo, e não dentro de uma
 * função, porque as telas de lista também precisam dela — quando isto era um
 * `const` local, `renderNotas` e `renderEmpresas` quebravam com
 * "pode is not defined" e a tabela aparecia vazia, sem erro visível.
 *
 * Esconder botão é conveniência, não segurança: cada rota confere a permissão
 * por conta própria no servidor.
 */
function pode(p) {
  return !!estado.eu?.permissoes?.includes(p);
}

async function api(caminho, opcoes = {}) {
  const r = await fetch(caminho, {
    credentials: 'same-origin',
    headers: opcoes.body instanceof FormData ? {} : { 'Content-Type': 'application/json' },
    ...opcoes,
  });
  // O 401 do PRÓPRIO login significa "e-mail ou senha inválidos" — não sessão
  // vencida. A mensagem errada manda o usuário procurar o problema no lugar
  // errado. Foi bug de verdade: a primeira tentativa de entrar em produção
  // mostrou "sessão expirada" para quem nunca tinha tido sessão nenhuma.
  // As duas etapas do login ficam de fora: 401 nelas quer dizer "credencial
  // errada", não "sessão vencida". Tratar igual mandava o usuário de volta para
  // a primeira tela, com os campos limpos, ao errar um dígito do código — e a
  // mensagem "sessão expirada" o fazia procurar o problema no lugar errado.
  const ROTAS_DE_ENTRADA = ['/api/login', '/api/login/mfa'];
  if (r.status === 401 && !ROTAS_DE_ENTRADA.includes(caminho)) {
    mostrarLogin();
    throw new Error('sessão expirada');
  }
  const ct = r.headers.get('Content-Type') ?? '';
  const corpo = ct.includes('json') ? await r.json() : await r.text();
  // Senha redefinida por um administrador: o servidor recusa tudo até a troca.
  // A tela abre o formulário em vez de mostrar um 403 seco em cada clique.
  if (r.status === 403 && corpo && corpo.deveTrocarSenha) {
    if (!$('#modal-fundo').classList.contains('hidden')) { /* já está aberto */ }
    else abrirTrocaDeSenha(true);
  }
  // 17/11: um produto, um CFOP. O servidor não gravou porque o mesmo produto já está com
  // outro CFOP em nota conferida. A pergunta mora aqui, e não em cada botão, para valer em
  // todo caminho que grava CFOP - inclusive os que ainda vão ser escritos.
  if (r.status === 409 && corpo?.codigo === 'outro-cfop' && typeof opcoes.body === 'string') {
    const escolha = await perguntarOutroCfop(corpo.conflitos ?? [], corpo.mes ?? null);
    if (!escolha) {
      throw Object.assign(
        new Error('você fechou a pergunta sem escolher. O produto já tem outro CFOP em notas conferidas, e nada foi gravado.'),
        { outroCfopSemDecisao: true, status: 409 },
      );
    }
    return api(caminho, { ...opcoes, body: JSON.stringify({ ...JSON.parse(opcoes.body), ...escolha }) });
  }
  if (!r.ok) throw Object.assign(new Error(corpo?.erro ?? 'erro'), { dados: corpo, status: r.status });
  return corpo;
}

/**
 * Um produto, um CFOP (17/11, Mateus: "isso não pode acontecer de forma alguma").
 *
 * A Taís mudava o CFOP de um produto e as notas já conferidas ficavam com o de antes,
 * sem aviso. Agora o servidor recusa gravar e esta janela mostra as notas anteriores.
 * As escolhas seguem a regra dela ("o certo é o último, mas só de 01.11 pra frente"):
 * trocar as do mês desta nota para cá e deixar as mais antigas, trocar todas, ou deixar
 * todas. Fechar sem escolher não grava nada.
 *
 * Tem janela própria (não usa o modal da tela) porque pode abrir por cima de outra
 * janela ou da "Conferindo…", e em fila: conferir vários itens seguidos faz uma pergunta
 * de cada vez.
 */
let filaOutroCfop = Promise.resolve();
function perguntarOutroCfop(conflitos, mes) {
  const vez = filaOutroCfop.then(() => abrirPerguntaOutroCfop(conflitos, mes));
  filaOutroCfop = vez.catch(() => {});
  return vez;
}
function abrirPerguntaOutroCfop(conflitos, mes) {
  return new Promise((resolve) => {
    const porItem = new Map();
    for (const c of conflitos) for (const a of c.anteriores ?? []) porItem.set(a.itemId, a);
    const todas = [...porItem.values()];
    const mesDe = (a) => String(a.competencia ?? a.emissao ?? '').slice(0, 7);
    const doMes = mes ? todas.filter((a) => mesDe(a) >= mes) : todas;
    const antigas = todas.length - doMes.length;
    const cfops = [...new Set(conflitos.map((c) => c.cfop))];
    const para = cfops.length === 1 ? ` para ${cfops[0]}` : '';
    const mesBr = mes ? `01/${mes.slice(5, 7)}/${mes.slice(0, 4)}` : '';
    const notas = (q) => `${q} ${q === 1 ? 'nota' : 'notas'}`;
    const MOSTRA = 12;
    const blocos = conflitos.map((c) => {
      const linhas = (c.anteriores ?? []).slice(0, MOSTRA).map((a) => `<tr>
          <td>${esc(dataCurta(a.emissao))}</td>
          <td class="mono">${esc(a.numero ?? '')}</td>
          <td class="mono"><b>${esc(a.cfop)}</b></td>
          <td class="tiny">${esc(a.quem ?? '—')}${a.quando ? ` · ${esc(dataCurta(a.quando))}` : ''}</td>
          <td class="tiny">${mes && mesDe(a) < mes ? 'mês anterior' : ''}</td>
        </tr>`).join('');
      const resto = (c.anteriores ?? []).length - MOSTRA;
      return `<p class="dialogo-destaque">${esc(c.produto || `item ${c.nItem}`)} <span class="tiny">· nesta nota: <b>${esc(c.cfop)}</b></span></p>
        <div class="scroll outro-cfop-tabela"><table>
          <thead><tr><th>Emissão</th><th>Nota</th><th>CFOP</th><th>Conferido por</th><th></th></tr></thead>
          <tbody>${linhas}</tbody></table></div>
        ${resto > 0 ? `<p class="dialogo-texto sutil">e mais ${notas(resto)}.</p>` : ''}`;
    }).join('');

    // Os botões, do mais provável para o menos (regra da Taís: troca do mês para cá).
    const botoes = [];
    if (doMes.length && antigas) {
      botoes.push(['mes', `Trocar as de ${mesBr} para cá (${doMes.length}) e deixar as mais antigas`, true]);
      botoes.push(['todas', `Trocar todas (${todas.length})`, false]);
      botoes.push(['manter', 'Deixar todas como estão', false]);
    } else if (doMes.length) {
      botoes.push(['todas', `Trocar ${todas.length === 1 ? 'a nota anterior' : `as ${todas.length} anteriores`}${para}`, true]);
      botoes.push(['manter', 'Deixar como estão', false]);
    } else {
      botoes.push(['manter', 'Deixar as anteriores como estão (são de meses anteriores)', true]);
      botoes.push(['todas', `Trocar todas mesmo assim (${todas.length})`, false]);
    }

    const fundo = document.createElement('div');
    fundo.className = 'modal-fundo outro-cfop';
    fundo.innerHTML = `<div class="modal largo" role="dialog" aria-modal="true" aria-labelledby="outro-cfop-titulo">
      <header id="outro-cfop-titulo">${conflitos.length === 1 ? 'Este produto já está com outro CFOP' : `${conflitos.length} produtos já estão com outro CFOP`}</header>
      <div class="body">
        <p class="dialogo-texto">O mesmo produto, deste fornecedor, já foi conferido <b>nesta empresa</b> com outro CFOP. Um produto não fica com dois CFOPs: escolha o que fazer com as notas anteriores. Nada foi gravado ainda.</p>
        ${blocos}
        <ul class="dialogo-lista">
          <li><b>Trocar</b>: as notas anteriores passam${para || ' para o CFOP desta nota'}. Se alguma já foi para o Questor, corrija lá também.</li>
          <li><b>Deixar como estão</b>: ficam com o CFOP delas, de propósito, e o sistema não pergunta mais sobre elas.</li>
        </ul>
      </div>
      <footer>
        <button class="btn" type="button" data-outro-cfop="">Cancelar, não gravar</button>
        ${botoes.map(([v, rotulo, principal]) => `<button class="btn${principal ? ' primary' : ''}" type="button" data-outro-cfop="${v}">${esc(rotulo)}</button>`).join('')}
      </footer></div>`;

    const fechar = (resposta) => {
      document.removeEventListener('keydown', tecla, true);
      fundo.remove();
      resolve(resposta);
    };
    // Esc fecha só esta janela (e não a que estiver por baixo).
    const tecla = (ev) => { if (ev.key === 'Escape') { ev.stopPropagation(); fechar(null); } };
    document.addEventListener('keydown', tecla, true);
    fundo.addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-outro-cfop]');
      if (!b) return;
      const v = b.dataset.outroCfop;
      fechar(v === 'mes' ? { anteriores: 'igualar', desde: mes }
        : v === 'todas' ? { anteriores: 'igualar' }
          : v === 'manter' ? { anteriores: 'manter' } : null);
    });
    document.body.appendChild(fundo);
  });
}

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const moeda = (v) =>
  v == null ? '—' : Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const dataCurta = (iso) => (iso ? String(iso).slice(0, 10).split('-').reverse().join('/') : '—');
/** Data e hora locais, para distinguir duas importacoes do mesmo dia. */
const dataHora = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return dataCurta(iso);
  return d.toLocaleDateString('pt-BR') + ' ' + d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
};

// ------------------------------------------------------------------ login

$('#form-login').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('#btn-entrar');
  btn.disabled = true;
  $('#login-erro').classList.add('hidden');
  try {
    const r = await api('/api/login', {
      method: 'POST',
      body: JSON.stringify({ email: $('#login-email').value.trim(), senha: $('#login-senha').value, lembrar: !!$('#login-lembrar')?.checked }),
    });

    // Senha certa, sessão ainda não. Pedimos o segundo fator sem sair da tela.
    if (r && r.mfaRequerido) {
      estado.desafioMfa = r.desafio;
      $('#passo-mfa').classList.remove('hidden');
      $('#login-email').disabled = true;
      $('#login-senha').disabled = true;
      $('#btn-entrar').classList.add('hidden');
      $('#mfa-codigo').focus();
      return;
    }

    await iniciar();
    if (r && r.deveTrocarSenha) abrirTrocaDeSenha(true);
  } catch (err) {
    // 15/10 (Taís): depois de 5 senhas erradas a entrada fica bloqueada 15 minutos e,
    // nesse tempo, até a senha certa recebe a mesma resposta. O servidor não diz "conta
    // bloqueada" de propósito (revelaria que o e-mail existe); a tela explica o que fazer.
    const msg = err.message || 'não foi possível entrar';
    $('#login-erro').textContent = msg === 'e-mail ou senha inválidos'
      ? 'E-mail ou senha inválidos. Se você errou a senha várias vezes, a entrada fica bloqueada por 15 minutos, mesmo com a senha certa: espere e tente de novo, ou use "Esqueci minha senha".'
      : msg;
    $('#login-erro').classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
});

/* Credenciais de teste na tela de login.
   So aparece se /api/local responder — o que exige LOGIN_DEMO no .dev.vars, que
   nao sobe em deploy nenhum. Em producao o fetch da 404 e nada acontece. */
(async function cartaoLocal() {
  try {
    const r = await fetch('/api/local');
    if (!r.ok) return;
    const { email, senha } = await r.json();
    if (!email || !senha) return;

    $('#demo-email').textContent = email;
    $('#demo-senha').textContent = senha;
    $('#cartao-local').classList.remove('hidden');

    estado.demo = { email, senha };
    $('#btn-preencher').addEventListener('click', preencherDemo);
    preencherDemo();   // ja chega preenchido: um Enter e voce esta dentro

    for (const b of $$('#cartao-local .copiar')) {
      b.addEventListener('click', async () => {
        const texto = $('#' + b.dataset.alvo).textContent;
        try { await navigator.clipboard.writeText(texto); } catch {
          // clipboard bloqueado (http sem localhost, permissao negada): seleciona
          // o texto para o Ctrl+C funcionar. Botao que nao faz nada e pior que
          // botao que faz metade.
          const faixa = document.createRange();
          faixa.selectNodeContents($('#' + b.dataset.alvo));
          const sel = getSelection(); sel.removeAllRanges(); sel.addRange(faixa);
        }
        const antes = b.textContent;
        b.textContent = 'copiado';
        setTimeout(() => { b.textContent = antes; }, 1200);
      });
    }
  } catch { /* sem rota, sem cartao */ }
})();

/* Trocar senha dentro do app.
   Faltava, e a falta apareceu do pior jeito: a senha do primeiro admin em
   producao foi digitada as cegas, sem confirmacao, e a unica saida era um
   script na maquina de quem publicou. */
function abrirTrocaDeSenha(forcado = false) {
  abrirModal(forcado ? 'Defina uma senha nova' : 'Trocar senha', `
    ${forcado ? '<p class="page-desc">Sua senha precisa ser trocada antes de continuar.</p>' : ''}
    <div class="campo">
      <label class="fl" for="ts-atual">Senha atual</label>
      <input type="password" id="ts-atual" autocomplete="current-password">
    </div>
    <div class="campo">
      <label class="fl" for="ts-nova">Senha nova</label>
      <input type="password" id="ts-nova" autocomplete="new-password">
    </div>
    <div class="campo">
      <label class="fl" for="ts-confirma">Repita a senha nova</label>
      <input type="password" id="ts-confirma" autocomplete="new-password">
    </div>
    <p class="page-desc">Pelo menos 12 caracteres. Uma frase longa vale mais que
      símbolo estranho — e você não vai anotá-la num papel.</p>
    <p class="page-desc"><b>Todas as sessões abertas serão encerradas</b>, aqui e em
      qualquer outro computador. Menos esta.</p>
  `, async () => {
    const atual = $('#ts-atual').value;
    const nova = $('#ts-nova').value;
    // Confere aqui tambem: erro de digitacao nao precisa de ida ao servidor,
    // e foi exatamente o que fez a senha do primeiro admin sair errada.
    if (nova !== $('#ts-confirma').value) throw new Error('as duas senhas novas não batem');
    if (!atual || !nova) throw new Error('preencha os três campos');
    await api('/api/trocar-senha', {
      method: 'POST',
      body: JSON.stringify({ senhaAtual: atual, senhaNova: nova }),
    });
    alerta('Senha trocada. As outras sessões foram encerradas.');
  });
}

$('#btn-trocar-senha').addEventListener('click', (e) => {
  e.preventDefault();
  abrirTrocaDeSenha();
});

/* ------------------------------------------------------------------ cadastro */

/** Três formulários no mesmo cartão: entrar, pedir acesso, esquecer a senha. */
function mostrarFormulario(qual) {
  for (const [id, nome] of [['#form-login', 'login'], ['#form-cadastro', 'cadastro'], ['#form-esqueci', 'esqueci'], ['#form-acesso', 'acesso']]) {
    $(id).classList.toggle('hidden', nome !== qual);
  }
  for (const p of ['cadastro', 'esqueci']) {
    $(`#${p}-erro`).classList.add('hidden');
    $(`#${p}-ok`).classList.add('hidden');
    $(`#${p}-campos`).classList.remove('hidden');
  }
}
const mostrarCadastro = (mostrar) => mostrarFormulario(mostrar ? 'cadastro' : 'login');

$('#link-esqueci').addEventListener('click', (e) => { e.preventDefault(); mostrarFormulario('esqueci'); });
$('#btn-voltar-login3').addEventListener('click', (e) => { e.preventDefault(); mostrarFormulario('login'); });
$('#btn-voltar-login4').addEventListener('click', () => mostrarFormulario('login'));

$('#btn-esqueci').addEventListener('click', async (e) => {
  e.preventDefault();
  const btn = $('#btn-esqueci');
  btn.disabled = true;
  $('#esqueci-erro').classList.add('hidden');
  try {
    const r = await api('/api/esqueci', {
      method: 'POST', body: JSON.stringify({ email: $('#esq-email').value.trim() }),
    });
    $('#esqueci-campos').classList.add('hidden');
    $('#esqueci-msg').textContent = r.mensagem;
    $('#esqueci-ok').classList.remove('hidden');
  } catch (err) {
    $('#esqueci-erro').textContent = err.message || 'não foi possível registrar o pedido';
    $('#esqueci-erro').classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
});

$('#link-criar-conta').addEventListener('click', (e) => { e.preventDefault(); mostrarCadastro(true); });

// Link de convite abre direto no cadastro, com o código já preenchido: quem
// recebe o link não precisa entender o que fazer com um código solto.
// 23/10: é assim que entra gente nova — a gestora gera o link em "+ Novo usuário" e a
// pessoa cria a conta aqui, com o e-mail duas vezes (não há e-mail de confirmação).
const modoConvite = { codigo: new URLSearchParams(location.search).get('convite') };
(async () => {
  if (!modoConvite.codigo) return;
  $('#cad-convite').value = modoConvite.codigo;
  $('#cad-convite-campo').classList.add('hidden');
  $('#cad-email2-campo').classList.remove('hidden');
  $('#cadastro-titulo').textContent = 'Criar sua conta';
  $('#btn-cadastrar').textContent = 'Criar conta e entrar';
  mostrarFormulario('cadastro');
  try {
    const r = await api('/api/convite/ver', {
      method: 'POST', body: JSON.stringify({ codigo: modoConvite.codigo }),
    });
    $('#cadastro-convite-info').textContent =
      `O escritório te convidou para entrar como ${r.papel}. Preencha seus dados e crie sua senha.`;
    $('#cadastro-convite-info').classList.remove('hidden');
    $('#cad-nome').focus();
  } catch (err) {
    // Link vencido, usado ou cancelado: diz na hora, antes de a pessoa preencher tudo.
    $('#cadastro-campos').classList.add('hidden');
    $('#cadastro-msg').textContent = err.message || 'este link não vale mais';
    $('#cadastro-ok').classList.remove('hidden');
  }
})();
$('#btn-voltar-login').addEventListener('click', (e) => { e.preventDefault(); mostrarCadastro(false); });
$('#btn-voltar-login2').addEventListener('click', () => mostrarCadastro(false));

/* Link de acesso (23/10): /?acesso=CODIGO. Quem administra criou a conta (ou pediu
   senha nova) e mandou o link; aqui a pessoa cria a senha dela e entra pelo login
   normal, que pede o segundo fator se ela tiver. */
const acesso = { codigo: new URLSearchParams(location.search).get('acesso') };
const tirarAcessoDaUrl = () => {
  const u = new URL(location.href);
  u.searchParams.delete('acesso');
  history.replaceState(null, '', u.pathname + u.search + u.hash);
};
const erroAcesso = (m) => {
  $('#acesso-erro').textContent = m;
  $('#acesso-erro').classList.remove('hidden');
};
(async () => {
  if (!acesso.codigo) return;
  mostrarFormulario('acesso');
  $('#acesso-erro').classList.add('hidden');
  try {
    const r = await api('/api/acesso/ver', {
      method: 'POST', body: JSON.stringify({ codigo: acesso.codigo }),
    });
    acesso.email = r.email;
    $('#acesso-titulo').textContent = r.motivo === 'senha' ? 'Criar uma senha nova' : 'Criar sua senha';
    $('#acesso-ola').textContent = r.motivo === 'senha'
      ? `Olá, ${r.nome}. Crie uma senha nova para entrar no Alfa Fiscal.`
      : `Olá, ${r.nome}. Crie sua senha para entrar no Alfa Fiscal.`;
    $('#acesso-email').value = r.email;
    $('#acesso-campos').classList.remove('hidden');
    $('#acesso-senha').focus();
  } catch (err) {
    erroAcesso(err.message || 'este link não vale mais');
  }
})();
$('#btn-voltar-login5').addEventListener('click', (e) => {
  e.preventDefault();
  tirarAcessoDaUrl();
  mostrarFormulario('login');
});
$('#btn-acesso').addEventListener('click', async (e) => {
  e.preventDefault();
  const btn = $('#btn-acesso');
  $('#acesso-erro').classList.add('hidden');
  const senha = $('#acesso-senha').value;
  if (senha !== $('#acesso-senha2').value) return erroAcesso('as duas senhas não são iguais');
  btn.disabled = true;
  try {
    await api('/api/acesso/usar', {
      method: 'POST', body: JSON.stringify({ codigo: acesso.codigo, senha }),
    });
    tirarAcessoDaUrl();
    // Entra pelo caminho de sempre: mesmo formulário, mesmo segundo fator.
    $('#login-email').value = acesso.email;
    $('#login-senha').value = senha;
    mostrarFormulario('login');
    $('#form-login').requestSubmit();
  } catch (err) {
    erroAcesso(err.message || 'não foi possível salvar a senha');
  } finally {
    btn.disabled = false;
  }
});

$('#btn-cadastrar').addEventListener('click', async (e) => {
  e.preventDefault();
  const btn = $('#btn-cadastrar');
  const erro = (m) => {
    $('#cadastro-erro').textContent = m;
    $('#cadastro-erro').classList.remove('hidden');
  };
  $('#cadastro-erro').classList.add('hidden');

  const senha = $('#cad-senha').value;
  // Confere aqui as duas senhas: é erro de digitação, não precisa de servidor —
  // e no cadastro ele custa caro, porque a pessoa fica com uma conta cuja senha
  // não é a que ela pensa, esperando aprovação para descobrir isso.
  if (senha !== $('#cad-senha2').value) return erro('as duas senhas não são iguais');
  if (!$('#cad-nome').value.trim()) return erro('informe seu nome');
  const email = $('#cad-email').value.trim();
  if (modoConvite.codigo && email.toLowerCase() !== $('#cad-email2').value.trim().toLowerCase()) {
    return erro('os dois e-mails não são iguais');
  }

  btn.disabled = true;
  try {
    const r = await api('/api/cadastrar', {
      method: 'POST',
      body: JSON.stringify({
        nome: $('#cad-nome').value.trim(),
        email,
        senha,
        convite: $('#cad-convite').value.trim() || undefined,
      }),
    });
    if (r.liberado) {
      // Conta criada pelo link da gestora: entra direto, pelo login de sempre.
      const u = new URL(location.href);
      u.searchParams.delete('convite');
      history.replaceState(null, '', u.pathname + u.search + u.hash);
      $('#login-email').value = email;
      $('#login-senha').value = senha;
      mostrarFormulario('login');
      $('#form-login').requestSubmit();
      return;
    }
    $('#cadastro-campos').classList.add('hidden');
    $('#cadastro-msg').textContent = r.mensagem;
    $('#cadastro-ok').classList.remove('hidden');
  } catch (err) {
    erro(err.message || 'não foi possível registrar o pedido');
  } finally {
    btn.disabled = false;
  }
});

$('#btn-mfa').addEventListener('click', async () => {
  const btn = $('#btn-mfa');
  btn.disabled = true;
  $('#login-erro').classList.add('hidden');
  try {
    const r = await api('/api/login/mfa', {
      method: 'POST',
      body: JSON.stringify({ desafio: estado.desafioMfa, codigo: $('#mfa-codigo').value, lembrar: !!$('#login-lembrar')?.checked }),
    });
    await iniciar();
    if (r && r.deveTrocarSenha) abrirTrocaDeSenha(true);
  } catch (err) {
    $('#login-erro').textContent = err.message || 'código não confere';
    $('#login-erro').classList.remove('hidden');
    // Desafio vencido ou gasto: a mensagem manda começar de novo, e sem isto não
    // existia controle nenhum para isso — os campos ficavam travados e o botão
    // Entrar escondido. Só F5 resolvia.
    if (err && err.dados && err.dados.expirado) mostrarLogin();
    else $('#mfa-codigo').select();
  } finally {
    btn.disabled = false;
  }
});

// Enter no campo do código confirma, em vez de reenviar a senha.
$('#mfa-codigo').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); $('#btn-mfa').click(); }
});

/* ---------------------------------------------------------------- segurança */

async function abrirSeguranca() {
  const est = await api('/api/mfa');

  if (est.ativo) {
    abrirModal('Segundo fator', `
      <p class="page-desc"><b>Está ligado.</b> Confirmado em
        ${est.confirmadoEm ? new Date(est.confirmadoEm).toLocaleDateString('pt-BR') : '—'}.
        Códigos de recuperação ainda válidos: <b>${est.codigosRestantes}</b>.</p>
      <p class="page-desc">Para desligar, confirme sua senha e um código do aplicativo.
        As duas coisas, porque desligar a proteção não pode ser mais fácil do que usá-la.</p>
      <div class="campo">
        <label class="fl" for="sg-senha">Sua senha</label>
        <input type="password" id="sg-senha" autocomplete="current-password">
      </div>
      <div class="campo">
        <label class="fl" for="sg-codigo">Código do aplicativo</label>
        <input type="text" id="sg-codigo" inputmode="numeric" maxlength="6" placeholder="000000">
      </div>
    `, async () => {
      await api('/api/mfa/desativar', {
        method: 'POST',
        body: JSON.stringify({ senha: $('#sg-senha').value, codigo: $('#sg-codigo').value }),
      });
      alerta('Segundo fator desligado.');
    });
    $('#modal-ok').textContent = 'Desligar';
    return;
  }

  const ini = await api('/api/mfa/iniciar', { method: 'POST' });
  abrirModal('Ligar o segundo fator', `
    <p class="page-desc">Abra seu aplicativo autenticador (Google Authenticator, Authy,
      1Password, o que você usar) e cadastre esta chave:</p>
    <p style="text-align:center;margin:.6rem 0">
      <code style="font-size:1.05rem;letter-spacing:.08em;user-select:all;background:#fff;
        border:1px solid #dfe8f2;border-radius:6px;padding:.4rem .6rem;display:inline-block">
        ${esc(ini.segredoLegivel)}</code>
    </p>
    <p class="page-desc">No aplicativo, escolha <b>“inserir chave manualmente”</b> ou
      <b>“inserir código de configuração”</b>. O nome da conta pode ser qualquer coisa.</p>
    <div class="campo">
      <label class="fl" for="sg-conf">Digite o código que o aplicativo mostrar</label>
      <input type="text" id="sg-conf" inputmode="numeric" maxlength="6" placeholder="000000">
    </div>
    <p class="page-desc">Só depois que este código conferir é que o segundo fator liga —
      assim um erro de cadastro aparece agora, e não no próximo login.</p>
  `, async () => {
    const r = await api('/api/mfa/confirmar', {
      method: 'POST', body: JSON.stringify({ codigo: $('#sg-conf').value }),
    });
    mostrarCodigosRecuperacao(r.codigosRecuperacao);
  });
  $('#modal-ok').textContent = 'Confirmar';
}

function mostrarCodigosRecuperacao(codigos) {
  // Aparecem UMA vez. Só o hash fica no banco — nem administrador vê de novo.
  setTimeout(() => {
    abrirModal('Guarde estes códigos agora', `
      <p class="page-desc"><b>Segundo fator ligado.</b> Estes oito códigos são a sua
        saída se o celular sumir. Cada um serve uma vez.</p>
      <p class="page-desc"><b>Eles não aparecem de novo</b> — no banco fica só o
        embaralhado deles. Copie para onde você guarda senhas, ou imprima.</p>
      <pre style="background:#fff;border:1px solid #dfe8f2;border-radius:6px;padding:.7rem;
        font-size:.95rem;line-height:1.8;user-select:all;text-align:center">${codigos.map(esc).join('\n')}</pre>
    `, async () => {});
    $('#modal-cancelar').classList.add('hidden');
    $('#modal-ok').textContent = 'Guardei';
  }, 30);
}

$('#btn-seguranca').addEventListener('click', (e) => {
  e.preventDefault();
  abrirSeguranca().catch((err) => alerta(err.message));
});

$('#btn-sair').addEventListener('click', async (e) => {
  e.preventDefault();
  // Só mostra o login DEPOIS de o servidor confirmar. O `catch {}` seguido de
  // mostrarLogin() pintava a tela de deslogado sem revogar a sessão: numa
  // máquina compartilhada, a próxima pessoa dava F5 e entrava com o cookie
  // ainda válido. É o mesmo padrão de engolir erro, agora no cliente.
  try {
    await api('/api/logout', { method: 'POST' });
    mostrarLogin();
  } catch (err) {
    alerta('Não consegui encerrar a sessão no servidor. '
      + 'Você continua conectado — tente de novo antes de deixar este computador.');
  }
});

/* Preenche o formulario com o par de teste do modo local, se houver.
   Fica separado de proposito: o cartao chama na carga e o mostrarLogin chama
   depois de sair, e as duas coisas acontecem em ordem imprevisivel. */
function preencherDemo() {
  if (!estado.demo) return false;
  $('#login-email').value = estado.demo.email;
  $('#login-senha').value = estado.demo.senha;
  return true;
}

function mostrarLogin() {
  $('#tela-app').classList.add('hidden');
  $('#tela-login').classList.remove('hidden');
  if (destinoDepoisDoLogin()) $('#form-login .sub').textContent = 'Entre para abrir a tela nova';
  // Desfaz a segunda etapa: voltar ao login com os campos travados e o botão
  // sumido deixaria a tela num beco sem saída.
  estado.desafioMfa = null;
  $('#passo-mfa').classList.add('hidden');
  $('#mfa-codigo').value = '';
  $('#login-email').disabled = false;
  $('#login-senha').disabled = false;
  $('#btn-entrar').classList.remove('hidden');
  // Limpar a senha ao voltar para o login e correto — mas no modo local a tela
  // deve voltar pronta. Foi bug de verdade: o cartao preenchia na carga e o
  // boot, que roda depois e cai aqui quando nao ha sessao, apagava o campo.
  // O resultado dependia de qual fetch terminava primeiro.
  if (!preencherDemo()) $('#login-senha').value = '';
}

// ------------------------------------------------------------------ shell

$$('#nav button').forEach((b) => b.addEventListener('click', () => irPara(b.dataset.view)));

/* Fornecedores e padroes sao POR EMPRESA — o banco sempre separou
   (UNIQUE tenant + empresa + CNPJ), mas a tela nao dizia, e um menu chamado
   "Cadastros" com as tres juntas dava a entender que a lista era global.
   Agora o titulo dessas telas carrega o nome da empresa selecionada. */
function nomeEmpresaAtual() {
  const e = (estado.empresas || []).find((x) => x.id === estado.empresaId);
  return e ? e.razao_social : null;
}

function marcarEscopo() {
  const nome = nomeEmpresaAtual();
  const faixa = $('#empresa-atual');
  const emp = (estado.empresas || []).find((x) => x.id === estado.empresaId);
  if (faixa) {
    faixa.classList.toggle('hidden', !emp);
    faixa.innerHTML = emp
      ? `<span class="rotulo">Empresa aberta</span><span class="nome">${esc(emp.razao_social)}</span><span class="cnpj">CNPJ ${esc(String(emp.cnpj).replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5'))}</span>`
        // Sem regime, as regras do Simples e a antecipação não têm como valer (28/09).
        + (emp.regime ? `<span class="regime-ok">${esc(nomeRegime(emp.regime))}</span>`
          : pode('empresas.editar')
            ? '<button type="button" class="aviso-regime" data-informar-regime title="Abrir o cadastro para informar">⚠ Regime tributário não informado — informar</button>'
            : '<span class="aviso-regime">⚠ Regime tributário não informado</span>')
      : '';
  }
  if ($('#sel-empresa') && estado.empresaId && $('#sel-empresa').value !== estado.empresaId && !$('#sel-empresa').classList.contains('pendente')) {
    $('#sel-empresa').value = estado.empresaId;
  }
  for (const id of ['#escopo-fornecedores', '#escopo-regras', '#escopo-relatorios', '#escopo-xml', '#escopo-apuracao']) {
    const el = $(id);
    if (el) el.textContent = nome ? `de ${nome}` : 'nenhuma empresa selecionada';
  }
}

const TELAS = ['v1', 'v2', 'v3', 'vOriginal', 'vEmpresas', 'vFornecedores', 'vRegras', 'vRelatorios', 'vApuracao', 'vRegrasIcms', 'vUsuarios', 'vPapeis', 'vCertificados', 'vCaptura', 'vConversas', 'vSegmentos'];

function telaAtual() {
  return TELAS.find((v) => !$('#' + v).classList.contains('hidden')) ?? 'v1';
}

/**
 * O endereco guarda empresa, tela e nota aberta (#e=…&t=…&n=…). Atualizar a pagina
 * (F5) ou voltar do navegador reabre o mesmo lugar - antes voltava sempre para a
 * lista, e ela tinha que achar a nota de novo (audio de 23/09).
 */
function gravarEndereco(view = telaAtual()) {
  const p = new URLSearchParams();
  if (estado.empresaId) p.set('e', estado.empresaId);
  p.set('t', view);
  if ((view === 'v2' || view === 'vOriginal') && estado.notaAberta?.nota?.id) p.set('n', estado.notaAberta.nota.id);
  try { history.replaceState(null, '', '#' + p.toString()); } catch { /* sem historia: segue */ }
}

async function restaurarEndereco() {
  const p = new URLSearchParams(location.hash.slice(1));
  const e = p.get('e');
  if (e && e !== estado.empresaId && estado.empresas.some((x) => x.id === e)) {
    $('#sel-empresa').value = e;
    await trocarEmpresa(e);
  }
  const t = p.get('t');
  const n = p.get('n');
  if (n && (t === 'v2' || t === 'vOriginal')) {
    try { await abrirNota(n); return; } catch { /* nota apagada ou sem acesso: fica na lista */ }
  }
  // Link direto para uma conversa do assistente e uma resposta dela (#t=vConversas&c=…&m=…).
  if (t === 'vConversas' && p.get('c')) convs.pedida = { id: p.get('c'), msg: p.get('m') };
  if (t && TELAS.includes(t) && t !== 'v2' && t !== 'vOriginal') irPara(t);
}

function irPara(view) {
  $$('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  TELAS.forEach((v) => $('#' + v).classList.toggle('hidden', v !== view));
  marcarEscopo();
  gravarEndereco(view);
  if (view === 'v1') estado.pendenciasNaTela = atualizarPendencias();
  if (view === 'vEmpresas') renderEmpresas();
  if (view === 'vFornecedores') carregarFornecedores();
  if (view === 'vRegras') carregarRegras();
  if (view === 'v3') abrirXmlCorrigido();
  if (view === 'vRelatorios') return abrirRelatorios();
  if (view === 'vApuracao') return abrirApuracao();
  if (view === 'vRegrasIcms') carregarRegrasIcms();
  if (view === 'vUsuarios') carregarUsuarios();
  if (view === 'vPapeis') carregarPapeis();
  if (view === 'vCertificados') carregarCertificados();
  if (view === 'vCaptura') carregarCaptura();
  if (view === 'vConversas') carregarConversas();
  if (view === 'vSegmentos') carregarSegmentos();
}

/* Trocar de empresa pede OK (reunião 25/09). Escolher no seletor sozinho
   não troca: o botão OK aparece e a faixa de cima continua dizendo em qual
   empresa ela está até confirmar. */
function marcarTrocaPendente() {
  const sel = $('#sel-empresa');
  const pendente = !!sel.value && sel.value !== estado.empresaId;
  sel.classList.toggle('pendente', pendente);
  // 13/10 (Taís): o OK fica sempre à vista; com a empresa já aberta, ele reaplica o ano e o mês.
  const aviso = $('#troca-pendente');
  aviso.classList.toggle('hidden', !pendente);
  if (pendente) aviso.textContent = `Ainda em ${nomeEmpresaAtual() ?? '—'}. Clique OK para trocar.`;
}

$('#sel-empresa').addEventListener('change', marcarTrocaPendente);
$('#empresa-atual').addEventListener('click', (ev) => {
  if (!ev.target.closest('[data-informar-regime]')) return;
  const emp = (estado.empresas || []).find((x) => x.id === estado.empresaId);
  if (emp) formularioEmpresa(emp);
});
$('#btn-empresa-ok').addEventListener('click', async () => {
  const id = $('#sel-empresa').value;
  if (id && id !== estado.empresaId) await trocarEmpresa(id);
  else await aplicarCompetencia();
  marcarTrocaPendente();
});

async function trocarEmpresa(empresaId) {
  estado.empresaId = empresaId;
  estado.notaAberta = null;
  marcarEscopo();
  // O ano e o mês escolhidos valem para a empresa nova se ela tiver notas nesse mês
  // (13/10, Taís: "coloquei outubro e apareceram as de setembro"). Antes a troca zerava o
  // filtro mas o seletor continuava dizendo outubro. Se a empresa nova não tem aquele
  // mês, o seletor volta para "todos" — nunca diz um mês e mostra outro.
  estado.competencia = '';
  estado.importacaoId = '';
  // 25/09: depois do OK a tela ficava 2-3 s mostrando a empresa anterior. Eram
  // três buscas uma depois da outra, sem nenhum sinal. Agora vão juntas, e a
  // tela avisa que está abrindo a empresa (o aviso só aparece se demorar).
  const aviso = setTimeout(() => mostrarEspera(`Abrindo ${nomeEmpresaAtual() ?? 'a empresa'}…`), 150);
  try {
    await Promise.all([carregarCompetencias(), carregarImportacoes()]);
    // carregarCompetencias redesenha os seletores mantendo ano e mês se a empresa nova os tiver.
    const ano = $('#sel-ano').value, mes = $('#sel-mes').value;
    estado.competencia = ano && mes ? `${ano}-${mes}` : ano || '';
    estado.notas = await api(`/api/empresas/${empresaId}/notas${estado.competencia ? `?competencia=${estado.competencia}` : ''}`);
    renderNotas();
    // Trocar de empresa nao pode deixar na tela a lista da empresa anterior.
    const aberta = ['vFornecedores', 'vRegras', 'vRelatorios', 'v3', 'vApuracao']
      .find((v) => !$('#' + v).classList.contains('hidden'));
    if (aberta === 'vApuracao') await abrirApuracao();
    if (aberta === 'vFornecedores') await carregarFornecedores();
    if (aberta === 'vRegras') await carregarRegras();
    if (aberta === 'vRelatorios') await abrirRelatorios();
    if (aberta === 'v3') await abrirXmlCorrigido();
  } finally {
    clearTimeout(aviso);
    esconderEspera();
  }
  gravarEndereco();
  marcarTrocaPendente();
}

/**
 * Ano e mes, nesta ordem, porque e assim que a contadora procura: primeiro o
 * exercicio, depois a competencia. Uma empresa com 200 notas nao se acha numa
 * lista unica - foi o proprio pedido dela, falando de "empresas aqui que sao
 * 200 notas e que a gente tambem nao vai fazer tudo no mesmo dia".
 *
 * As opcoes vem de /competencias, NAO das notas ja filtradas. Antes elas saiam
 * do resultado da busca, e o seletor se destruia sozinho: escolhia setembro, a
 * busca voltava so com setembro, o seletor era remontado a partir dela, e
 * agosto sumia da lista. Quem nao descobrisse que precisava voltar em "todas"
 * concluia que as notas de agosto tinham sumido do sistema.
 */
$('#sel-ano').addEventListener('change', async () => {
  desenharMeses();
  await aplicarCompetencia();
});

$('#sel-mes').addEventListener('change', aplicarCompetencia);

async function aplicarCompetencia() {
  const ano = $('#sel-ano').value;
  const mes = $('#sel-mes').value;
  // Mes sem ano nao existe como filtro: "setembro" de qual exercicio?
  estado.competencia = ano && mes ? `${ano}-${mes}` : ano || '';
  await carregarNotas();
  // 05/11: com relatórios, DIFAL ou XML corrigido abertos, a tela acompanha o mês de cima.
  if (!$('#vRelatorios').classList.contains('hidden')) await abrirRelatorios();
  if (!$('#vApuracao').classList.contains('hidden')) await abrirApuracao();
  if (!$('#v3').classList.contains('hidden')) await abrirXmlCorrigido();
}

const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho',
  'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

/** [{competencia:'2026-09', notas:4}] da empresa inteira, nao do filtro. */
async function carregarCompetencias() {
  if (!estado.empresaId) return;
  try {
    estado.competencias = await api(`/api/empresas/${estado.empresaId}/competencias`);
  } catch {
    estado.competencias = [];
  }
  desenharAnos();
  desenharMeses();
}

function desenharAnos() {
  const sel = $('#sel-ano');
  const anos = [...new Set(estado.competencias.map((c) => c.competencia.slice(0, 4)))].sort().reverse();
  const contar = (a) => estado.competencias
    .filter((c) => c.competencia.startsWith(a))
    .reduce((s, c) => s + c.notas, 0);
  const atual = sel.value;
  sel.innerHTML = '<option value="">todos</option>' +
    anos.map((a) => `<option value="${a}">${a} (${contar(a)})</option>`).join('');
  sel.value = anos.includes(atual) ? atual : '';
}

function desenharMeses() {
  const sel = $('#sel-mes');
  const ano = $('#sel-ano').value;
  const atual = sel.value;

  // Sem ano escolhido nao ha mes para escolher, e o seletor diz isso em vez de
  // ficar habilitado e vazio.
  if (!ano) {
    sel.innerHTML = '<option value="">escolha o ano</option>';
    sel.disabled = true;
    sel.value = '';
    return;
  }

  sel.disabled = false;
  const doAno = estado.competencias
    .filter((c) => c.competencia.startsWith(ano))
    .sort((a, b) => a.competencia.localeCompare(b.competencia));
  sel.innerHTML = '<option value="">o ano todo</option>' +
    doAno.map((c) => {
      const m = c.competencia.slice(5, 7);
      return `<option value="${m}">${MESES[Number(m) - 1] ?? m} (${c.notas})</option>`;
    }).join('');
  sel.value = doAno.some((c) => c.competencia.slice(5, 7) === atual) ? atual : '';
}

async function iniciar() {
  estado.eu = await api('/api/eu');
  $('#usuario-nome').textContent = estado.eu.nome;
  $('#usuario-email').textContent = estado.eu.email;
  $('#rodape-ambiente').textContent = 'sessão ativa';

  $('#tela-login').classList.add('hidden');
  $('#tela-app').classList.remove('hidden');

  // A tela esconde; o servidor decide. Estas linhas são conveniência, não
  // segurança — cada rota confere a permissão por conta própria.
  $('#btn-nova-empresa').classList.toggle('hidden', !pode('empresas.criar'));
  $('#btn-novo-usuario').classList.toggle('hidden', !pode('usuarios.convidar'));
  $('#btn-novo-papel').classList.toggle('hidden', !pode('papeis.gerenciar'));
  for (const [botao, permissao] of [['vUsuarios', 'usuarios.visualizar'], ['vPapeis', 'papeis.gerenciar'], ['vCertificados', 'certificados.gerenciar'], ['vCaptura', 'captura.gerenciar'], ['vConversas', 'auditoria.visualizar']]) {
    const b = document.querySelector(`#nav button[data-view="${botao}"]`);
    if (b) b.classList.toggle('hidden', !pode(permissao));
  }

  $('#btn-ultimas')?.classList.toggle('hidden', !pode('auditoria.visualizar'));
  // O assistente só serve para marcar produto: quem não pode marcar nada não vê o botão.
  $('#btn-assistente')?.classList.toggle('hidden', !['notas.editar_cfop', 'notas.editar_descricao', 'notas.editar_escrituracao', 'regras.fixar'].some(pode));
  await carregarEmpresas();
  montarSeletorCfop();
  carregarRegrasIcmsCache();
  await restaurarEndereco();
  // Veio da tela nova sem estar logado: entrou, volta para ela.
  const destino = destinoDepoisDoLogin();
  if (destino) location.replace(destino);
}

/* Tela nova (/v2), 15/10: quem abre /v2 sem sessão é mandado para cá com ?voltar=/v2/…
   e, depois de entrar, volta para lá. Só aceita caminho da própria v2, nunca outro site. */
function destinoDepoisDoLogin() {
  const v = new URLSearchParams(location.search).get('voltar') ?? '';
  return /^\/v2\/(#[\w=&%.-]*)?$/.test(v) ? v : null;
}

async function carregarEmpresas() {
  estado.empresas = await api('/api/empresas');
  // 05/11 (Mateus): apagou a empresa e ela continuava na tabela até dar F5.
  // Toda recarga da lista redesenha a tabela da tela Empresas.
  renderEmpresas();
  const sel = $('#sel-empresa');
  if (estado.empresas.length === 0) {
    sel.innerHTML = '<option value="">nenhuma empresa cadastrada</option>';
    irPara('vEmpresas');
    return;
  }
  sel.innerHTML = estado.empresas
    .map((e) => `<option value="${e.id}">${esc(e.razao_social)} — ${esc(e.cnpj)}</option>`)
    .join('');
  // Recarregar a lista (depois de salvar um cadastro, por exemplo) não pode trocar
  // a empresa aberta: antes voltava sempre para a primeira da lista, sem aviso.
  if (!estado.empresas.some((e) => e.id === estado.empresaId)) estado.empresaId = estado.empresas[0].id;
  sel.value = estado.empresaId;
  marcarEscopo();
  await carregarImportacoes();
  await carregarNotas();
}

/* ---- A tratar em todas as empresas (13/10, pedido da Taís) ----
   "Tem algum filtro inicial, que ficasse lá em cima, que me desse (...) uma lista das
   empresas que tem notas a tratar? (...) às vezes eu tô me perdendo no que eu já fiz."
   Quadro no topo de Notas recebidas e o número no seletor de empresa. Mesma regra da
   lista: nota com item não conferido; cancelada e estorno não contam. */
let pendencias = [];
async function atualizarPendencias() {
  try { pendencias = (await api('/api/pendencias')).empresas; } catch { return; }
  desenharPendencias();
}
function desenharPendencias() {
  const porId = new Map(pendencias.map((p) => [p.empresaId, p]));
  for (const o of $('#sel-empresa').options) {
    const e = (estado.empresas || []).find((x) => x.id === o.value);
    if (!e) continue;
    const p = porId.get(e.id);
    o.textContent = `${e.razao_social} — ${e.cnpj}${p ? ` · ${p.notas} a tratar` : ''}`;
  }
  const el = $('#painel-pendencias');
  if (!el) return;
  el.classList.remove('hidden');
  if (pendencias.length === 0) {
    el.innerHTML = '<div class="pend-ok">✓ Tudo tratado em todas as empresas.</div>';
    return;
  }
  const total = pendencias.reduce((s, p) => s + p.notas, 0);
  const data = (d) => String(d ?? '').slice(0, 10).split('-').reverse().join('/');
  el.innerHTML = `<div class="pend-topo"><b>A tratar em todas as empresas</b>
      <span class="hint">${total} nota${total === 1 ? '' : 's'} em ${pendencias.length} empresa${pendencias.length === 1 ? '' : 's'} · clique para abrir</span></div>
    <div class="pend-lista">${pendencias.map((p) => `
      <button type="button" class="pend-empresa${p.empresaId === estado.empresaId ? ' atual' : ''}" data-pendencia="${esc(p.empresaId)}" title="Abrir as notas a tratar desta empresa">
        <b>${esc(p.razaoSocial)}</b>
        <span>${p.notas} nota${p.notas === 1 ? '' : 's'} · ${p.itens} ${p.itens === 1 ? 'item' : 'itens'}${p.maisAntiga ? ` · desde ${esc(data(p.maisAntiga))}` : ''}</span>
      </button>`).join('')}</div>`;
}
document.addEventListener('click', async (ev) => {
  const b = ev.target.closest('[data-pendencia]');
  if (!b) return;
  // Todas as competências: a nota a tratar pode ser de outro mês que o escolhido lá em cima.
  $('#sel-ano').value = '';
  $('#sel-empresa').value = b.dataset.pendencia;
  await trocarEmpresa(b.dataset.pendencia);
  // Se nada precisa dela, abre direto nas que vieram prontas (15/10).
  const precisam = estado.notas.some((n) => !notaTratada(n) && !notaVeioPronta(n));
  estado.filtroNotas = precisam || !estado.notas.some(notaVeioPronta) ? 'tratar' : 'prontas';
  $$('#filtros-notas button').forEach((x) => x.classList.toggle('on', x.dataset.fn === estado.filtroNotas));
  irPara('v1');
  renderNotas();
});

// ------------------------------------------------------------------ ambiente 1

const drop = $('#drop');
const inputArquivo = $('#arquivo-xml');

drop.addEventListener('click', () => inputArquivo.click());
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  drop.classList.remove('over');
  enviar([...e.dataTransfer.files]);
});
inputArquivo.addEventListener('change', () => enviar([...inputArquivo.files]));

// Importacao: uma de cada vez, em lotes, com contagem na tela.
//
// O primeiro lote real tinha 78 arquivos. Ia tudo numa requisicao so, o log
// escrevia "enviando 78 arquivo(s)..." e congelava; parecia travado, e a
// contadora soltava os arquivos de novo. Reimportar nunca apagou nada (o
// servidor devolve "duplicada"), mas ela nao tinha como saber.
//
//   1. TRAVA: com importacao em voo, soltar de novo nao dispara nada - e diz por que.
//   2. LOTES de 20: a contagem anda na tela e nenhuma requisicao fica gigante.
//   3. O resultado fala a lingua dela: o que ja existia, o que ja estava
//      conferido ("nada foi alterado") e os EVENTOS (cancelamento) no topo.
const TAMANHO_LOTE_IMPORT = 20;
let importando = false;

function travarImportacao(sim) {
  importando = sim;
  drop.classList.toggle('ocupado', sim);
  drop.setAttribute('aria-busy', sim ? 'true' : 'false');
  inputArquivo.disabled = sim;
}

async function enviar(arquivos) {
  if (importando) {
    return alerta('Já existe uma importação em andamento. Espere ela terminar — a contagem está andando logo abaixo.');
  }
  if (!estado.empresaId) return alerta('Escolha uma empresa antes de importar.');
  const xmls = arquivos.filter((f) => f.name.toLowerCase().endsWith('.xml'));
  if (xmls.length === 0) return alerta('Nenhum arquivo .xml no que foi solto.');

  const log = $('#log-import');
  log.classList.remove('hidden');
  const empresaDoEnvio = estado.empresaId;
  // Um id por envio: os lotes de 20 viram UMA importacao na lista.
  const envioId = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + '-' + Math.random().toString(36).slice(2));
  const tot = { importadas: 0, duplicadas: 0, duplicadasTratadas: 0, eventos: 0, recusadas: 0 };
  const linhas = [];
  let feitos = 0;

  const placar = () =>
    `${tot.importadas} importada(s) · ${tot.duplicadas} já existia(m)` +
    (tot.eventos ? ` · ${tot.eventos} evento(s)` : '') +
    ` · ${tot.recusadas} recusada(s)`;

  travarImportacao(true);
  log.textContent = `importando… 0 de ${xmls.length}\nnão precisa enviar de novo: a contagem anda aqui.`;
  try {
    for (let i = 0; i < xmls.length; i += TAMANHO_LOTE_IMPORT) {
      const fatia = xmls.slice(i, i + TAMANHO_LOTE_IMPORT);
      const form = new FormData();
      for (const f of fatia) form.append('arquivos', f, f.name);
      form.append('envio', envioId);
      try {
        const r = await api(`/api/empresas/${empresaDoEnvio}/importar`, { method: 'POST', body: form });
        tot.importadas += r.importadas;
        tot.duplicadas += r.duplicadas;
        tot.duplicadasTratadas += r.duplicadasTratadas ?? 0;
        tot.eventos += r.eventos ?? 0;
        tot.recusadas += r.recusadas;
        linhas.push(...r.arquivos);
      } catch (e) {
        // Um lote que falha nao derruba os outros, e nao some: vira recusa com motivo.
        tot.recusadas += fatia.length;
        linhas.push(...fatia.map((f) => ({ arquivo: f.name, status: 'recusada', motivo: 'o envio falhou: ' + e.message })));
      }
      feitos += fatia.length;
      log.textContent = `importando… ${feitos} de ${xmls.length}\n${placar()}`;
    }

    mostrarResultadoImportacao(log, xmls.length, tot, linhas);
    avisarNotasDeOutraEmpresa(linhas, empresaDoEnvio);

    // Nota nova pode trazer competencia nova: o seletor tem que saber dela.
    await carregarCompetencias();
    await carregarImportacoes();
    await carregarNotas();
  } catch (e) {
    log.textContent = 'falhou: ' + e.message;
  } finally {
    travarImportacao(false);
    inputArquivo.value = '';
  }
}

/**
 * Notas de OUTRA empresa: a importação já recusa (23/09), mas o resultado era uma linha
 * "9 arquivo(s) · 0 importada(s) · 9 recusada(s)" e a Taís leu o 9 como importadas
 * (01/10, notas da THE SAILOR soltas na ITALIANA GARDEN). Agora abre uma janela que não
 * passa batido, dizendo que nada entrou e de quem são as notas.
 */
function frasesOutraEmpresa(linhas) {
  const grupos = new Map();
  for (const a of linhas) {
    if (a.status !== 'recusada' || !a.outraEmpresa) continue;
    const nome = a.outraEmpresa.cadastrada || a.outraEmpresa.nome || a.outraEmpresa.cnpj;
    const g = grupos.get(nome) || { n: 0, cadastrada: !!a.outraEmpresa.cadastrada };
    g.n++;
    grupos.set(nome, g);
  }
  return [...grupos].map(([nome, g]) => `${g.n} nota(s) da ${nome}` + (g.cadastrada ? '' : ' (empresa não cadastrada no sistema)'));
}

function avisarNotasDeOutraEmpresa(linhas, empresaId) {
  const frases = frasesOutraEmpresa(linhas);
  if (!frases.length) return;
  const aqui = estado.empresas?.find?.((e) => e.id === empresaId)?.razao_social || 'esta empresa';
  const nenhuma = !linhas.some((a) => a.status === 'importada');
  const corpo = `<p class="dialogo-texto"><b>${nenhuma ? 'Nenhuma nota foi importada.' : 'Algumas notas NÃO foram importadas.'}</b></p>
    <p class="dialogo-texto">Os arquivos abaixo são de outra empresa, não da <b>${esc(aqui)}</b>, e foram recusados. Nada deles entrou no sistema:</p>
    <ul class="dialogo-texto">${frases.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>
    <p class="dialogo-texto">Para importar, abra a empresa certa lá em cima e envie os arquivos de novo.</p>`;
  abrirModal('Notas de outra empresa', corpo, () => {});
  $('#modal-cancelar').classList.add('hidden');
  $('#modal-ok').textContent = 'Entendi';
  $('#modal-ok').focus();
}

/**
 * 22/10 (reunião de 15/10, a Taís: "quando eu importo as notas, depois que ele importa, ele
 * não some dali, ele fica ainda, daí eu tenho que ir um pouco mais pra baixo"). O resultado
 * vira uma linha de resumo; o detalhe abre no clique. Se algo pede ação dela (recusa, evento,
 * nota de outra empresa), já vem aberto. "fechar" some com a caixa.
 */
function mostrarResultadoImportacao(log, totalArquivos, tot, linhas) {
  const texto = textoResultadoImportacao(totalArquivos, tot, linhas);
  const pedeAcao = tot.recusadas > 0 || tot.eventos > 0 || frasesOutraEmpresa(linhas).length > 0;
  const resumo = `${totalArquivos} arquivo(s) · ${tot.importadas} importada(s) · ${tot.duplicadas} já existia(m)`
    + (tot.eventos ? ` · ${tot.eventos} evento(s)` : '') + ` · ${tot.recusadas} recusada(s)`;
  // Sem quebra de linha entre as tags: a caixa do log mostra espaço em branco como está.
  log.innerHTML = `<div class="log-topo"><b>${pedeAcao ? '⚠' : '✓'} ${esc(resumo)}</b>`
    + '<button type="button" class="btn sm sutil" data-fechar-log>fechar</button></div>'
    + `<details class="log-detalhe"${pedeAcao ? ' open' : ''}><summary>ver detalhes</summary><div>${esc(texto)}</div></details>`;
}

document.addEventListener('click', (ev) => {
  const b = ev.target.closest?.('[data-fechar-log]');
  if (b) b.closest('.log')?.classList.add('hidden');
});

/** O resultado de uma importacao em texto — usado na hora e ao reabrir a importacao depois. */
function textoResultadoImportacao(totalArquivos, tot, linhas) {
  const marca = { importada: '✓', duplicada: '=', evento: '⚠', recusada: '✕' };
  const texto = (a) => {
    const extra = a.status === 'importada'
      ? `${a.itens} itens${a.preenchidos ? `, ${a.preenchidos} já preenchidos pelo padrão` : ''}${a.motivo ? ' · ' + a.motivo : ''}`
      : (a.motivo ?? '');
    return `${marca[a.status] ?? '?'} ${a.arquivo}  ${extra}`;
  };
  // O que pede acao dela vem primeiro: evento, depois recusa. O resto e conferencia.
  const ordem = { evento: 0, recusada: 1, importada: 2, duplicada: 3 };
  const ordenadas = [...linhas].sort((a, b) => (a.estorno ? -1 : ordem[a.status] ?? 9) - (b.estorno ? -1 : ordem[b.status] ?? 9));

  const placar = `${tot.importadas} importada(s) · ${tot.duplicadas} já existia(m)` +
    (tot.eventos ? ` · ${tot.eventos} evento(s)` : '') + ` · ${tot.recusadas} recusada(s)`;
  const cabecalho = [];
  const deOutra = frasesOutraEmpresa(linhas);
  if (deOutra.length) {
    cabecalho.push(`ATENÇÃO: NOTAS DE OUTRA EMPRESA — NÃO FORAM IMPORTADAS: ${deOutra.join('; ')}. Abra a empresa certa e importe de novo.`, '');
  }
  cabecalho.push(`${totalArquivos} arquivo(s) · ${placar}`);
  if (tot.duplicadas > 0) {
    cabecalho.push(
      tot.duplicadasTratadas > 0
        ? `${tot.duplicadas} nota(s) já estavam no sistema — ${tot.duplicadasTratadas} com itens que você já conferiu. Nenhuma foi alterada.`
        : `${tot.duplicadas} nota(s) já estavam no sistema. Nenhuma foi alterada.`,
    );
  }
  if (tot.eventos > 0) {
    cabecalho.push(`ATENÇÃO: ${tot.eventos} arquivo(s) são EVENTO de nota (cancelamento/correção) — veja logo abaixo qual nota.`);
  }
  const nEstornos = linhas.filter((a) => a.estorno).length;
  if (nEstornos > 0) {
    cabecalho.push(`ATENÇÃO: ${nEstornos} nota(s) de ESTORNO (vieram como entrada) — ficam fora das entradas; lançar manualmente nas saídas.`);
  }
  return cabecalho.join('\n') + '\n\n' + ordenadas.map(texto).join('\n');
}

// ------------------------------------------------------------------ importacoes (lotes)
//
// "Veio uns 70 XML de uma vez. Seria interessante agrupar." Cada envio da tela
// vira uma importacao na lista: da para ver o que entrou AGORA e o que ja
// estava (ela importa quinzenal), filtrar so por ela, e reler o resultado -
// inclusive o aviso de evento de cancelamento, que antes sumia ao sair da tela.

async function carregarImportacoes() {
  const sel = $('#sel-importacao');
  if (!estado.empresaId) { estado.importacoes = []; sel.innerHTML = '<option value="">todas</option>'; return; }
  try {
    estado.importacoes = await api(`/api/empresas/${estado.empresaId}/importacoes`);
  } catch {
    estado.importacoes = [];
  }
  const atual = estado.importacaoId;
  sel.innerHTML = '<option value="">todas as importações</option>' + estado.importacoes.map((i) => {
    const resumo = `${i.arquivos} arquivo(s): ${i.importadas} nota(s)` +
      (i.duplicadas ? `, ${i.duplicadas} já existia(m)` : '') +
      (i.eventos ? `, ${i.eventos} evento(s)` : '') +
      (i.recusadas ? `, ${i.recusadas} recusada(s)` : '');
    const quem = i.origem === 'sefaz-auto' ? 'Busca automática' : i.origem === 'sefaz' ? `${i.quem || ''} (SEF)` : i.quem;
    return `<option value="${esc(i.id)}">${esc(dataHora(i.criadoEm))}${quem ? ' · ' + esc(quem) : ''} — ${esc(resumo)}</option>`;
  }).join('');
  sel.value = estado.importacoes.some((i) => i.id === atual) ? atual : '';
  if (sel.value !== atual) estado.importacaoId = '';
  mostrarDetalheImportacao();
}

function mostrarDetalheImportacao() {
  const box = $('#detalhe-importacao');
  const imp = estado.importacoes.find((i) => i.id === estado.importacaoId);
  if (!imp) { box.classList.add('hidden'); box.textContent = ''; return; }
  const tot = {
    importadas: imp.importadas, duplicadas: imp.duplicadas, recusadas: imp.recusadas, eventos: imp.eventos,
    duplicadasTratadas: imp.resultados.filter((r) => r.status === 'duplicada' && (r.itensConferidos ?? 0) > 0).length,
  };
  box.textContent = `Importação de ${dataHora(imp.criadoEm)}${imp.quem ? ' por ' + imp.quem : ''}\n` +
    textoResultadoImportacao(imp.arquivos, tot, imp.resultados);
  box.classList.remove('hidden');
}

document.addEventListener('click', (ev) => {
  const g = ev.target.closest('tr.grupo-fornecedor');
  if (!g) return;
  const k = g.dataset.grupo;
  if (estado.fornecedoresFechados.has(k)) estado.fornecedoresFechados.delete(k); else estado.fornecedoresFechados.add(k);
  renderNotas();
});

$('#sel-importacao').addEventListener('change', (e) => {
  estado.importacaoId = e.target.value;
  mostrarDetalheImportacao();
  renderNotas();
});

$('#btn-agrupar').addEventListener('click', () => {
  estado.agruparFornecedor = !estado.agruparFornecedor;
  try { localStorage.setItem('agruparFornecedor', estado.agruparFornecedor ? '1' : '0'); } catch {}
  $('#btn-agrupar').classList.toggle('on', estado.agruparFornecedor);
  renderNotas();
});
try { estado.agruparFornecedor = localStorage.getItem('agruparFornecedor') === '1'; } catch {}
$('#btn-agrupar').classList.toggle('on', !!estado.agruparFornecedor);

async function carregarNotas() {
  if (!estado.empresaId) return;
  if (estado.competencias.length === 0) await carregarCompetencias();
  const q = estado.competencia ? `?competencia=${estado.competencia}` : '';
  estado.notas = await api(`/api/empresas/${estado.empresaId}/notas${q}`);
  renderNotas();
  atualizarPendencias();
}

/** O valor que a nota soma: zero se cancelada ou estorno (o XML continua com o valor original). */
function valorQueConta(n) {
  return n?.cancelada_em || Number(n?.estorno) === 1 ? 0 : (n?.valor_total ?? 0);
}

/* Nota de estorno (29/09, Taís): veio como ENTRADA (tipo de operação 0) emitida por
   terceiro. Para a empresa é saída: fica fora das entradas e aparece em destaque para
   ela lançar à mão nas saídas - "isso a gente acaba esquecendo". */
function faixaEstornos(lista, onde) {
  if (!lista.length) return '';
  const cnpj = (d) => String(d ?? '').replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
  return `<div class="faixa-estorno">
    <b>↩ ${lista.length === 1 ? '1 nota de ESTORNO' : `${lista.length} notas de ESTORNO`}</b> ${onde} — ${lista.length === 1 ? 'veio como ENTRADA e é saída' : 'vieram como ENTRADA e são saídas'} da empresa.
    <b>Lançar manualmente nas saídas:</b>
    <ul>${lista.map((n) => `<li>NF <b>${esc(n.numero)}</b>${n.serie ? `/${esc(n.serie)}` : ''} · ${esc(dataCurta(n.dh_emi))} ·
      ${esc(n.emit_nome ?? '')} <span class="tiny">${esc(cnpj(n.emit_cnpj))}</span> · <b>R$ ${moeda(n.valor_total)}</b>
      <button type="button" class="btn sm" data-ver-estorno="${esc(n.id)}">Ver nota</button></li>`).join('')}</ul>
  </div>`;
}

/* Fornecedor pessoa física (03/12, Taís): "quando o fornecedor é um CPF tem um imposto
   que a gente precisa mandar pro outro setor". Aviso em cima, como o do estorno, com as
   notas do período. O CPF aparece só em parte. */
const ehCpf = (doc) => String(doc ?? '').replace(/\D/g, '').length === 11;
const cpfParcial = (doc) => String(doc ?? '').replace(/\D/g, '').replace(/^\d{3}(\d{3})(\d{3})\d{2}$/, '***.$1.$2-**');
function faixaCpf(lista, onde) {
  if (!lista.length) return '';
  return `<div class="faixa-cpf">
    <b>👤 ${lista.length === 1 ? '1 nota de fornecedor PESSOA FÍSICA (CPF)' : `${lista.length} notas de fornecedor PESSOA FÍSICA (CPF)`}</b> ${onde} — tem o imposto da compra de pessoa física para o outro setor:
    <ul>${lista.map((n) => `<li>NF <b>${esc(n.numero)}</b>${n.serie ? `/${esc(n.serie)}` : ''} · ${esc(dataCurta(n.dh_emi))} ·
      ${esc(n.emit_nome ?? '')} <span class="tiny">CPF ${esc(cpfParcial(n.emit_cnpj))}</span> · <b>R$ ${moeda(n.valor_total)}</b>
      <button type="button" class="btn sm" data-ver-estorno="${esc(n.id)}">Ver nota</button></li>`).join('')}</ul>
  </div>`;
}

/* ---- Vieram prontas (15/10, reunião) ----
   "Que se eu já tratei aquele produto 10 vezes ele não precisa mais me aparecer (...)
   as que ela já tratou automático ficam lá embaixo, mas que eu consiga abrir e já ver
   os produtos (...) eu confio, mas desconfiando." Nada é conferido sozinho: ela vê os
   itens sem abrir a nota e confere por nota ou todas de uma vez. */
function notaTratada(n) {
  // Linha sem CFOP de entrada deixa a nota pendente, mesmo conferida (27/10, auditoria).
  return !!n.cancelada_em || Number(n.estorno) === 1
    || ((n.total_itens ?? 0) > 0 && (n.itens_revisados ?? 0) >= n.total_itens && !(Number(n.itens_sem_cfop ?? 0) > 0));
}
function notaVeioPronta(n) {
  if (notaTratada(n)) return false;
  // Já tentou conferir e ficou item com aviso: não é mais "pronta", é para ela olhar (05/11).
  if (estado.notasComAviso.has(n.id)) return false;
  const faltam = (n.total_itens ?? 0) - (n.itens_revisados ?? 0);
  return faltam > 0 && Number(n.itens_prontos ?? 0) >= faltam;
}

/** Por que um item que faltava não entrou no "conferir as prontas": o aviso dele, em poucas palavras. */
function motivoDeFicar(i) {
  const aviso = (i.alertas ?? []).find((a) => a.severidade === 'critico' || a.severidade === 'atencao');
  if (aviso) return aviso.titulo || aviso.codigo;
  if (i.procedencia?.regraAgora) return `a regra hoje é ${i.procedencia.regraAgora}`;
  if (!String(i.cfop_novo ?? '').trim()) return 'sem CFOP';
  if (i.procedencia?.fonte === 'parecido') return 'veio de outro produto (NCM)';
  if (i.procedencia?.fonte === 'perfil') return 'palpite do perfil';
  return 'precisa de você';
}

/**
 * Confere uma nota que veio pronta: os itens que vieram certos (ensinados para o próprio
 * produto ou padrão fixado, sem aviso) e o que ela corrigiu ali mesmo na lista (27/10).
 *
 * 05/11 (Taís, conferir em massa): a lista dizia "veio pronta" (o servidor conta a regra
 * do produto), mas aberta a nota tinha um item com aviso - preço fora do normal, NCM
 * mudou - e aí a nota inteira ficava de fora. Na Filomena eram as 3: "0 notas
 * conferidas", e nada salvo. Agora confere o que veio certo, deixa só o item com aviso
 * para ela, diz qual é e por quê, e a nota sai das "prontas".
 */
async function conferirNotaPronta(notaId, emLote = false) {
  await esperarSalvamentos();
  if ([...naoSalvos.keys()].some(falhouAgora)) return { ok: false, numero: estado.notas.find((x) => x.id === notaId)?.numero ?? '', naoSalvo: true };
  const n = await api(`/api/notas/${notaId}`);
  const faltam = n.itens.filter((i) => !i.revisado);
  const certos = itensQueVieramCertos(n);
  const corrigidos = faltam.filter((i) => !certos.includes(i) && i.procedencia?.fonte === 'manual'
    && String(i.cfop_novo ?? '').trim() !== '' && !(i.alertas ?? []).some((a) => a.severidade === 'critico' || a.bloqueia));
  const conferir = [...certos, ...corrigidos];
  const ficaram = faltam.filter((i) => !conferir.includes(i)).map((i) => ({ nItem: i.n_item, motivo: motivoDeFicar(i) }));
  let conferidos = 0;
  let divergentes = [];
  if (conferir.length) {
    // Com os itens abertos na lista, confere o que ela VIU; se algum mudou por trás, fica de fora.
    const viu = estado.miniVistos.get(notaId);
    const esperado = viu ? Object.fromEntries(conferir.filter((i) => i.id in viu).map((i) => [i.id, viu[i.id]])) : undefined;
    let r;
    try {
      r = await api(`/api/notas/${notaId}/conferir`, { method: 'POST', body: JSON.stringify({ itens: conferir.map((i) => i.id), esperado }) });
    } catch (e) {
      if (!e.outroCfopSemDecisao) throw e;
      // 17/11: ela fechou a pergunta do "outro CFOP" sem escolher. Nada foi conferido nesta
      // nota; ela sai das prontas e fica para olhar. O lote segue para as outras.
      estado.notasComAviso.add(notaId);
      if (!emLote) await carregarNotas();
      return { ok: false, numero: n.nota.numero, itens: 0, ficaram: [{ nItem: '—', motivo: 'o produto já tem outro CFOP em notas anteriores e ficou sem decisão' }] };
    }
    conferidos = r.conferidos ?? 0;
    divergentes = r.divergentes ?? [];
  }
  if (ficaram.length || divergentes.length) estado.notasComAviso.add(notaId);
  const numero = n.nota.numero;
  if (!emLote) {
    if (divergentes.length) avisarDivergentes(divergentes);
    else if (conferidos && !ficaram.length) avisarSalvo(`Nota ${numero} conferida`);
    else if (conferidos) avisarSalvo(`Nota ${numero}: ${conferidos} item(ns) conferido(s)`);
    await carregarNotas();
  }
  return { ok: !ficaram.length && !divergentes.length, numero, itens: conferidos, ficaram, divergentes: divergentes.length ? divergentes : undefined };
}

/** "NF 1717 (item 2: preço fora do normal)" - o que ficou para ela olhar, nota a nota. */
function textoDoQueFicou(numero, ficaram) {
  return `NF ${numero} (${ficaram.map((f) => `item ${f.nItem}: ${f.motivo}`).join('; ')})`;
}

async function verItensDaNota(notaId, botao, manterAberto = false) {
  const tr = botao.closest('tr');
  const aberto = tr.nextElementSibling?.classList.contains('itens-da-nota');
  if (aberto && !manterAberto) {
    tr.nextElementSibling.remove();
    botao.textContent = '▸';
    estado.notasAbertasNaLista.delete(notaId);
    estado.miniVistos.delete(notaId);
    return;
  }
  estado.notasAbertasNaLista.add(notaId);
  botao.textContent = '▾';
  let sub = aberto ? tr.nextElementSibling : null;
  if (!sub) {
    sub = document.createElement('tr');
    sub.className = 'itens-da-nota';
    sub.innerHTML = '<td colspan="8" class="vazio">carregando os itens…</td>';
    tr.after(sub);
  }
  try {
    desenharItensDaNota(sub, await api(`/api/notas/${notaId}`));
  } catch (e) {
    sub.innerHTML = `<td colspan="8" class="vazio">Não consegui ler os itens: ${esc(e.message)}</td>`;
  }
}

/**
 * Os itens de uma nota que veio pronta, dentro da lista (▸). 27/10, pedido da Taís: "se eu
 * pego um erro, eu tenho que voltar e fazer tudo de novo". O CFOP de item não conferido
 * se corrige aqui mesmo: grava na hora e nada fecha.
 */
function desenharItensDaNota(sub, n) {
  const editar = pode('notas.editar_cfop') && !n.nota.cancelada_em;
  estado.miniVistos.set(n.nota.id, Object.fromEntries(n.itens.filter((i) => !i.revisado)
    .map((i) => [i.id, String(i.cfop_novo ?? '').trim()])));
  sub.innerHTML = `<td colspan="8"><table class="itens-mini"><tbody>${n.itens.map((i) => `
      <tr class="${i.revisado ? 'mini-conferido' : ''}">
        <td class="tiny">${i.n_item}</td>
        <td>${esc(i.x_prod_novo || i.x_prod_original || '')}<span class="porque">cód. ${esc(i.c_prod ?? '')}</span></td>
        <td class="mono">${esc(i.cfop_original ?? '')} → ${editar && !i.revisado
          ? `<input type="text" class="cfop mini-cfop" maxlength="4" inputmode="numeric" autocomplete="off"
               value="${esc(i.cfop_novo ?? '')}" data-mini-cfop="${esc(i.id)}" data-mini-nota="${esc(n.nota.id)}"
               aria-label="CFOP de entrada do item ${esc(i.n_item)}" title="Corrija aqui: grava na hora, sem abrir a nota">`
          : `<b>${esc(i.cfop_novo ?? '—')}</b>`}</td>
        ${comComplemento(n) ? celulaComplemento(i, n, 'data-mini-compl') : ''}
        <td>${selinhoProcedencia(i.procedencia)}${i.revisado ? ' <span class="tag ok">conferido</span>' : ''}</td>
        <td class="num">${moeda(i.valor_total)}</td>
      </tr>`).join('')}</tbody></table>${editar && n.itens.some((i) => !i.revisado)
        ? '<p class="tiny mini-dica">Achou um erro? Corrija o CFOP aqui mesmo: grava na hora e a lista não fecha. Depois, ✓ Conferir na linha da nota.</p>'
        : ''}</td>`;
}

/** Depois de redesenhar a lista: reabre os itens que estavam abertos e volta para onde ela estava. */
function reabrirItensDasNotas(rolagem) {
  const botoes = [...estado.notasAbertasNaLista]
    .map((id) => document.querySelector(`#tbl-notas [data-ver-itens="${CSS.escape(id)}"]`))
    .filter(Boolean);
  estado.reabrindo = Promise.allSettled(botoes.map((b) => verItensDaNota(b.dataset.verItens, b, true)))
    .then(() => {
      if (rolagem !== null && !$('#v1').classList.contains('hidden')) window.scrollTo(0, rolagem);
    });
  return estado.reabrindo;
}

// 16/11 (Taís: "a gente não vai ficar abrindo uma por uma"): o complemento também aparece
// na lista das que vieram prontas, já com o padrão da empresa, e se troca ali mesmo.
document.addEventListener('change', (ev) => {
  const el = ev.target.closest?.('[data-mini-compl]');
  if (!el) return;
  registrarSalvamento((async () => {
    try {
      await api(`/api/itens/${el.dataset.miniCompl}/complemento`, { method: 'PUT', body: JSON.stringify({ complemento: el.value }) });
      el.classList.remove('compl-padrao');
      el.title = 'Escolhido nesta linha';
      avisarSalvo('Complemento salvo');
    } catch (e) {
      alerta(`Não salvei o complemento: ${e.message}`);
    }
  })());
});

// CFOP corrigido na lista das que vieram prontas: grava, avisa e redesenha só aquela nota.
document.addEventListener('change', (ev) => {
  const el = ev.target.closest?.('[data-mini-cfop]');
  if (!el) return;
  const valor = el.value.trim();
  if (valor === el.defaultValue.trim()) return;
  registrarSalvamento((async () => {
    try {
      const r = await api(`/api/itens/${el.dataset.miniCfop}`, {
        method: 'PATCH',
        body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor }] }),
      });
      naoSalvos.delete(el.dataset.miniCfop);
      avisarSalvo(`Salvo: ${valor || 'sem CFOP'}`);
      await perguntarTrocaDoPadrao(el.dataset.miniCfop, r, valor);
      const sub = el.closest('tr.itens-da-nota');
      const n = await api(`/api/notas/${el.dataset.miniNota}`);
      if (sub?.isConnected) desenharItensDaNota(sub, n);
    } catch (e) {
      naoSalvos.set(el.dataset.miniCfop, Date.now());
      el.value = el.defaultValue;
      if (e.outroCfopSemDecisao) avisarSalvo('Nada foi gravado');
      else alerta(`Não consegui salvar o CFOP: ${e.message}`);
    }
  })());
});
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && ev.target.matches?.('[data-mini-cfop]')) ev.target.blur();
});

document.addEventListener('click', async (ev) => {
  const ver = ev.target.closest('[data-ver-itens]');
  if (ver) return verItensDaNota(ver.dataset.verItens, ver);
  const um = ev.target.closest('[data-conferir-pronta]');
  if (um) {
    um.disabled = true;
    try {
      const r = await conferirNotaPronta(um.dataset.conferirPronta);
      if (!r.ok && r.naoSalvo) return algumNaoSalvo();
      if (!r.ok && r.divergentes) return;
      if (!r.ok) {
        await avisar(`${r.itens ? `Conferi ${r.itens} item(ns) da nota ${r.numero}. ` : ''}Ficou para você olhar: ${textoDoQueFicou(r.numero, r.ficaram)}. Vou abrir a nota.`);
        abrirNota(um.dataset.conferirPronta);
      }
    } catch (e) { alerta(e.message); } finally { um.disabled = false; }
    return;
  }
  if (ev.target.closest('#btn-conferir-prontas')) {
    const ids = [...document.querySelectorAll('#tbl-notas [data-conferir-pronta]')].map((b) => b.dataset.conferirPronta);
    if (!ids.length) return;
    const ok = await confirmar({
      titulo: 'Conferir as notas que vieram prontas',
      ok: `Conferir ${ids.length} nota${ids.length === 1 ? '' : 's'}`,
      corpo: `<p class="dialogo-texto">Todos os itens que faltam nestas ${ids.length} notas vêm do que vocês ensinaram para o próprio produto (ou de padrão fixado).</p>
        <p class="dialogo-texto sutil">Item com aviso (preço fora do normal, NCM mudou...) não é conferido: fica para você olhar, e eu digo qual é.</p>`,
    });
    if (!ok) return;
    let feitas = 0; let itensEmParte = 0; const ficaram = []; const mudaram = [];
    mostrarEspera(`Conferindo ${ids.length} nota(s)…`);
    try {
      for (const id of ids) {
        const r = await conferirNotaPronta(id, true);
        if (r.naoSalvo) { esconderEspera(); await carregarNotas(); return algumNaoSalvo(); }
        if (r.ok) { feitas += 1; continue; }
        itensEmParte += r.itens ?? 0;
        if (r.ficaram?.length) ficaram.push(textoDoQueFicou(r.numero, r.ficaram));
        if (r.divergentes?.length) mudaram.push(`NF ${r.numero}`);
      }
    } finally { esconderEspera(); }
    await carregarNotas();
    const partes = [];
    if (feitas) partes.push(`${feitas} nota${feitas === 1 ? '' : 's'} conferida${feitas === 1 ? '' : 's'} inteira${feitas === 1 ? '' : 's'}.`);
    if (itensEmParte) partes.push(`${feitas ? 'Nas outras, conferi' : 'Conferi'} ${itensEmParte} item(ns) que vieram certos.`);
    if (!feitas && !itensEmParte) partes.push('Nenhum item foi conferido.');
    if (ficaram.length) partes.push(`Ficaram para você olhar: ${ficaram.join(' · ')}.`);
    if (mudaram.length) partes.push(`Mudaram enquanto a tela mostrava, confira de novo: ${mudaram.join(', ')}.`);
    avisar(partes.join(' '), 'Vieram prontas');
  }
});

/** A lista redesenha sem perder o que ela tinha aberto nem onde estava (27/10). */
function renderNotas() {
  const naLista = !$('#v1').classList.contains('hidden');
  const rolagem = naLista ? window.scrollY : null;
  desenharNotas();
  reabrirItensDasNotas(rolagem);
}

function desenharNotas() {
  const corpo = $('#tbl-notas tbody');
  const vazio = $('#vazio-notas');
  vazio.classList.toggle('hidden', estado.notas.length > 0);

  // Período de emissão (29/09, pedido da Taís): "importamos do 1 ao 20, depois do 1
  // ao 28, e o total não fecha mais". O placar e a lista passam a ser só do período.
  const periodo = !!(estado.dataDe || estado.dataAte);
  const invertido = !!(estado.dataDe && estado.dataAte && estado.dataDe > estado.dataAte);
  const dia = (n) => String(n.dh_emi ?? '').slice(0, 10); // a data como está no XML, sem fuso
  const noPeriodo = estado.notas.filter((n) =>
    !invertido && (!estado.dataDe || dia(n) >= estado.dataDe) && (!estado.dataAte || dia(n) <= estado.dataAte));
  const dataBr = (d) => d.split('-').reverse().join('/');
  const aviso = $('#periodo-notas');
  aviso.classList.toggle('hidden', !periodo);
  aviso.innerHTML = !periodo ? ''
    : invertido ? '⚠ A data "de" está depois da data "até". Troque uma das duas.'
    : `Mostrando as notas emitidas <b>${estado.dataDe ? `de ${dataBr(estado.dataDe)}` : 'desde o início'}</b>
       <b>${estado.dataAte ? `até ${dataBr(estado.dataAte)}` : 'até hoje'}</b> — ${noPeriodo.length} de ${estado.notas.length} nota(s).
       O placar acima soma só esse período.${noPeriodo.length === 0 && estado.competencia
         ? ` Lá em cima está escolhido <b>${esc(estado.competencia.length > 4
           ? `${MESES[Number(estado.competencia.slice(5)) - 1]} de ${estado.competencia.slice(0, 4)}` : estado.competencia)}</b>:
           o período precisa estar dentro dele (ou escolha "o ano todo").` : ''}`;

  const totalItens = noPeriodo.reduce((s, n) => s + (n.total_itens ?? 0), 0);
  const revisados = noPeriodo.reduce((s, n) => s + (n.itens_revisados ?? 0), 0);
  // Nota cancelada vale zero (23/09, NF 419887): fica na lista, fora da soma.
  const valor = noPeriodo.reduce((s, n) => s + valorQueConta(n), 0);
  const fornecedores = new Set(noPeriodo.map((n) => n.emit_cnpj)).size;

  $('#kpis-notas').innerHTML = [
    ['Notas', noPeriodo.length],
    ['Fornecedores', fornecedores],
    ['Itens', totalItens],
    ['Itens revisados', totalItens ? `${revisados}<small> de ${totalItens}</small>` : '—'],
    [periodo ? 'Valor no período' : 'Valor total', 'R$ ' + moeda(valor)],
  ].map(([l, v]) => `<div class="kpi"><div class="lbl">${l}</div><div class="val">${v}</div></div>`).join('');

  $('#hint-notas').textContent = estado.notas.length ? `${estado.notas.length} nota(s)` : '';

  // Empresa com 200 notas nao se trata num dia. Separar o que ja passou por gente
  // do que ainda nao passou foi o primeiro pedido da contadora depois de usar.
  const tratada = notaTratada;
  const estornos = noPeriodo.filter((n) => Number(n.estorno) === 1 && !n.cancelada_em);
  $('#estornos-notas').classList.toggle('hidden', estornos.length === 0);
  $('#estornos-notas').innerHTML = faixaEstornos(estornos, periodo ? 'neste período' : 'nesta empresa');
  const deCpf = noPeriodo.filter((n) => ehCpf(n.emit_cnpj) && !n.cancelada_em);
  $('#cpf-notas').classList.toggle('hidden', deCpf.length === 0);
  $('#cpf-notas').innerHTML = faixaCpf(deCpf, periodo ? 'neste período' : 'nesta empresa');
  const imp = estado.importacoes.find((i) => i.id === estado.importacaoId);
  const lotesDaImportacao = imp ? new Set(imp.lotes) : null;
  const visiveis = noPeriodo.filter((n) => {
    if (lotesDaImportacao && !lotesDaImportacao.has(n.lote_id)) return false;
    if (estado.filtroNotas === 'tratar') return !tratada(n) && !notaVeioPronta(n);
    if (estado.filtroNotas === 'prontas') return notaVeioPronta(n);
    if (estado.filtroNotas === 'tratadas') return tratada(n);
    return true;
  });

  // "Precisam de você" x "Vieram prontas" (15/10, reunião): os números nos botões, e nas
  // prontas a barra de conferir em lote.
  const doFiltro = noPeriodo.filter((n) => !lotesDaImportacao || lotesDaImportacao.has(n.lote_id));
  const nPrecisam = doFiltro.filter((n) => !tratada(n) && !notaVeioPronta(n)).length;
  const nProntas = doFiltro.filter(notaVeioPronta).length;
  for (const b of $$('#filtros-notas button')) {
    if (b.dataset.fn === 'tratar') b.textContent = `Precisam de você (${nPrecisam})`;
    if (b.dataset.fn === 'prontas') b.textContent = `Vieram prontas (${nProntas})`;
  }
  const barra = $('#barra-prontas');
  barra.classList.toggle('hidden', estado.filtroNotas !== 'prontas' || nProntas === 0);
  barra.innerHTML = estado.filtroNotas === 'prontas' && nProntas
    ? `<b>${nProntas} nota${nProntas === 1 ? '' : 's'} vieram prontas:</b> todos os itens que faltam vêm do que vocês ensinaram para o próprio produto (ou de padrão fixado).
       Veja os itens sem abrir (▸) e confira.
       <button type="button" class="btn sm ok" id="btn-conferir-prontas">✓ Conferir as ${visiveis.length}</button>`
    : '';

  if (visiveis.length === 0) {
    corpo.innerHTML = `<tr><td colspan="8" class="vazio">${
      periodo && noPeriodo.length === 0 ? 'Nenhuma nota emitida nesse período.'
      : lotesDaImportacao ? 'Nenhuma nota desta importação neste filtro.'
      : estado.filtroNotas === 'tratadas' ? 'Nenhuma nota tratada ainda.'
      : estado.filtroNotas === 'tratar' && nProntas ? `Nenhuma nota precisa de você. ${nProntas} vieram prontas — veja em “Vieram prontas”.`
      : estado.filtroNotas === 'prontas' ? 'Nenhuma nota veio pronta.'
      : 'Nenhuma nota pendente.'
    }</td></tr>`;
    return;
  }

  const linhaNota = (n) => {
    const total = n.total_itens ?? 0;
    const feitos = n.itens_revisados ?? 0;
    const pendentes = total - feitos;

    // Três estados, não dois. "Comecei e parei no meio" é o caso normal numa
    // empresa de 200 notas, e era exatamente o que não dava para ver: tudo que
    // não estava 100% aparecia igual a nunca tocada.
    const estagio = n.cancelada_em ? 'cancelada' : Number(n.estorno) === 1 ? 'estorno'
      : total === 0 ? 'vazia' : feitos === 0 ? 'nova' : pendentes === 0 ? 'pronta' : 'andando';
    const selo = {
      cancelada: '<span class="tag dan" title="Nota cancelada: vale zero e fica fora das somas, dos relatórios e da exportação">CANCELADA</span>',
      estorno: '<span class="tag estorno" title="Veio como ENTRADA emitida pelo fornecedor: é saída da empresa. Fora das entradas e dos relatórios — lançar à mão nas saídas.">↩ ESTORNO · lançar na saída</span>',
      vazia: '<span class="tag mut">sem itens</span>',
      nova: `<span class="tag warn">${pendentes} a revisar</span>`,
      andando: `<span class="tag info">${feitos} de ${total} conferidos</span>`,
      pronta: '<span class="tag ok">✓ tratada</span>',
    }[estagio];

    // O botão diz o que resta fazer. Azul de "Tratar" numa nota pronta convida
    // para um trabalho que já foi feito; e quem parou no meio precisa saber que
    // é para continuar, não para começar de novo.
    const acao = {
      cancelada: { rotulo: 'Ver →', classe: '', dica: 'Nota cancelada' },
      estorno: { rotulo: 'Ver →', classe: '', dica: 'Nota de estorno: lançar nas saídas' },
      vazia: { rotulo: 'Abrir →', classe: '', dica: 'Nota sem itens' },
      nova: { rotulo: 'Tratar →', classe: 'primary', dica: 'Começar a tratar esta nota' },
      andando: { rotulo: 'Continuar →', classe: 'primary', dica: `Faltam ${pendentes} item(ns)` },
      pronta: { rotulo: 'Ver →', classe: '', dica: 'Abrir para conferir ou ajustar' },
    }[estagio];

    const pronta = notaVeioPronta(n);
    return `<tr class="nota-${estagio}${pronta ? ' nota-veio-pronta' : ''}" data-linha-nota="${esc(n.id)}">
      <td>${pronta ? `<button type="button" class="seta-itens" data-ver-itens="${esc(n.id)}" title="Ver os itens sem abrir a nota">▸</button> ` : ''}${dataCurta(n.dh_emi)}</td>
      <td class="mono">${esc(n.numero)}</td>
      <td>${esc(n.emit_nome ?? n.emit_cnpj)}<span class="porque">${esc(n.emit_cnpj)}</span></td>
      <td class="mono tiny">${esc(String(n.chave).slice(0, 12))}…</td>
      <td class="num">${Number(n.estorno) === 1 && !n.cancelada_em
        ? `<span title="Estorno: R$ ${moeda(n.valor_total)} é saída — fora das entradas">(${moeda(n.valor_total)})</span>`
        : n.cancelada_em
        ? `<span title="Valor do XML: R$ ${moeda(n.valor_total)} — nota cancelada, vale zero">0,00</span>`
        : moeda(n.valor_total)}</td>
      <td class="num">${n.total_itens ?? 0}</td>
      <td>${selo}${pronta ? ' <span class="tag ok" title="Todos os itens que faltam vêm do que vocês ensinaram para o próprio produto">✓ veio pronta</span>' : ''}</td>
      <td class="acoes">
        ${pronta ? `<button class="btn sm ok" data-conferir-pronta="${n.id}" title="Conferir os itens que vieram prontos">✓ Conferir</button>` : ''}
        <button class="btn sm ${pronta ? '' : acao.classe}" data-nota="${n.id}" title="${acao.dica}">${pronta ? 'Abrir' : acao.rotulo}</button>
        ${pode('notas.apagar') ? `<button class="btn sm perigo" data-apagar-nota="${n.id}" title="Apagar esta nota">Apagar</button>` : ''}
      </td>
    </tr>`;
  };

  if (!estado.agruparFornecedor) {
    corpo.innerHTML = visiveis.map(linhaNota).join('');
    return;
  }

  // Dobrado por fornecedor. A decisao de CFOP e quase sempre por fornecedor
  // (medido: 2 de 22 misturam), entao e assim que ela ganha tempo: trata a
  // primeira nota, fixa o padrao do fornecedor, e as outras vem prontas.
  const grupos = new Map();
  for (const n of visiveis) {
    const k = n.emit_cnpj ?? '?';
    const g = grupos.get(k) ?? { cnpj: k, nome: n.emit_nome ?? k, notas: [], itens: 0, revisados: 0, valor: 0 };
    g.notas.push(n);
    g.itens += n.total_itens ?? 0;
    g.revisados += n.itens_revisados ?? 0;
    g.valor += valorQueConta(n);
    grupos.set(k, g);
  }
  const ordenados = [...grupos.values()].sort((a, b) => b.notas.length - a.notas.length || a.nome.localeCompare(b.nome, 'pt-BR'));
  corpo.innerHTML = ordenados.map((g) => {
    const fechado = estado.fornecedoresFechados.has(g.cnpj);
    const pronto = g.itens > 0 && g.revisados >= g.itens;
    return `<tr class="grupo-fornecedor${pronto ? ' pronto' : ''}" data-grupo="${esc(g.cnpj)}">
      <td colspan="8">
        <span class="seta">${fechado ? '▸' : '▾'}</span>
        <b>${esc(g.nome)}</b>
        <span class="grupo-meta">${g.notas.length} nota(s) · ${g.itens} itens · ${g.revisados} conferidos · R$ ${moeda(g.valor)}</span>
        ${pronto ? '<span class="tag ok">✓ tudo tratado</span>' : g.revisados === 0 ? `<span class="tag warn">${g.itens} a revisar</span>` : `<span class="tag info">faltam ${g.itens - g.revisados}</span>`}
      </td></tr>` + (fechado ? '' : g.notas.map(linhaNota).join(''));
  }).join('');
}

// Os botoes da lista de notas escutam pela TABELA, uma vez so, e nao botao a botao
// depois de cada desenho. Em 18/09 a lista ganhou um segundo jeito de ser
// desenhada (agrupada por fornecedor); o caminho nao agrupado - o padrao - saia
// com `return` antes da ligacao, e Tratar/Ver/Continuar/Apagar ficaram mortos
// para todo mundo ate 22/09. Ouvinte na tabela nao depende de como ela foi
// desenhada, nem agora nem no proximo jeito que aparecer.
$('#estornos-notas').addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-ver-estorno]');
  if (b) abrirNota(b.dataset.verEstorno);
});
$('#rel-estornos').addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-ver-estorno]');
  if (b) abrirNotaDoRelatorio(b.dataset.verEstorno, null, b);
});
$('#tbl-notas').addEventListener('click', (ev) => {
  const abrir = ev.target.closest('button[data-nota]');
  if (abrir) {
    // Para o "← Notas" voltar onde ela estava (27/10): a linha da nota e a altura dela na tela.
    const linha = abrir.closest('tr');
    estado.rolagemNotas = { notaId: abrir.dataset.nota, topo: linha ? linha.getBoundingClientRect().top : null, y: window.scrollY };
    return esperarSalvamentos().then(() => abrirNota(abrir.dataset.nota));
  }
  const apagar = ev.target.closest('button[data-apagar-nota]');
  if (apagar) return apagarNota(apagar.dataset.apagarNota);
});

/**
 * Apagar nota. Some com os itens e com o XML guardado; as REGRAS aprendidas
 * ficam, porque são conhecimento do escritório sobre o fornecedor e não
 * pertencem à nota que por acaso as ensinou.
 */
function apagarNota(id) {
  const n = estado.notas.find((x) => x.id === id);
  abrirModal('Apagar nota', `
    <p>Apagar a nota <b>${esc(n?.numero ?? '')}</b> de ${esc(n?.emit_nome ?? '')}?</p>
    <p class="porque">Somem a nota, os ${n?.total_itens ?? 0} itens e o XML arquivado.
      As regras já aprendidas com ela continuam valendo.</p>
    <p class="porque">Não dá para desfazer.</p>
  `, async () => {
    await api('/api/notas/' + id, { method: 'DELETE' });
    await carregarNotas();
  });
  $('#modal-ok').textContent = 'Apagar';
  $('#modal-ok').classList.add('perigo');
}

// ------------------------------------------------------------------ ambiente 2

$('#btn-voltar-notas').addEventListener('click', async () => {
  if (estado.voltar) return voltarAoRelatorio();
  irPara('v1');
  // De volta à lista: os itens que estavam abertos e o mesmo ponto da página (27/10).
  // Espera o que muda a altura da página (itens reabrindo, quadro de pendências) e põe a
  // nota que ela abriu na mesma altura de antes; se ela saiu da lista, volta ao mesmo ponto.
  const volta = estado.rolagemNotas;
  estado.rolagemNotas = null;
  await Promise.allSettled([estado.reabrindo, estado.pendenciasNaTela]);
  if (!volta) return;
  const linha = document.querySelector(`#tbl-notas tr[data-linha-nota="${CSS.escape(volta.notaId)}"]`);
  if (linha && volta.topo !== null) window.scrollBy(0, linha.getBoundingClientRect().top - volta.topo);
  else window.scrollTo(0, volta.y);
});
$('#btn-ver-xml').addEventListener('click', () => irPara('v3'));

// ------------------------------------------------------------------ nota original
//
// "Preciso conseguir abrir o XML original, numa visao facil de visualizar e
// comparar com o que o app esta trazendo." A nota e lida AGORA do arquivo guardado
// (nunca do banco), e o servidor cruza item a item com o que o app mostra. A tela
// so desenha: o que confere fica calmo; divergencia de leitura grita.

$('#btn-ver-original').addEventListener('click', () => abrirOriginal());
$('#btn-imprimir-nota').addEventListener('click', imprimirNota);
$('#orig-voltar').addEventListener('click', () => irPara('v2'));
// PDF da nota para o cliente (25/09): abre o DANFE numa aba já pronta para
// "Salvar como PDF". É a nota do fornecedor, sem nada do tratamento.
function abrirPdfDaNota() {
  if (!estado.notaAberta) return alerta('Abra uma nota primeiro.');
  window.open(`/api/notas/${estado.notaAberta.nota.id}/danfe`, '_blank', 'noopener');
}
$('#orig-pdf').addEventListener('click', abrirPdfDaNota);
$('#btn-pdf-nota').addEventListener('click', abrirPdfDaNota);
$('#orig-baixar').addEventListener('click', () => {
  if (estado.notaAberta) baixar(`/api/notas/${estado.notaAberta.nota.id}/original?formato=xml`);
});

// Dois jeitos de ver o original: como NOTA (legivel) e como XML (o arquivo cru,
// indentado, com os campos que o sistema le em destaque). O XML vem da mesma rota
// do download - e o arquivo guardado, sem passar por nenhuma leitura nossa.
const CAMPOS_LIDOS = ['xProd', 'cProd', 'cEAN', 'NCM', 'CEST', 'CFOP', 'uCom', 'qCom', 'vUnCom', 'vProd', 'vNF', 'nNF', 'chNFe'];

function indentarXml(xml) {
  let nivel = 0;
  return xml.replace(/>\s*</g, '>\n<').split('\n').map((l) => {
    if (/^<\//.test(l)) nivel = Math.max(0, nivel - 1);
    const linha = '  '.repeat(nivel) + l;
    if (/^<[^!?\/]([^>]*[^\/])?>$/.test(l)) nivel += 1;
    return linha;
  }).join('\n');
}

async function mostrarModoOriginal(modo) {
  $$('#orig-modo button').forEach((b) => b.classList.toggle('on', b.dataset.modo === modo));
  $('#orig-corpo').classList.toggle('hidden', modo !== 'nota');
  $('#orig-xml').classList.toggle('hidden', modo !== 'xml');
  if (modo !== 'xml' || !estado.notaAberta) return;
  const pre = $('#orig-xml-pre');
  if (pre.dataset.nota === estado.notaAberta.nota.id) return;
  pre.textContent = 'lendo o arquivo…';
  try {
    const r = await fetch(`/api/notas/${estado.notaAberta.nota.id}/original?formato=xml`, { credentials: 'same-origin' });
    if (!r.ok) throw new Error('o servidor respondeu ' + r.status);
    let texto = indentarXml(await r.text());
    // Assinatura e certificado sao centenas de linhas de base64: recolhidos, com aviso.
    texto = texto.replace(/(<(?:X509Certificate|SignatureValue)>)[^<]{80,}(<\/)/g, '$1… (recolhido — está íntegro no arquivo) …$2');
    const re = new RegExp(`(&lt;(${CAMPOS_LIDOS.join('|')})&gt;)([^&]*)(&lt;\\/\\2&gt;)`, 'g');
    pre.innerHTML = esc(texto).replace(re, '$1<mark>$3</mark>$4');
    pre.dataset.nota = estado.notaAberta.nota.id;
  } catch (e) {
    pre.textContent = 'Não consegui abrir o XML: ' + e.message;
  }
}
$$('#orig-modo button').forEach((b) => b.addEventListener('click', () => mostrarModoOriginal(b.dataset.modo)));

async function abrirOriginal() {
  $('#orig-xml-pre').dataset.nota = '';
  mostrarModoOriginal('nota');
  const aberta = estado.notaAberta;
  if (!aberta) return alerta('Abra uma nota primeiro.');
  irPara('vOriginal');
  // No menu, quem fica aceso e o Tratamento: esta tela e um desvio dele.
  $$('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.view === 'v2'));
  const corpo = $('#orig-corpo');
  $('#orig-titulo').textContent = `nº ${aberta.nota.numero} — ${aberta.nota.emit_nome ?? ''}`;
  corpo.innerHTML = '<div class="card"><div class="body vazio">lendo o XML guardado…</div></div>';

  let r;
  try {
    r = await api(`/api/notas/${aberta.nota.id}/original`);
  } catch (e) {
    corpo.innerHTML = `<div class="card"><div class="body vazio">Não consegui abrir a nota original: ${esc(e.message)}</div></div>`;
    return;
  }
  const n = r.nota;
  const v = (x, casas = 2) => (x === null || x === undefined ? '—'
    : Number(x).toLocaleString('pt-BR', { minimumFractionDigits: casas, maximumFractionDigits: Math.max(casas, 4) }));
  const doc = (d) => !d ? '—'
    : d.length === 14 ? d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5')
    : d.length === 11 ? d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4') : d;
  const parte = (titulo, p) => `<div class="orig-parte"><div class="lbl">${titulo}</div>
      <b>${esc(p.nome ?? '—')}</b>${p.fantasia ? `<span class="porque">${esc(p.fantasia)}</span>` : ''}
      <span class="mono tiny">${esc(doc(p.doc))}${p.ie ? ' · IE ' + esc(p.ie) : ''}</span>
      <span class="tiny">${esc([p.endereco, p.municipio, p.uf].filter(Boolean).join(' · ') || '—')}</span></div>`;

  const faixa = r.divergencias === 0
    ? `<div class="faixa ok"><b>✓ Confere.</b> Os ${r.itens.length} itens que o sistema mostra são exatamente os do XML: descrição, código, NCM, CFOP, quantidade e valores.</div>`
    : `<div class="faixa critico"><b>▲ ${r.divergencias} diferença(s) entre o XML e o que o sistema guardou.</b> Isso não deveria acontecer — avise o suporte antes de tratar esta nota.</div>`;

  const divCab = (r.divergenciasCabecalho ?? []).map((d) =>
    `<div class="alerta critico"><span class="marca">▲</span><span>${esc(d.campo)}: no XML “${esc(d.noXml)}”, no sistema “${esc(d.noApp)}”</span></div>`).join('');

  const totais = [['Produtos', 'vProd'], ['Desconto', 'vDesc'], ['Frete', 'vFrete'], ['Outras', 'vOutro'],
    ['ICMS', 'vICMS'], ['ICMS ST', 'vST'], ['IPI', 'vIPI'], ['Total da nota', 'vNF']]
    .filter(([, k]) => k === 'vProd' || k === 'vNF' || (n.totais[k] ?? 0) > 0)
    .map(([l, k]) => `<div class="kpi"><div class="lbl">${l}</div><div class="val">${v(n.totais[k])}</div></div>`).join('');

  const linhas = r.itens.map((i) => {
    const a = i.app;
    const mudouCfop = a && a.cfopEntrada;
    return `<tr class="${i.divergencias.length ? 'estado-bloqueado' : ''}">
      <td class="num tiny">${i.nItem}</td>
      <td>${esc(i.xProd ?? '—')}
        <span class="porque">cód. ${esc(i.cProd ?? '—')}${i.cEAN ? ' · EAN ' + esc(i.cEAN) : ''}</span>
        ${i.descricaoAlterada ? `<span class="orig-app">no sistema: <b>${esc(a.descricao)}</b></span>` : ''}
        ${i.infAdProd ? `<span class="porque">obs.: ${esc(i.infAdProd)}</span>` : ''}
        ${i.divergencias.map((d) => `<div class="alerta critico"><span class="marca">▲</span><span>${esc(d.campo)}: no XML “${esc(d.noXml)}”, no sistema “${esc(d.noApp)}”</span></div>`).join('')}
      </td>
      <td class="mono tiny">${esc(i.NCM ?? '—')}</td>
      <td class="mono tiny">${esc(i.cst ?? '—')}</td>
      <td class="mono"><b>${esc(i.CFOP ?? '—')}</b></td>
      <td class="mono">${mudouCfop ? `<span class="orig-app-cfop">→ ${esc(a.cfopEntrada)}</span>${a.revisado ? ' <span class="tiny">✓</span>' : ''}` : '—'}</td>
      <td class="tiny">${esc(i.uCom ?? '')}</td>
      <td class="num">${v(i.qCom, 0)}</td>
      <td class="num">${v(i.vUnCom)}</td>
      <td class="num">${v(i.vProd)}</td>
      <td class="num tiny">${(i.vICMSST ?? 0) > 0 ? v(i.vICMSST) : ''}</td>
      <td>${i.divergencias.length ? '<span class="selo selo-bloqueado"><span class="ic">▲</span>difere</span>'
        : '<span class="selo selo-pronto"><span class="ic">✓</span>confere</span>'}</td>
    </tr>`;
  }).join('');

  corpo.innerHTML = `
    ${faixa}${divCab}
    <div class="card"><div class="body orig-cabecalho">
      ${parte('Emitente (fornecedor)', n.emit)}
      ${parte('Destinatário', n.dest)}
      <div class="orig-parte"><div class="lbl">Nota</div>
        <b>nº ${esc(n.numero ?? '—')} · série ${esc(n.serie ?? '—')}</b>
        <span class="tiny">${esc(n.natOp ?? '—')}</span>
        <span class="tiny">emitida em ${esc(dataCurta(n.dhEmi))}${n.finalidade ? ' · ' + esc(n.finalidade) : ''}${n.consumidorFinal ? ' · consumidor final' : ''}</span>
        <span class="tiny">${n.protocolo ? `protocolo ${esc(n.protocolo)} — ${esc(n.situacao ?? '')}` : 'sem protocolo de autorização no arquivo'}</span>
        <span class="mono tiny orig-chave">${esc((n.chave ?? '').replace(/(\d{4})(?=\d)/g, '$1 '))}</span>
      </div>
    </div></div>
    <div class="kpis">${totais}</div>
    <div class="card"><header><h2>Itens do XML</h2><span class="hint">à direita do CFOP do fornecedor, o CFOP de entrada que está no sistema</span></header>
      <div class="body tight"><div class="scroll"><table>
        <thead><tr><th>#</th><th>Produto no XML</th><th>NCM</th><th>CST</th><th>CFOP fornecedor</th><th>CFOP entrada</th><th>Un.</th>
          <th class="num">Qtd.</th><th class="num">Unitário</th><th class="num">Total</th><th class="num">ICMS ST</th><th>Leitura</th></tr></thead>
        <tbody>${linhas}</tbody>
      </table></div></div>
    </div>
    ${r.soNoApp?.length ? `<div class="faixa critico">O sistema tem item(ns) que não existem no XML: nº ${r.soNoApp.join(', ')}.</div>` : ''}
    ${n.pagamentos?.length ? `<div class="card"><div class="body tiny"><b>Pagamento:</b> ${n.pagamentos.map((p) => `${esc(p.forma)} ${v(p.valor)}`).join(' · ')}</div></div>` : ''}
    ${n.infCpl || n.infAdFisco ? `<div class="card"><header><h2>Informações complementares</h2></header>
      <div class="body tiny orig-infcpl">${esc([n.infAdFisco, n.infCpl].filter(Boolean).join('\n\n'))}</div></div>` : ''}`;
}

$('#busca').addEventListener('input', (e) => { estado.busca = e.target.value.toLowerCase(); renderItens(); });
// Emissão de/até: só filtra no OK, no Enter ou num atalho (public/periodo.js, 13/10).
ligarPeriodo('notas', (de, ate) => { estado.dataDe = de; estado.dataAte = ate; renderNotas(); }, { atalhos: true });
$$('#filtros-notas button').forEach((b) => b.addEventListener('click', () => {
  $$('#filtros-notas button').forEach((x) => x.classList.remove('on'));
  b.classList.add('on');
  estado.filtroNotas = b.dataset.fn;
  renderNotas();
}));

$$('#filtros button').forEach((b) => b.addEventListener('click', () => {
  $$('#filtros button').forEach((x) => x.classList.remove('on'));
  b.classList.add('on');
  estado.filtro = b.dataset.f;
  renderItens();
}));

async function abrirNota(id, itemId = null, voltar = null) {
  estado.notaAberta = await api(`/api/notas/${id}`);
  // De onde ela veio decide para onde o "voltar" leva (25/09: abria a nota pelo
  // relatório, mexia, e o voltar caía na lista de notas - perdia onde estava).
  estado.voltar = voltar;
  $('#btn-voltar-notas').textContent = voltar ? '← Relatório' : '← Notas';
  if (itemId) {
    // Veio de uma busca: a linha procurada tem que estar visivel, entao sem filtro.
    estado.filtro = 'todos';
    estado.busca = '';
    const b = $('#busca'); if (b) b.value = '';
    $$('#filtros button').forEach((x) => x.classList.toggle('on', x.dataset.f === 'todos'));
  }
  irPara('v2');
  renderItens();
  if (itemId) {
    const tr = document.querySelector(`#tbl-itens tr[data-linha="${CSS.escape(itemId)}"]`);
    if (tr) {
      tr.classList.add('linha-procurada');
      tr.scrollIntoView({ block: 'center', behavior: 'smooth' });
      setTimeout(() => tr.classList.remove('linha-procurada'), 4000);
    }
  }
}

const CFOPS = [
  // Lista e ordem da planilha da Taís (28/09). Descrições resumidas da tabela CFOP.
  ['1102', 'Compra para revenda'],
  ['2102', 'Compra para revenda — outro estado'],
  ['1101', 'Compra para industrialização'],
  ['2101', 'Compra para industrialização — outro estado'],
  ['1556', 'Compra de material para uso e consumo'],
  ['2556', 'Compra de uso e consumo — outro estado'],
  ['1403', 'Compra para revenda — ST'],
  ['2403', 'Compra para revenda com ST — outro estado'],
  ['1407', 'Compra de material de uso e consumo — ST'],
  ['2407', 'Compra de material de uso e consumo — ST — outro estado'],
  ['1551', 'Compra de bem para o ativo imobilizado'],
  ['2551', 'Compra de bem para o ativo imobilizado — outro estado'],
  ['1202', 'Devolução de venda'],
  ['2202', 'Devolução de venda — outro estado'],
  ['1949', 'Outra entrada não especificada'],
  ['2949', 'Outra entrada não especificada — outro estado'],
  ['1411', 'Devolução de venda com ST'],
  ['2411', 'Devolução de venda com ST — outro estado'],
  ['1653', 'Compra de combustível ou lubrificante por consumidor final'],
  ['1652', 'Compra de combustível ou lubrificante para comercialização'],
  ['1910', 'Entrada de bonificação, doação ou brinde'],
  ['2910', 'Entrada de bonificação, doação ou brinde — outro estado'],
  ['1117', 'Compra para comercialização — entrega futura'],
  ['2117', 'Compra para comercialização — entrega futura — outro estado'],
  ['1922', 'Simples faturamento de compra para entrega futura'],
  ['2922', 'Simples faturamento de compra para entrega futura — outro estado'],
  ['1916', 'Retorno de conserto ou reparo'],
  ['2916', 'Retorno de conserto ou reparo — outro estado'],
  ['1912', 'Entrada para demonstração ou mostruário'],
  ['2912', 'Entrada para demonstração ou mostruário — outro estado'],
  // 17/11, pedido da Taís: ela já digitava os dois (prestadoras de serviço) e não achava na lista.
  ['1128', 'Compra para usar na prestação de serviço (ISS)'],
  ['2128', 'Compra para usar na prestação de serviço (ISS) — outro estado'],
];

function montarSeletorCfop() {
  $('#bulk-cfop').innerHTML =
    '<option value="">aplicar CFOP…</option>' +
    CFOPS.map(([c, d]) => `<option value="${c}">${c} — ${d}</option>`).join('');
}

/* "Conferir tudo de uma vez" (29/09, vídeo da Taís): nota que veio inteira com
   "vocês ensinaram" e ela clicando Conferido item por item. Vieram certos = o CFOP
   veio do que vocês ensinaram ou de um padrão fixado, e o item não tem aviso de
   atenção nem crítico. O resto fica para ela olhar. */
function itensQueVieramCertos(n) {
  return (n?.itens ?? []).filter((i) => !i.revisado && !conferindo.has(i.id)
    && String(i.cfop_novo ?? '').trim() !== ''
    && ['aprendida', 'fixada'].includes(i.procedencia?.fonte) && !i.procedencia?.regraAgora
    && !(i.alertas ?? []).some((a) => a.severidade === 'critico' || a.severidade === 'atencao'));
}
function barraConferirCertos(n, cancelada) {
  if (cancelada) return '';
  const certos = itensQueVieramCertos(n);
  if (certos.length === 0) return '';
  const pendentes = n.itens.filter((i) => !i.revisado).length;
  const resto = pendentes - certos.length;
  return `<div class="conferir-certos">
    <button type="button" class="btn ok" id="btn-conferir-certos">✓ Conferir ${certos.length === 1 ? 'o item que veio certo' : `os ${certos.length} itens que vieram certos`}</button>
    <span class="tiny">“Vocês ensinaram” neste produto ou padrão fixado, sem nenhum aviso. O que veio de outro produto (NCM) fica para você olhar.${resto > 0 ? ` ${resto === 1 ? 'O outro item fica' : `Os outros ${resto} ficam`} para você olhar.` : ' É a nota inteira.'}</span>
  </div>`;
}

function itensVisiveis() {
  const itens = estado.notaAberta?.itens ?? [];
  return itens.filter((i) => {
    if (estado.busca) {
      const alvo = `${i.x_prod_original} ${i.x_prod_novo ?? ''} ${i.c_prod ?? ''} ${i.ncm ?? ''}`.toLowerCase();
      if (!alvo.includes(estado.busca)) return false;
    }
    const e = i.estilo?.estado;
    if (estado.filtro === 'atencao') return e === 'bloqueado' || e === 'conferir';
    if (estado.filtro === 'novo') return e === 'novo';
    // 'padrao' e 'aprendido' sao o mesmo "ja esta pronto", so que dizendo de onde
    // veio. Sem isto o filtro Prontos passaria a esconder justamente as linhas que
    // o sistema acertou sozinho.
    if (estado.filtro === 'pronto') return e === 'pronto' || e === 'padrao' || e === 'aprendido';
    if (estado.filtro === 'conferido') return e === 'conferido';
    return true;
  });
}

function renderItens() {
  const n = estado.notaAberta;
  const corpo = $('#tbl-itens tbody');
  $('#vazio-itens').classList.toggle('hidden', !!n);
  renderTotaisCfop(n);
  atualizarBarraExtensao(n);
  if (!n) { corpo.innerHTML = ''; $('#faixa-resumo').innerHTML = ''; return; }

  $('#titulo-nota').textContent = `Nota ${n.nota.numero} — ${n.nota.emit_nome ?? n.nota.emit_cnpj}`;
  const cancelada = !!n.nota.cancelada_em;
  $('#hint-nota').textContent = cancelada
    ? `${dataCurta(n.nota.dh_emi)} · CANCELADA (XML: R$ ${moeda(n.nota.valor_total)})`
    : `${dataCurta(n.nota.dh_emi)} · R$ ${moeda(n.nota.valor_total)}`;
  const bc = $('#btn-cancelada');
  if (bc) {
    bc.classList.toggle('hidden', !pode('notas.importar'));
    bc.textContent = cancelada ? '↺ Desfazer cancelamento' : '⊘ Marcar como cancelada';
  }

  // A faixa do topo vem pronta do servidor: o critério de gravidade é um só.
  const r = n.resumo;
  const classe = r.criticos > 0 ? 'critico' : r.atencao > 0 ? 'atencao' : 'ok';
  $('#faixa-resumo').innerHTML =
    (Number(n.nota.estorno) === 1 && !cancelada
      ? `<div class="faixa-estorno"><b>↩ Nota de ESTORNO</b> — veio como ENTRADA (tipo de operação 0) emitida por ${esc(n.nota.emit_nome ?? n.nota.emit_cnpj)}.
           Para a empresa é uma SAÍDA: não soma nas entradas, nos relatórios nem no XML corrigido. <b>Lançar manualmente nas saídas.</b></div>`
      : '') +
    (ehCpf(n.nota.emit_cnpj) && !cancelada
      ? `<div class="faixa-cpf"><b>👤 Fornecedor PESSOA FÍSICA (CPF ${esc(cpfParcial(n.nota.emit_cnpj))})</b> — tem o imposto da compra de pessoa física para o outro setor.</div>`
      : '') +
    (String(n.nota.fin_nfe ?? '') === '6' && String(n.nota.tp_nf_debito ?? '') === '04' && !cancelada
      ? `<div class="faixa-cpf"><b>% Nota de DÉBITO — juros e multa</b> — o fornecedor cobrou atraso. Não é compra: os itens vão em outras entradas (1949) com a extensão 050.</div>`
      : '') +
    (cancelada
      ? `<div class="faixa critico"><b>⊘ Nota cancelada</b> — vale zero: fica fora das somas, dos relatórios e do XML corrigido.
           <span class="porque">${esc(n.nota.cancelada_motivo ?? '')}${n.nota.cancelada_em ? ' · ' + dataCurta(n.nota.cancelada_em) : ''}</span></div>`
      : '') +
    `<div class="faixa ${classe}"><b>${esc(r.chamada)}</b>
      ${r.bloqueiaExportacao ? '<span class="tag dan">exportação bloqueada</span>' : ''}
    </div>` +
    // O placar do aprendizado é o número que mede o produto, e é a única prova
    // visível de que ensinar o sistema serviu para alguma coisa. Fica fora da
    // faixa colorida de propósito: é notícia boa, não alarme.
    (r.aprendizado ? `<div class="placar">📚 ${esc(r.aprendizado)}</div>` : '') +
    // O que falta padronizar vive AQUI, e nao em cada linha. Medido nas notas
    // reais: 38 de 38 itens estavam sem descricao padronizada. Um aviso em 100%
    // das linhas nao informa, so ensina a ignorar aviso - e ai ele nao funciona
    // mais nas tres linhas em que importava.
    (r.semDescricaoPadrao > 0
      ? `<div class="placar sutil" title="O CFOP de entrada é a decisão fiscal e já está resolvido. A descrição padronizada é organização do cadastro: sem ela, o XML corrigido sai com o nome que o fornecedor escreveu.">✎ ${r.semDescricaoPadrao} ${
          r.semDescricaoPadrao === 1 ? 'item ainda está' : 'itens ainda estão'
        } com a descrição do fornecedor</div>`
      : '') +
    barraConferirCertos(n, cancelada || Number(n.nota.estorno) === 1);

  $('#th-compl')?.classList.toggle('hidden', !comComplemento(n));
  const lista = itensVisiveis();

  // Filtro que nao casa nada tem que DIZER isso. Sem esta linha a tabela some e
  // fica um retangulo branco: nenhum erro, nenhuma mensagem, a nota inteira
  // aparentemente vazia. E a mesma forma do bug do `pode()` - a tela nao quebra,
  // ela mente calada, e quem esta usando conclui que perdeu o trabalho.
  // Visto em producao: nota com 7 itens conferidos, filtro "Prontos", tela em branco.
  if (lista.length === 0) {
    const porque = estado.busca
      ? `Nenhum item com “${esc(estado.busca)}”.`
      : {
          atencao:   'Nenhum item pedindo atenção — a nota está em dia.',
          novo:      'Nenhum produto novo nesta nota.',
          pronto:    'Nenhum item veio pronto do sistema. Os que você já conferiu estão em “Conferidos”.',
          conferido: 'Nenhum item conferido ainda.',
        }[estado.filtro] ?? 'Nenhum item nesta situação.';
    corpo.innerHTML =
      `<tr><td colspan="${comComplemento(n) ? 11 : 10}" class="vazio">${esc(porque)}
        <button class="btn sm" id="limpar-filtro-itens">Ver todos os ${n.itens.length} itens</button>
      </td></tr>`;
    $('#limpar-filtro-itens')?.addEventListener('click', () => {
      estado.filtro = 'todos';
      estado.busca = '';
      $('#busca').value = '';
      $$('#filtros button').forEach((x) => x.classList.toggle('on', x.dataset.f === 'todos'));
      renderItens();
    });
    return;
  }

  corpo.innerHTML = lista.map((i) => linhaItem(i)).join('');

  // Legenda das cores: so aparece quando ha o que explicar.
  const nCfop = n.itens.filter((i) => i.marcas?.cfopForaDoNormal).length;
  const nNovo = n.itens.filter((i) => i.marcas?.produtoNovo).length;
  const legenda = $('#legenda-marcas');
  if (legenda) {
    legenda.classList.toggle('hidden', nCfop + nNovo === 0);
    legenda.innerHTML =
      (nCfop ? `<span class="etiqueta etiqueta-cfop">◆ CFOP original diferente de 5102 · ${nCfop}</span>` : '') +
      (nNovo ? `<span class="etiqueta etiqueta-novo">＋ produto novo · ${nNovo}</span>` : '');
  }

  $$('#tbl-itens [data-compl]').forEach((el) => {
    el.addEventListener('change', () => salvarComplemento(el.dataset.compl, el.value));
  });
  $$('#tbl-itens [data-campo]').forEach((el) => {
    el.addEventListener('change', () => salvarCampo(el.dataset.item, el.dataset.campo, el.value));
  });
}

/**
 * Rodape da nota: o total de cada CFOP SO desta nota (pedido da Taís, 22/09).
 * Duas colunas de valor, como ela pediu: o dos produtos (bate com o relatório por
 * produto) e o contábil, com frete e despesas (bate com o total da nota e com o
 * relatório por CFOP). Vem pronto do servidor, pela mesma conta do relatório, e é
 * da nota inteira: filtro e busca da tabela não mudam o rodapé.
 */
function renderTotaisCfop(n) {
  const el = $('#totais-cfop');
  if (!el) return;
  const t = n?.totaisCfop;
  if (!t || !t.linhas?.length) { el.classList.add('hidden'); el.innerHTML = ''; return; }
  el.classList.remove('hidden');
  if (t.cancelada) {
    el.innerHTML = `<div class="totais-topo"><b>Total por CFOP desta nota</b>
      <span class="tag dan">nota cancelada · vale R$ 0,00 — fora das somas e dos relatórios</span></div>`;
    return;
  }
  const fecha = Math.abs(t.diferenca) < 0.005;
  el.innerHTML =
    `<div class="totais-topo"><b>Total por CFOP desta nota</b>
       ${!t.valoresLidos
         ? '<span class="tag warn" title="Algum item não tem o XML original guardado; o valor contábil dele entra como o valor do produto">valor contábil incompleto</span>'
         : fecha
           ? `<span class="tag ok">fecha com o total da nota · R$ ${moeda(t.valorNota)}</span>`
           : `<span class="tag dan" title="Total da nota (vNF) menos a soma do valor contábil dos itens">difere do total da nota em R$ ${moeda(t.diferenca)}</span>`}
     </div>
     ${tabelaTotaisCfop(t)}`;
}

/* Total por CFOP da nota com base e ICMS (28/09, pedido da Taís). Os valores são
   os do XML; ST e IPI só aparecem quando a nota tem. Usado na tela e na impressão. */
function tabelaTotaisCfop(t) {
  const temSt = t.linhas.some((l) => Number(l.st) > 0);
  const temIpi = t.linhas.some((l) => Number(l.ipi) > 0);
  const emp = (estado.empresas || []).find((x) => x.id === estado.empresaId);
  const regraOutras = (c) => regrasIcmsCache?.get(`${grupoIcms(emp?.regime)}|${c}`) === 'outras';
  return `<table><thead><tr>
       <th>CFOP de entrada</th><th class="num">Itens</th>
       <th class="num">Valor dos produtos</th><th class="num">Valor contábil</th>
       <th class="num">Base ICMS</th><th class="num">ICMS</th>
       ${temSt ? '<th class="num">ICMS ST</th>' : ''}${temIpi ? '<th class="num">IPI</th>' : ''}
     </tr></thead><tbody>` +
    t.linhas.map((l) => `<tr>
       <td><b class="mono">${esc(l.cfop)}</b>${l.natureza ? ` <span class="porque">${esc(l.natureza)}</span>` : ''}${regraOutras(l.cfop)
         ? ' <span class="tag mut" title="Nas Regras de ICMS este CFOP está em Outras: no relatório por CFOP, base e ICMS saem zerados. Aqui estão como vieram no XML.">no relatório: Outras</span>' : ''}</td>
       <td class="num">${l.itens}</td>
       <td class="num">${moeda(l.valor)}</td>
       <td class="num"><b>${moeda(l.valorContabil)}</b></td>
       <td class="num">${moeda(l.baseIcms)}</td>
       <td class="num">${moeda(l.icms)}</td>
       ${temSt ? `<td class="num">${moeda(l.st)}</td>` : ''}${temIpi ? `<td class="num">${moeda(l.ipi)}</td>` : ''}
     </tr>`).join('') +
    `</tbody><tfoot><tr>
       <td>Total</td><td class="num">${t.totais.itens}</td>
       <td class="num">${moeda(t.totais.valor)}</td><td class="num">${moeda(t.totais.valorContabil)}</td>
       <td class="num">${moeda(t.totais.baseIcms ?? 0)}</td><td class="num">${moeda(t.totais.icms ?? 0)}</td>
       ${temSt ? `<td class="num">${moeda(t.totais.st ?? 0)}</td>` : ''}${temIpi ? `<td class="num">${moeda(t.totais.ipi ?? 0)}</td>` : ''}
     </tr></tfoot></table>`;
}

// Regras de ICMS em memória, só para o selo "no relatório: Outras" na nota.
// Chave "grupo|cfop": desde 13/10 cada regime tem a sua coluna.
let regrasIcmsCache = null;
async function carregarRegrasIcmsCache() {
  try {
    const r = await api('/api/regras-icms');
    regrasIcmsCache = new Map(r.regras.map((g) => [`${g.grupo}|${g.cfop}`, g.regra]));
  } catch { regrasIcmsCache = null; }
}

/* Grupo de regime das Regras de ICMS (13/10) — o mesmo grupoIcms do servidor. */
const GRUPOS_ICMS = [['presumido', 'Presumido'], ['simples', 'Simples'], ['simples_fora', 'Simples por fora']];
function grupoIcms(regime) {
  if (regime === 'simples_fora') return 'simples_fora';
  if (regime && regime.startsWith('simples')) return 'simples';
  return 'presumido';
}

/* Imprimir a nota como ficou no sistema (28/09): para conferir com o Questor no
   papel, item por item. Monta uma folha limpa (sem botões) e chama a impressão. */
function imprimirNota() {
  const a = estado.notaAberta;
  if (!a) return alerta('Abra uma nota primeiro.');
  const n = a.nota;
  const emp = (estado.empresas || []).find((x) => x.id === estado.empresaId);
  const cnpj = (d) => String(d ?? '').replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
  const itens = a.itens.map((i) => {
    const desc = i.x_prod_novo || i.x_prod_original;
    return `<tr>
      <td class="num">${i.n_item}</td>
      <td>${esc(desc)}${i.x_prod_novo && i.x_prod_novo !== i.x_prod_original ? `<div class="obs">na nota: ${esc(i.x_prod_original)}</div>` : ''}
        <div class="obs">cód. ${esc(i.c_prod ?? '—')} · NCM ${esc(i.ncm ?? '—')}</div></td>
      <td class="mono">${esc(i.cfop_original ?? '—')} → <b>${esc(i.cfop_novo || '—')}</b></td>
      <td class="num">${moeda(i.valor_total)}</td>
      <td class="num"><b>${moeda(i.valor_contabil ?? i.valor_total)}</b></td>
      <td class="num">${moeda(i.v_bc_icms ?? 0)}</td>
      <td class="num">${moeda(i.v_icms ?? 0)}</td>
      <td class="tiny">${i.revisado ? `✓ ${esc(i.revisado_por_nome ?? '')}` : '—'}</td>
    </tr>`;
  }).join('');
  const folha = $('#impressao-nota');
  folha.innerHTML = `
    <div class="imp-topo">
      <div><b>Nota nº ${esc(n.numero)}</b>${n.serie ? ` · série ${esc(n.serie)}` : ''} · emissão ${esc(dataCurta(n.dh_emi))}
        ${n.cancelada_em ? ' · <b>NOTA CANCELADA</b>' : ''}</div>
      <div>Fornecedor: <b>${esc(n.emit_nome ?? '')}</b> · CNPJ ${esc(cnpj(n.emit_cnpj))}</div>
      <div>Empresa: <b>${esc(emp?.razao_social ?? '')}</b> · CNPJ ${esc(cnpj(emp?.cnpj))}</div>
      <div class="obs">Chave ${esc(String(n.chave ?? '').replace(/(\d{4})(?=\d)/g, '$1 '))} · impresso em ${new Date().toLocaleString('pt-BR')} por ${esc(estado.eu?.nome ?? '')}</div>
    </div>
    <table class="imp-itens"><thead><tr><th>#</th><th>Produto</th><th>CFOP saída → entrada</th><th class="num">Valor produto</th>
      <th class="num">Valor contábil</th><th class="num">Base ICMS</th><th class="num">ICMS</th><th>Conferido</th></tr></thead>
      <tbody>${itens}</tbody></table>
    <h3>Total por CFOP desta nota</h3>
    ${n.cancelada_em || !a.totaisCfop?.linhas?.length ? '<p>Nota cancelada: vale R$ 0,00.</p>' : tabelaTotaisCfop(a.totaisCfop)}
    <p class="obs">Base e ICMS como vieram no XML. Total da nota: R$ ${moeda(n.valor_total)}.</p>`;
  document.body.classList.add('imprimindo-nota');
  const fim = () => { document.body.classList.remove('imprimindo-nota'); window.removeEventListener('afterprint', fim); };
  window.addEventListener('afterprint', fim);
  window.print();
  setTimeout(fim, 1000);
}

/** "produto 174,96 + frete 15,60 + outras 2,99" — o que compõe o valor contábil do item. */
function composicaoContabil(i) {
  const partes = [`produto ${moeda(i.valor_total)}`];
  const soma = (rot, v) => { if (Number(v) > 0) partes.push(`+ ${rot} ${moeda(v)}`); };
  soma('frete', i.v_frete); soma('seguro', i.v_seg); soma('outras despesas', i.v_outro);
  soma('ST', Number(i.v_st ?? 0) + Number(i.v_fcp_st ?? 0)); soma('IPI', i.v_ipi);
  if (Number(i.v_desc) > 0) partes.push(`− desconto ${moeda(i.v_desc)}`);
  return partes.join(' ');
}

/**
 * Complemento da natureza (16/11, pedido do Mateus, para o contábil). No Questor a
 * natureza é o CFOP mais 3 dígitos (1.556.008), e a lista é de cada empresa. A coluna
 * só aparece para quem tem a permissão e na empresa que já tem a lista carregada.
 */
function comComplemento(n) {
  return pode('notas.complemento') && (n?.naturezas?.length ?? 0) > 0;
}

const naturezaCompleta = (cfop, compl) => `${cfop.slice(0, 1)}.${cfop.slice(1)}.${compl}`;

function celulaComplemento(i, n = estado.notaAberta, atributo = 'data-compl') {
  const cfop = String(i.cfop_novo ?? '').trim();
  const ops = (n?.naturezas ?? []).filter((o) => o.cfop === cfop);
  if (!ops.length) {
    // 01/12 (Taís, 1917): CFOP sem extensão no Questor vai só com o CFOP, como ia pelo XML.
    if (/^[123]\d{3}$/.test(cfop)) {
      return `<td class="tiny" title="Este CFOP não tem extensão no Questor: vai como ${esc(cfop.slice(0, 1) + '.' + cfop.slice(1))}, sem extensão">${esc(cfop.slice(0, 1) + '.' + cfop.slice(1))}</td>`;
    }
    return `<td class="tiny" title="${cfop ? 'CFOP de saída: troque para o de entrada' : 'Preencha o CFOP primeiro'}">—</td>`;
  }
  const padrao = ops.find((o) => o.padrao);
  // Complemento de outro CFOP (o CFOP mudou depois) não vale: a linha mostra o padrão.
  const escolhido = ops.some((o) => o.complemento === i.complemento) ? i.complemento : '';
  const valor = escolhido || padrao?.complemento || '';
  const ehPadrao = !escolhido && !!padrao;
  const travada = !!n?.nota?.cancelada_em || Number(n?.nota?.estorno) === 1;
  return `<td class="celula-edit">
    <select class="compl${ehPadrao ? ' compl-padrao' : ''}" ${atributo}="${esc(i.id)}"${travada ? ' disabled' : ''}
      title="${ehPadrao ? 'Padrão da empresa para o CFOP ' + esc(cfop) + '. Escolha outro se esta nota for diferente.'
        : i.complemento_origem === 'produto' ? 'Lembrada: é a extensão já escolhida para este produto. Escolha outra se esta nota for diferente.'
        : 'Escolhido nesta linha'}">
      ${padrao ? '' : `<option value=""${valor ? '' : ' selected'}>— escolha —</option>`}
      ${ops.map((o) => `<option value="${esc(o.complemento)}"${o.complemento === valor ? ' selected' : ''}>${esc(naturezaCompleta(cfop, o.complemento))}${o.descricao ? ' · ' + esc(o.descricao) : ''}${o.padrao ? ' (padrão)' : ''}</option>`).join('')}
    </select>
  </td>`;
}

async function salvarComplemento(itemId, valor) {
  return registrarSalvamento((async () => {
    try {
      await api(`/api/itens/${itemId}/complemento`, { method: 'PUT', body: JSON.stringify({ complemento: valor }) });
      avisarSalvo();
    } catch (e) {
      alerta(`Não salvei o complemento: ${e.message}`);
    }
    await recarregarNota().catch(() => {});
  })());
}

function linhaItem(i) {
  const est = i.estilo ?? { estado: 'pronto', icone: '✓', rotulo: 'Pronto' };
  // Linha conferida: o aviso continua escrito (registro do que ela viu), mas apagado -
  // a decisao ja foi tomada. So "sem CFOP" nunca chega aqui conferido.
  const visto = est.estado === 'conferido';
  const alertas = (i.alertas ?? []).map((a) =>
    `<div class="alerta ${a.severidade}${visto ? ' visto' : ''}" title="${visto ? 'Visto e conferido. ' : ''}${esc(a.detalhe)}">
       <span class="marca">${a.severidade === 'critico' ? '▲' : a.severidade === 'atencao' ? '●' : 'ⓘ'}</span>
       <span>${esc(a.titulo)}</span>
     </div>`).join('');

  const proc = selinhoProcedencia(i.procedencia, i.id);
  const notaCancelada = !!estado.notaAberta?.nota?.cancelada_em;

  // Terceiro eixo (invariante 9c): o quanto a NOTA foge do normal. Pedido da
  // contadora para a lista "Todos", onde ela trabalha: CFOP original fora do
  // 5102 numa cor, produto novo em outra. A cor sai quando ela confere a linha
  // (linha certa nao ganha cor); a etiqueta em texto fica, porque cor nunca e a
  // unica pista.
  const m = i.marcas ?? {};
  const classesMarca =
    (m.cfopForaDoNormal ? ' marca-cfop' : '') +
    (m.produtoNovo ? ' marca-novo' : '') +
    (i.revisado ? ' marca-apagada' : '');

  return `<tr class="estado-${est.estado}${classesMarca}" data-linha="${esc(i.id)}">
    <td class="num tiny">${i.n_item}</td>
    <td>
      ${esc(i.x_prod_original)}
      ${m.produtoNovo ? '<span class="etiqueta etiqueta-novo" title="Primeira vez que este produto aparece deste fornecedor">＋ NOVO</span>' : ''}
      <span class="porque">cód. ${esc(i.c_prod ?? '—')}${i.c_ean ? ' · EAN ' + esc(i.c_ean) : ''}</span>
      ${alertas ? `<div class="alertas">${alertas}</div>` : ''}
      ${(i.avisos ?? []).map((a) => `<div class="aviso-linha" title="Aviso escrito na linha${a.por ? ' por ' + esc(a.por) : ''} · ${esc(dataHora(a.em))}">💬 ${esc(a.texto)}</div>`).join('')}
      ${podeEditarNota() ? `<button type="button" class="btn-avisar" data-avisar="${esc(i.id)}" title="Escreva o que está errado nesta linha. Fica gravado com a nota e o produto para o Mateus ver.">💬 avisar</button>` : ''}
    </td>
    <td class="mono tiny">${esc(i.ncm ?? '—')}</td>
    <td class="mono tiny">${m.cfopForaDoNormal
      ? `<span class="etiqueta etiqueta-cfop" title="O normal é 5102 (venda de mercadoria). Este CFOP de saída é outro: confira o tratamento.">◆ ${esc(i.cfop_original)}</span>`
      : esc(i.cfop_original)}</td>
    <td class="celula-edit">
      <input type="text" value="${esc(i.x_prod_novo ?? '')}" data-item="${i.id}" data-campo="descricao">
    </td>
    <td class="celula-edit">
      <input type="text" class="cfop" maxlength="4" value="${esc(i.cfop_novo ?? '')}"
             data-item="${i.id}" data-campo="cfop">
      ${proc}
      ${podeFixar(i) ? `<button class="btn sm sutil fixar" data-fixar="${i.id}"
         title="Faz deste CFOP o padrão deste produto deste fornecedor. Vale a partir da próxima nota, e já nasce confiável — sem esperar as próximas confirmações.">☆ é sempre assim</button>` : ''}
      ${pode('auditoria.visualizar') ? `<button class="btn sm sutil historico" data-trilha="${i.id}"
         title="O que já mudou neste item, quem mudou e quando">↩ como estava</button>` : ''}
    </td>
    ${comComplemento(estado.notaAberta) ? celulaComplemento(i) : ''}
    <td class="num">${notaCancelada
      ? `<span title="Valor do XML: ${moeda(i.valor_total)} — nota cancelada, vale zero">0,00</span>`
      : moeda(i.valor_total)}</td>
    <td class="num contabil">${notaCancelada
      ? '<span title="Nota cancelada, vale zero">0,00</span>'
      : i.valores_lidos === 1 && i.valor_contabil != null
      ? `<span title="${esc(composicaoContabil(i))}">${moeda(i.valor_contabil)}</span>`
      : '<span class="tiny" title="Sem o XML original guardado não dá para ler frete e despesas deste item">—</span>'}</td>
    <td>
      <span class="selo selo-${est.estado}"><span class="ic">${est.icone}</span>${esc(est.rotulo)}</span>
      ${i.revisado ? `<span class="porque">${esc(quemConferiu(i))}</span>` : ''}
    </td>
    <td>
      ${i.revisado
        ? `<button class="btn sm sutil" data-desconferir="${i.id}" title="Voltar a marcar como pendente">desfazer</button>`
        : conferindo.has(i.id)
          ? '<button class="btn sm ok" disabled title="Salvando…">✓ salvando…</button>'
          : `<button class="btn sm ok" data-conferir="${i.id}">✓ Conferido</button>`}
    </td>
  </tr>`;
}

const CFOP_QUE_VEIO_DECIDE = new Set(['5910', '6910', '5949', '6949']);

/**
 * Quando oferecer o "é sempre assim".
 *
 * So faz sentido com CFOP preenchido - fixar vazio nao fixa nada - e nao faz
 * sentido no que JA e padrao fixado, senao o botao vira enfeite que nao muda
 * nada quando clicado.
 *
 * O sistema ja aprende de toda correcao, sem botao nenhum. A diferenca aqui e
 * que a regra nasce VERDE: normalmente ela nasce amarela de proposito (ver uma
 * vez nao e saber) e so amadurece depois de algumas confirmacoes, o que na
 * pratica leva umas quatro notas. Este botao e a contadora dizendo "tenho
 * certeza" e pulando essa fila - decisao dela, nao do sistema.
 */
function podeFixar(i) {
  if (!pode('regras.fixar')) return false;
  if (!String(i.cfop_novo ?? '').trim()) return false;
  // 30/10 (Taís): o que vem 5910, 6910, 5949 ou 6949 "nunca troca" - o CFOP que veio decide
  // (1910, 2910, 1949, 2949). Padrão do produto nessas linhas não teria efeito nenhum.
  if (CFOP_QUE_VEIO_DECIDE.has(String(i.cfop_original ?? '').trim())) return false;
  return i.procedencia?.fonte !== 'fixada';
}

/**
 * De onde veio o valor que está naquela linha.
 *
 * Isto NÃO é o estado da linha, e a diferença importa. O estado responde "isto
 * precisa de você?"; a procedência responde "quem pôs isto aqui?". São dois eixos,
 * e amarrá-los num só foi o que escondeu o trabalho da contadora: uma regra que ela
 * acabou de ensinar ainda nasce amarela de propósito (ver uma vez não é saber), e a
 * confiança do item só fica verde quando CFOP E descrição estão resolvidos. Na
 * prática isso é a QUARTA nota. Se a marca "veio de você" morasse dentro do estado,
 * ela quase nunca apareceria — e foi exatamente essa a queixa: "se tivesse um jeito
 * de ele ir aparecendo de outra cor o que eu já fiz".
 *
 * Por isso a marca aparece em toda linha, inclusive nas que ainda pedem conferência.
 */
function selinhoProcedencia(p, itemId = null) {
  const fonte = p?.fonte ?? 'nenhuma';
  // Clicar no selo mostra de onde veio (13/10): a regra e as notas que a ensinaram.
  const clicavel = itemId ? ` data-de-onde="${esc(itemId)}" role="button" tabindex="0"` : '';
  const dica = itemId ? ' — clique para ver de qual nota veio' : '';
  // A regra mudou depois que esta linha foi conferida (15/10, caso da Sprite).
  const mudou = p?.regraAgora
    ? ` <span class="proc proc-mudou"${clicavel} title="Esta linha ficou com outro CFOP; depois vocês ensinaram ${esc(p.regraAgora)}${dica}">⚠ regra hoje: ${esc(p.regraAgora)}</span>`
    : '';
  if (fonte === 'fixada') {
    return `<span class="proc proc-fixada"${clicavel} title="Padrão que a contabilidade fixou para este fornecedor${dica}">📌 PADRÃO FIXADO</span>${mudou}`;
  }
  if (fonte === 'aprendida') {
    const n = Number(p?.usos ?? 0);
    return `<span class="proc proc-aprendida"${clicavel} title="O sistema guardou isto de uma correção de vocês neste produto${dica}">✓ VOCÊS ENSINARAM${n > 1 ? ` · ${n}x` : ''}</span>${mudou}`;
  }
  if (fonte === 'parecido') {
    // 15/10: aprendido de OUTRO produto com o mesmo NCM. Pede olho: não é "este produto".
    return `<span class="proc proc-parecido"${clicavel} title="Ninguém tratou ESTE produto ainda: o CFOP veio de outro produto com o mesmo NCM${dica}">≈ DE OUTRO PRODUTO (NCM)</span>${mudou}`;
  }
  if (fonte === 'dividido') {
    // 27/10: produto novo e NCM já conferido com CFOPs diferentes - o sistema não escolhe.
    // 17/11: a Taís leu "NCM COM CFOPS DIFERENTES: 1101 ou 1556" como "você pôs os dois
    // neste produto" e achou que vinha de outra empresa. Agora diz o que é, sem a palavra
    // NCM, e o clique mostra quais são os parecidos.
    const ops = (p?.opcoes ?? []).map(esc);
    const lista = ops.length > 1 ? `${ops.slice(0, -1).join(', ')} ou ${ops[ops.length - 1]}` : ops.join('');
    const ver = itemId ? ` data-parecidos="${esc(itemId)}" role="button" tabindex="0"` : '';
    return `<span class="proc proc-dividido"${ver} title="Este produto nunca entrou nesta empresa. Outros produtos parecidos (mesma classificação fiscal, o NCM), desta mesma empresa, já entraram em ${lista}. Nenhum deles é este produto: escolha o CFOP deste.${itemId ? ' Clique para ver quais são.' : ''}">? PRODUTO NOVO · parecidos nesta empresa: ${lista}</span>`;
  }
  if (fonte === 'manual') {
    return `<span class="proc proc-manual" title="Alguém digitou este valor nesta nota">✎ preenchido por vocês</span>`;
  }
  if (fonte === 'perfil') {
    return `<span class="proc proc-perfil" title="Ninguém ensinou este item ainda — o valor é palpite pelo perfil fiscal da empresa">● palpite do perfil</span>`;
  }
  if (fonte === 'juros') {
    // 03/12 (Taís): nota de débito de juros e multa cai sempre em outras entradas, extensão 050.
    return `<span class="proc proc-juros" title="Nota de DÉBITO de juros e multa: os itens vão em outras entradas (1949/2949) com a extensão 050, em qualquer empresa. Dá para trocar na mão num caso diferente.">● nota de juros e multa</span>`;
  }
  if (fonte === 'saida') {
    // 26/10: regra fixa da contabilidade (5910 → 1910, 6910 → 2910, 5949 → 1949, 6949 → 2949).
    return `<span class="proc proc-saida" title="Regra da contabilidade: o CFOP que veio decide a entrada (5910 → 1910, 6910 → 2910, 5949 → 1949, 6949 → 2949), mesmo que o produto tenha outro aprendido. Dá para trocar na mão num caso diferente.">● pelo CFOP que veio</span>`;
  }
  return '';
}

/** "conferido por fulano, hoje 14:12" — quem assinou aquela linha. */
function quemConferiu(i) {
  const quem = i.revisado_por_nome ? ` por ${i.revisado_por_nome}` : '';
  const quando = i.revisado_em ? ' · ' + dataCurta(i.revisado_em) : '';
  return `conferido${quem}${quando}`;
}

async function salvarCampo(itemId, campo, valor) {
  return registrarSalvamento((async () => {
    try {
      const r = await api(`/api/itens/${itemId}`, {
        method: 'PATCH',
        body: JSON.stringify({ mudancas: [{ campo, valor }] }),
      });
      naoSalvos.delete(itemId);
      avisarSalvo();
      if (campo === 'cfop') await perguntarTrocaDoPadrao(itemId, r, valor);
      await recarregarNota();
    } catch (e) {
      // Não salvou: a linha volta a mostrar o que está gravado, e nenhuma ação usa esse item
      // até ela corrigir (27/10, auditoria - antes o "é sempre assim" caía no valor antigo).
      naoSalvos.set(itemId, Date.now());
      if (e.outroCfopSemDecisao) avisarSalvo('Nada foi gravado');
      else alerta(`Não salvei: ${e.message}`);
      await recarregarNota().catch(() => {});
    }
  })());
}

/**
 * Corrigiu a linha de um produto que tem padrão FIXADO com outro CFOP (27/10, auditoria).
 * A linha muda; o padrão, não - e a próxima nota viria de novo com o antigo, verde. Por
 * isso pergunta na hora: troca o padrão, ou foi só nesta nota?
 */
async function perguntarTrocaDoPadrao(itemId, resposta, valor) {
  const padrao = resposta?.padraoFixado?.valor;
  const novo = String(valor ?? '').trim();
  if (!padrao || !novo || !pode('regras.fixar')) return;
  const trocar = await confirmar({
    titulo: 'Este produto tem padrão fixado',
    ok: `Trocar o padrão para ${novo}`,
    cancelar: 'Só nesta nota',
    corpo: `
      <p class="dialogo-texto">O padrão fixado deste produto é <b>${esc(padrao)}</b>. Nesta linha você pôs <b>${esc(novo)}</b>.</p>
      <ul class="dialogo-lista">
        <li><b>Trocar o padrão</b>: as próximas notas deste produto já vêm com ${esc(novo)}</li>
        <li><b>Só nesta nota</b>: esta linha fica ${esc(novo)} e o padrão continua ${esc(padrao)}</li>
      </ul>`,
  });
  if (!trocar) return;
  try {
    await api(`/api/itens/${itemId}`, {
      method: 'PATCH',
      body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor: novo }], fixar: true }),
    });
    avisarSalvo(`Padrão trocado para ${novo}`);
  } catch (e) {
    alerta(`A linha ficou salva, mas não consegui trocar o padrão: ${e.message}`);
  }
}

/** Conferir não conferiu as linhas que mudaram desde que a tela as mostrou: avisa quais. */
function avisarDivergentes(divergentes) {
  if (!divergentes?.length) return false;
  const lista = divergentes
    .map((d) => `item ${d.nItem} (na tela estava ${d.esperado || 'sem CFOP'}, agora está ${d.agora || 'sem CFOP'})`)
    .join('; ');
  const quantos = divergentes.length === 1 ? 'Um item não foi conferido' : `${divergentes.length} itens não foram conferidos`;
  alerta(`${quantos}: o CFOP mudou depois que a tela mostrou. ${lista}. Olhe de novo e confira.`);
  return true;
}

/**
 * Salvamentos de campo ainda em andamento (27/10, queijo coalho da L'Italiana Garden Cucina).
 *
 * A Taís digitou 1101 e clicou logo em "☆ é sempre assim". O campo só grava no "change",
 * que dispara quando ele perde o foco - isto é, NO MESMO clique do botão. O botão leu a
 * linha como ela estava antes de a gravação terminar (1102), a janela mostrou 1102, ela
 * confirmou, e o queijo virou padrão fixado em 1102: verde, para sempre, nas próximas notas.
 *
 * Toda ação que lê ou decide pela linha (fixar, conferir, aplicar em lote) espera antes o
 * que ainda está sendo gravado, e só então lê os valores.
 */
const salvamentos = new Set();
/**
 * Itens cuja gravação acabou de falhar (item -> quando). Vale só para a ação que veio junto
 * com aquela gravação (o mesmo clique): depois de alguns segundos a tela já mostra o valor
 * gravado e o aviso já apareceu.
 */
const naoSalvos = new Map();
const JANELA_NAO_SALVO_MS = 10000;
const falhouAgora = (itemId) => Date.now() - (naoSalvos.get(itemId) ?? 0) < JANELA_NAO_SALVO_MS;
function registrarSalvamento(promessa) {
  salvamentos.add(promessa);
  promessa.finally(() => salvamentos.delete(promessa));
  return promessa;
}
/** Algum item da nota aberta (ou da lista) cuja última gravação falhou? Avisa e devolve true. */
function algumNaoSalvo() {
  if (![...naoSalvos.keys()].some(falhouAgora)) return false;
  alerta('Uma alteração não foi salva (o aviso apareceu na hora). Corrija o CFOP dessa linha antes de seguir.');
  return true;
}
async function esperarSalvamentos() {
  // Campo ainda com foco e alterado: o "change" só sai no blur - força agora.
  const ativo = document.activeElement;
  if (ativo && ativo.matches?.('[data-campo], [data-mini-cfop]')) ativo.blur();
  while (salvamentos.size > 0) await Promise.allSettled([...salvamentos]);
}

/**
 * Não existe botão "salvar" porque o sistema grava a cada alteração. Só que
 * gravar em silêncio é igual a não gravar, do ponto de vista de quem usa: a
 * contadora terminou quatro notas sem saber se tinha ficado salvo. Este aviso
 * é a diferença entre as duas coisas.
 */
let sumirAviso = null;
function avisarSalvo(texto = 'Salvo') {
  const el = $('#aviso-salvo');
  if (!el) return;
  el.textContent = '✓ ' + texto;
  el.classList.remove('hidden');
  clearTimeout(sumirAviso);
  sumirAviso = setTimeout(() => el.classList.add('hidden'), 2200);
}

/** O CFOP que a nota aberta está mostrando em cada item: o que ela olhou ao conferir. */
function cfopsNaTela(ids) {
  const porId = new Map((estado.notaAberta?.itens ?? []).map((i) => [i.id, i]));
  return Object.fromEntries(ids.filter((id) => porId.has(id)).map((id) => [id, String(porId.get(id).cfop_novo ?? '').trim()]));
}

/** Conferir = "olhei e concordo". Não muda valor nenhum; marca que houve gente. */
async function conferirItens(ids) {
  if (!estado.notaAberta || ids.length === 0) return;
  mostrarEspera(`Conferindo ${ids.length} item(ns)…`);
  try {
    const r = await api(`/api/notas/${estado.notaAberta.nota.id}/conferir`, {
      method: 'POST',
      body: JSON.stringify({ itens: ids, esperado: cfopsNaTela(ids) }),
    });
    avisarSalvo(r.conferidos === 1 ? '1 item conferido' : `${r.conferidos} itens conferidos`);
    await recarregarNota();
    await carregarNotas();
    avisarDivergentes(r.divergentes);
  } catch (e) {
    if (e.outroCfopSemDecisao) avisarSalvo('Nada foi conferido');
    else alerta(e.message);
  } finally {
    esconderEspera();
  }
}

async function desconferirItem(id) {
  try {
    await api(`/api/itens/${id}/desconferir`, { method: 'POST' });
    avisarSalvo('Voltou para pendente');
    await recarregarNota();
    await carregarNotas();
  } catch (e) {
    alerta(e.message);
  }
}

/* Conferir UM item sem travar a tela (29/09): antes cada clique abria a janela
   "Conferindo 1 item(ns)…" e esperava salvar, recarregar a nota e recarregar a
   lista de notas. Agora a linha muda na hora e dá para seguir clicando; a nota
   recarrega uma vez só, quando o último clique termina de salvar. */
const conferindo = new Set();
async function conferirUm(itemId, botao) {
  // Conferir ensina o CFOP que está na linha: tem que ser o que ela acabou de digitar (27/10).
  await esperarSalvamentos();
  if (falhouAgora(itemId)) return;
  const notaId = estado.notaAberta?.nota?.id;
  if (!notaId || conferindo.has(itemId)) return;
  conferindo.add(itemId);
  botao.disabled = true;
  botao.textContent = '✓ salvando…';
  let erro = null;
  let divergentes = [];
  try {
    const r = await api(`/api/notas/${notaId}/conferir`, { method: 'POST', body: JSON.stringify({ itens: [itemId], esperado: cfopsNaTela([itemId]) }) });
    divergentes = r.divergentes ?? [];
  } catch (e) {
    erro = e;
  } finally {
    conferindo.delete(itemId);
  }
  if (erro?.outroCfopSemDecisao) avisarSalvo('Nada foi conferido');
  else if (erro) alerta(`Não consegui conferir o item: ${erro.message}`);
  else avisarDivergentes(divergentes);
  if (conferindo.size > 0 || estado.notaAberta?.nota?.id !== notaId) return;
  await recarregarNota();
  carregarNotas().catch(() => {}); // lista de notas atualiza por trás
}

async function recarregarNota() {
  if (!estado.notaAberta) return;
  estado.notaAberta = await api(`/api/notas/${estado.notaAberta.nota.id}`);
  renderItens();
}

document.addEventListener('click', (ev) => {
  const c = ev.target.closest('[data-conferir]');
  if (c) return conferirUm(c.dataset.conferir, c);
  if (ev.target.closest('#btn-conferir-certos')) {
    return esperarSalvamentos().then(() => {
      if (algumNaoSalvo()) return;
      const ids = itensQueVieramCertos(estado.notaAberta).map((i) => i.id);
      if (ids.length) return conferirItens(ids);
    });
  }
  const d = ev.target.closest('[data-desconferir]');
  if (d) return desconferirItem(d.dataset.desconferir);
  const f = ev.target.closest('[data-fixar]');
  if (f) return fixarProduto(f.dataset.fixar);
  const t = ev.target.closest('[data-trilha]');
  if (t) return verTrilha(t.dataset.trilha);
});

/**
 * "Me arrependi, nao quero mais, quero ver como que tava."
 *
 * Ultimo pedido da contadora no primeiro uso real, e o unico que faltava. Ate
 * aqui o `desfazer` da linha so tirava a marca de conferido - o VALOR ficava
 * onde ela tinha deixado, e nao havia como saber o que havia antes.
 *
 * A trilha e gravada desde o primeiro dia, com valor_antes e valor_depois. So
 * nao havia como ler.
 */
const ROTULO_CAMPO = {
  cfop: 'CFOP de entrada', descricao: 'Descrição padronizada',
  cst_entrada: 'CST de entrada', conta_contabil: 'Conta contábil',
  credito_icms: 'Crédito de ICMS', credito_pis: 'Crédito de PIS',
  credito_cofins: 'Crédito de COFINS', conferido: 'Conferência',
  cfop_excecao: 'CFOP diferente de propósito',
};

/* "De onde veio isto" (13/10, pedido da Taís): "ele aprendeu errado (...) tem alguma forma
   de eu filtrar o produto para eu tentar achar, para trás, que nota que eu fiz?". Mostra a
   regra que deu o CFOP e as decisões que batem com ela, mais recentes primeiro. */
const DE_ONDE_NIVEL = {
  1: (p) => `deste produto (código ${p.cprod}), deste fornecedor`,
  2: (p) => `deste código de barras (${p.ean}), deste fornecedor`,
  3: (p) => `deste código de barras (${p.ean}), de qualquer fornecedor`,
  4: (p) => `de outros produtos deste fornecedor com o mesmo NCM (${p.ncm})`,
  5: () => 'do padrão deste fornecedor',
  6: (p) => `de outros produtos com o mesmo NCM (${p.ncm}), de qualquer fornecedor`,
};
function partesDaChaveTela(nivel, chave) {
  const k = chave.lastIndexOf('#');
  const base = k >= 0 ? chave.slice(0, k) : chave;
  const depois = base.slice(base.indexOf('|') + 1);
  return { 1: { cprod: depois }, 2: { ean: depois }, 3: { ean: base }, 4: { ncm: depois }, 6: { ncm: base } }[nivel] ?? {};
}

async function verDeOndeVeio(itemId) {
  const i = (estado.notaAberta?.itens ?? []).find((x) => x.id === itemId);
  const nome = i?.x_prod_novo || i?.x_prod_original || 'este item';
  let r;
  try { r = await api(`/api/itens/${itemId}/de-onde-veio`); } catch (e) {
    return avisar('Não consegui ver de onde veio: ' + e.message);
  }
  if (!r.regra) return avisar('Este CFOP não veio de uma regra aprendida: foi digitado, é palpite do perfil ou segue o CFOP que veio (5910 → 1910, 5949 → 1949).', 'De onde veio isto');
  const g = r.regra;
  const caminho = (DE_ONDE_NIVEL[g.nivel] ?? (() => 'de uma regra'))(partesDaChaveTela(g.nivel, g.chave));
  const deOutro = g.nivel === 4 || g.nivel === 6;
  const iguais = r.decisoes.filter((d) => String(d.cfop_novo).trim() === String(g.valor).trim());
  const primeira = iguais[0]?.item_id;
  // 15/10 (Sprite): a linha pode estar com um CFOP e a regra, hoje, com outro.
  const valorLinha = String(i?.cfop_novo ?? '').trim();
  const difere = valorLinha !== '' && valorLinha !== String(g.valor).trim();
  const linhas = r.decisoes.map((d) => {
    const igual = String(d.cfop_novo).trim() === String(g.valor).trim();
    const comoALinha = difere && String(d.cfop_novo).trim() === valorLinha;
    const como = String(d.cfop_origem ?? '').startsWith('manual') ? 'digitou' : 'conferiu';
    return `<tr class="${igual ? 'de-onde-igual' : comoALinha ? 'de-onde-linha' : ''}">
      <td>${esc(dataCurta(d.dh_emi))}</td>
      <td class="mono">${esc(d.numero ?? '')}</td>
      <td>${esc(d.emit_nome ?? '')}</td>
      <td>${esc(d.x_prod_novo || d.x_prod_original || '')}${deOutro ? ` <span class="tiny">${esc(d.c_prod ?? '')}</span>` : ''}</td>
      <td class="mono">${esc(d.cfop_original ?? '')} → <b>${esc(d.cfop_novo)}</b>${d.item_id === primeira ? ' <span class="tag info">daqui</span>' : ''}</td>
      <td class="tiny">${esc(como)}${d.revisado_por_nome ? ` · ${esc(d.revisado_por_nome)}` : ''}${d.revisado_em ? ` · ${esc(dataCurta(d.revisado_em))}` : ''}</td>
      <td><button class="btn sm" type="button" data-de-onde-abrir="${esc(d.nota_id)}" data-item="${esc(d.item_id)}">Abrir →</button></td>
    </tr>`;
  }).join('');
  const corpo = `
    <p class="dialogo-destaque">${esc(nome)}</p>
    <p class="dialogo-texto">O CFOP <b>${esc(g.valor)}</b> foi aprendido ${esc(caminho)}.
      ${g.fixada ? `Está <b>fixado</b>${g.fixada_por_nome ? ` por ${esc(g.fixada_por_nome)}` : ''}${g.fixada_em ? ` em ${esc(dataCurta(g.fixada_em))}` : ''}.` : ''}
      ${Number(g.usos) > 0 ? `<span class="tiny">Já foi usado ${Number(g.usos)}x${Number(g.erros) > 0 ? `, corrigido ${Number(g.erros)}x` : ''}.</span>` : ''}</p>
    ${deOutro ? '<p class="dialogo-texto aviso-de-onde">⚠ Veio de <b>outro produto</b> com o mesmo NCM, não deste: por isso pode não aparecer na busca pelo nome.</p>' : ''}
    ${difere ? `<div class="de-onde-difere">⚠ <b>Esta linha está em ${esc(valorLinha)}, mas a regra hoje diz ${esc(g.valor)}.</b>
      ${i?.revisado
        ? `A linha foi conferida${i.revisado_por_nome ? ` por ${esc(i.revisado_por_nome)}` : ''}${i.revisado_em ? ` em ${esc(dataCurta(i.revisado_em))}` : ''}, quando a regra ainda dizia ${esc(valorLinha)}.`
        : 'A linha ainda não foi conferida: abrindo a nota de novo, ela já vem com o valor de hoje.'}
      ${iguais[0] ? `Depois, vocês ensinaram ${esc(g.valor)} em <b>${esc(iguais[0].x_prod_novo || iguais[0].x_prod_original || '')}</b> (nota ${esc(iguais[0].numero ?? '')}${iguais[0].revisado_em ? `, ${esc(dataCurta(iguais[0].revisado_em))}` : ''}).` : ''}
      ${i?.revisado ? `Linha conferida não muda sozinha: se o certo é ${esc(g.valor)}, troque aqui.` : ''}
      Na lista abaixo, em azul as decisões com ${esc(valorLinha)}.</div>` : ''}
    ${r.decisoes.length === 0
      ? '<p class="dialogo-texto sutil">Não achei nota tratada que bata com esta regra: ela pode ter vindo de uma nota apagada ou da arrumação das regras de 22/09.</p>'
      : `<p class="dialogo-texto sutil">Notas tratadas por vocês que ensinam esta regra, da mais recente para a mais antiga. Em destaque, as que ficaram com ${esc(g.valor)}; a marcada <b>daqui</b> é a última, a que vale hoje.</p>
         <div class="scroll de-onde-tabela"><table>
           <thead><tr><th>Emissão</th><th>Nota</th><th>Fornecedor</th><th>Produto</th><th>CFOP</th><th>Quem</th><th></th></tr></thead>
           <tbody>${linhas}</tbody></table></div>`}
    <p class="dialogo-texto sutil">Se o certo é outro CFOP, troque nesta nota (ou na nota de onde veio): o sistema fica sempre com a última decisão e passa a sugerir o certo daqui pra frente.</p>`;
  abrirModal('De onde veio isto', corpo, null);
  $('.modal')?.classList.add('largo');
  $('#modal-cancelar').classList.add('hidden');
  $('#modal-ok').textContent = 'Fechar';
}

/**
 * "Parecidos nesta empresa" (17/11): os produtos do mesmo NCM que já foram conferidos
 * aqui, com o CFOP de cada um. Responde à dúvida da Taís ("de onde ele tirou o 1556?")
 * sem ela ter que saber o que é NCM nem ir procurar.
 */
async function verParecidos(itemId) {
  const i = (estado.notaAberta?.itens ?? []).find((x) => x.id === itemId);
  const ncm = String(i?.ncm ?? '').trim();
  if (!i || !ncm) return;
  let r;
  try {
    r = await api(`/api/empresas/${estado.empresaId}/busca-itens?q=${encodeURIComponent(ncm)}`);
  } catch (e) {
    return avisar('Não consegui buscar os produtos parecidos: ' + e.message);
  }
  const saida = String(i.cfop_original ?? '').trim();
  const grupos = new Map();
  for (const x of r.itens ?? []) {
    if (String(x.ncm ?? '').trim() !== ncm || !x.revisado || x.cancelada_em || x.item_id === itemId) continue;
    if (String(x.cfop_original ?? '').trim() !== saida || !String(x.cfop_novo ?? '').trim()) continue;
    const nome = x.x_prod_novo || x.x_prod_original || '';
    const k = `${nome}|${x.emit_cnpj}|${x.cfop_novo}`;
    const g = grupos.get(k) ?? { nome, fornecedor: x.emit_nome ?? '', cfop: String(x.cfop_novo).trim(), notas: 0, ultima: x.dh_emi };
    g.notas += 1;
    grupos.set(k, g);
  }
  const linhas = [...grupos.values()]
    .sort((a, b) => a.cfop.localeCompare(b.cfop) || a.nome.localeCompare(b.nome, 'pt-BR'))
    .map((g) => `<tr><td>${esc(g.nome)}</td><td class="tiny">${esc(g.fornecedor)}</td>
      <td class="mono"><b>${esc(g.cfop)}</b></td><td class="tiny">${g.notas} ${g.notas === 1 ? 'vez' : 'vezes'} · última em ${esc(dataCurta(g.ultima))}</td></tr>`).join('');
  abrirModal('Produtos parecidos nesta empresa', `
    <p class="dialogo-destaque">${esc(i.x_prod_novo || i.x_prod_original || 'este item')}</p>
    <p class="dialogo-texto">Este produto nunca entrou nesta empresa, então o sistema não tem o CFOP dele. Abaixo estão os produtos parecidos (mesma classificação fiscal, NCM ${esc(ncm)}) que vocês já conferiram <b>nesta empresa</b>, e o CFOP de cada um. Nenhum deles é este produto.</p>
    ${linhas
      ? `<div class="scroll de-onde-tabela"><table><thead><tr><th>Produto</th><th>Fornecedor</th><th>CFOP</th><th></th></tr></thead><tbody>${linhas}</tbody></table></div>`
      : '<p class="dialogo-texto sutil">Não achei os parecidos nas 200 linhas mais recentes desta classificação. Procure por ela em “Procurar produto em todas as notas”.</p>'}
    <p class="dialogo-texto sutil">Escolha na linha o CFOP deste produto. Daí para frente ele já vem certo.</p>`, null);
  $('.modal')?.classList.add('largo');
  $('#modal-cancelar').classList.add('hidden');
  $('#modal-ok').textContent = 'Fechar';
}

document.addEventListener('click', (ev) => {
  const par = ev.target.closest('[data-parecidos]');
  if (par) return verParecidos(par.dataset.parecidos);
  const sel = ev.target.closest('[data-de-onde]');
  if (sel) return verDeOndeVeio(sel.dataset.deOnde);
  const ab = ev.target.closest('[data-de-onde-abrir]');
  if (ab) { fecharModal(); return abrirNota(ab.dataset.deOndeAbrir, ab.dataset.item); }
});
document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Enter' && ev.key !== ' ') return;
  const sel = ev.target.closest?.('[data-de-onde]');
  if (sel) { ev.preventDefault(); verDeOndeVeio(sel.dataset.deOnde); }
});

async function verTrilha(itemId) {
  const i = (estado.notaAberta?.itens ?? []).find((x) => x.id === itemId);
  const nome = i?.x_prod_novo || i?.x_prod_original || 'este item';

  let eventos;
  try {
    eventos = await api(`/api/itens/${itemId}/trilha`);
  } catch (e) {
    return avisar('Não consegui ler o histórico: ' + e.message);
  }

  // So o que mudou VALOR interessa para voltar atras; conferencia e outra coisa.
  const comValor = eventos.filter((e) => e.campo && e.campo !== 'conferido' && e.valor_depois !== null);
  const anterior = comValor.find((e) => e.campo === 'cfop' && e.valor_antes);

  const linhas = eventos.length === 0
    ? '<p class="dialogo-texto sutil">Nada mudou neste item desde que a nota entrou.</p>'
    : `<ul class="trilha">${eventos.map((e) => `
        <li>
          <span class="trilha-quando">${esc(dataCurta(e.quando))}</span>
          <span class="trilha-campo">${esc(ROTULO_CAMPO[e.campo] ?? e.campo ?? e.acao)}</span>
          ${e.campo === 'conferido'
            ? '<span class="trilha-valor">conferido</span>'
            : `<span class="trilha-valor">${
                e.valor_antes ? `<s>${esc(e.valor_antes)}</s> → ` : ''
              }<b>${esc(e.valor_depois ?? '—')}</b></span>`}
          <span class="trilha-quem">${esc(e.usuario_email ?? '—')}${
            e.origem && e.origem !== 'manual' ? ` · ${esc(e.origem === 'correcao:nome-de-outro-produto'
              ? 'correção: o nome tinha vindo de outro produto (15/10)' : e.origem)}` : ''}</span>
        </li>`).join('')}</ul>`;

  const ok = await confirmar({
    titulo: 'Como estava',
    ok: anterior ? `Voltar o CFOP para ${anterior.valor_antes}` : 'Fechar',
    corpo: `<p class="dialogo-destaque">${esc(nome)}</p>${linhas}${
      anterior
        ? `<p class="dialogo-texto sutil">Voltar atrás também fica registrado — a trilha nunca é apagada.</p>`
        : ''}`,
  });

  // Sem valor anterior, o botao e so "Fechar".
  if (!ok || !anterior) return;

  try {
    await api(`/api/itens/${itemId}`, {
      method: 'PATCH',
      body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor: anterior.valor_antes }] }),
    });
    avisarSalvo(`CFOP voltou para ${anterior.valor_antes}`);
    await recarregarNota();
  } catch (e) {
    avisar('Não consegui voltar o valor: ' + e.message);
  }
}

/**
 * "É sempre assim": o CFOP daquela linha vira o padrão daquele produto.
 *
 * Escopo deliberadamente estreito - AQUELE produto, DAQUELE fornecedor. Nao
 * toca em nenhum outro item da nota, nao mexe no padrao do fornecedor inteiro,
 * e nao carimba tudo que compartilha o NCM. Quem quer o fornecedor inteiro tem
 * outro botao, com outro aviso.
 */
async function fixarProduto(itemId) {
  // Primeiro o que ainda está sendo gravado; depois a linha, já com o valor salvo (27/10).
  await esperarSalvamentos();
  if (falhouAgora(itemId)) return; // a gravação falhou e ela já foi avisada
  const i = (estado.notaAberta?.itens ?? []).find((x) => x.id === itemId);
  if (!i) return;
  const campo = document.querySelector(`#tbl-itens input.cfop[data-item="${CSS.escape(itemId)}"]`);
  const digitado = String(campo?.value ?? '').trim();
  const salvo = String(i.cfop_novo ?? '').trim();
  // O que está no campo tem de ser o que está gravado: senão, nada de padrão.
  if (digitado !== salvo) return alerta(`O CFOP ${digitado || '(vazio)'} desta linha ainda não foi salvo. Confira o campo e tente de novo.`);
  const cfop = salvo;
  if (!cfop) return alerta('Preencha o CFOP antes de salvar como padrão.');

  const nome = i.x_prod_novo || i.x_prod_original || 'este produto';
  const ok = await confirmar({
    titulo: 'Salvar como padrão deste produto',
    ok: 'Salvar padrão',
    corpo: `
      <p class="dialogo-texto">O CFOP <b>${esc(cfop)}</b> passa a ser o padrão de:</p>
      <p class="dialogo-destaque">${esc(nome)}</p>
      <ul class="dialogo-lista">
        <li>Vale só para este produto <b>deste fornecedor</b></li>
        <li>A próxima nota já vem com ele preenchido</li>
        <li>Não altera nenhum outro item desta nota</li>
      </ul>`,
  });
  if (!ok) return;

  try {
    await api(`/api/itens/${itemId}`, {
      method: 'PATCH',
      body: JSON.stringify({ mudancas: [{ campo: 'cfop', valor: cfop }], fixar: true }),
    });
    avisarSalvo('Padrão salvo');
    await recarregarNota();
  } catch (e) {
    alerta('Não consegui salvar o padrão: ' + e.message);
  }
}

$('#btn-conferir-visiveis').addEventListener('click', async () => {
  await esperarSalvamentos();
  if (algumNaoSalvo()) return;
  const pendentes = itensVisiveis().filter((i) => !i.revisado);
  if (pendentes.length === 0) return alerta('Tudo que está na tela já foi conferido.');
  conferirItens(pendentes.map((i) => i.id));
});

/**
 * Salvar o padrao de TODOS de uma vez - cada um com o SEU proprio CFOP.
 *
 * Nao confundir com "Fixar para o fornecedor", que aplica UM CFOP escolhido a
 * tudo que estiver na tela. Aqui nenhum valor muda: o que ja esta preenchido
 * vira padrao daquele produto. E o caminho normal numa nota grande - o leiaute
 * da NF-e admite ate 990 itens, e ninguem clica 990 vezes.
 *
 * Uma requisicao so. A versao obvia seria um laco de requisicoes aqui no
 * navegador, uma por item: minutos numa nota grande, e uma falha no meio deixa
 * metade feito sem ninguem saber.
 */
$('#btn-fixar-visiveis').addEventListener('click', async () => {
  await esperarSalvamentos();
  if (algumNaoSalvo()) return;
  if (!estado.notaAberta) return;
  // Só vira padrão o que alguém decidiu: conferido, ou digitado à mão (27/10, auditoria -
  // antes o palpite que ninguém olhou virava padrão fixado junto com o resto).
  const decidido = (i) => !!i.revisado || String(i.cfop_origem ?? '').startsWith('manual');
  const fixaveis = itensVisiveis().filter((i) => podeFixar(i));
  const alvos = fixaveis.filter(decidido);
  const naoDecididos = fixaveis.length - alvos.length;
  if (alvos.length === 0) {
    return alerta(naoDecididos > 0
      ? 'Confira os itens antes: só vira padrão o CFOP que vocês já conferiram ou corrigiram.'
      : 'Não há item para salvar: ou já são padrão, ou estão sem CFOP.');
  }

  const semCfop = itensVisiveis().filter((i) => !String(i.cfop_novo ?? '').trim()).length;
  const ok = await confirmar({
    titulo: 'Salvar o padrão de todos',
    ok: `Salvar ${alvos.length} padrão(ões)`,
    corpo: `
      <p class="dialogo-texto">
        <b>${alvos.length} item(ns)</b> terão o seu CFOP salvo como padrão daquele produto.
      </p>
      <ul class="dialogo-lista">
        <li>Cada item guarda o <b>seu próprio</b> CFOP — nenhum valor é alterado</li>
        <li>A partir da próxima nota deste fornecedor eles já vêm preenchidos</li>
        ${semCfop > 0 ? `<li>${semCfop} item(ns) sem CFOP serão pulados</li>` : ''}
        ${naoDecididos > 0 ? `<li>${naoDecididos} item(ns) ainda não conferidos ficam de fora: confira antes, se estiverem certos</li>` : ''}
      </ul>`,
  });
  if (!ok) return;

  mostrarEspera(`Salvando ${alvos.length} padrão(ões)…`);
  try {
    const r = await api(`/api/notas/${estado.notaAberta.nota.id}/fixar-padrao`, {
      method: 'POST', body: JSON.stringify({ itens: alvos.map((i) => i.id) }),
    });
    avisarSalvo(`${r.fixados} padrão(ões) salvo(s)`);
    await recarregarNota();
    if (r.naoDecididos > 0) alerta(`${r.naoDecididos} item(ns) não viraram padrão porque ainda não foram conferidos.`);
  } catch (e) {
    alerta('Não consegui salvar os padrões: ' + e.message);
  } finally {
    esconderEspera();
  }
});

$('#btn-bulk-nota').addEventListener('click', () => aplicarEmLote('item'));
$('#btn-bulk-fornecedor').addEventListener('click', () => aplicarEmLote('fornecedor'));

async function aplicarEmLote(escopo) {
  await esperarSalvamentos();
  if (algumNaoSalvo()) return;
  const cfop = $('#bulk-cfop').value;
  if (!cfop) return alerta('Escolha um CFOP na lista antes de aplicar.');
  if (!estado.notaAberta) return;

  const alvos = itensVisiveis();

  // A caixa antiga falava do padrao futuro e calava sobre o presente: o botao
  // TAMBEM sobrescreve o CFOP de todos os itens visiveis. Numa nota com CFOPs
  // misturados isso achata tudo, e quem clicou nao foi avisado.
  if (escopo === 'fornecedor') {
    const mudam = alvos.filter((i) => String(i.cfop_novo ?? '').trim() !== cfop);
    const ok = await confirmar({
      titulo: 'Fixar o padrão do fornecedor',
      ok: 'Fixar padrão',
      perigo: true,
      corpo: `
        <p class="dialogo-texto">
          O CFOP <b>${esc(cfop)}</b> passa a ser o padrão deste fornecedor nesta empresa.
        </p>
        <ul class="dialogo-lista">
          <li>Vale para <b>qualquer produto dele</b>, inclusive os que ainda não apareceram</li>
          ${mudam.length > 0
            ? `<li class="dialogo-atencao">E <b>troca o CFOP de ${mudam.length} item(ns)</b> que estão na tela agora</li>`
            : '<li>Nenhum item da tela muda de valor — todos já estão com este CFOP</li>'}
        </ul>
        ${mudam.length > 0 ? `<p class="dialogo-texto sutil">${
          mudam.slice(0, 4).map((i) => `${esc(String(i.x_prod_original).slice(0, 34))} · ${esc(i.cfop_novo || '—')} → ${esc(cfop)}`).join('<br>')
        }${mudam.length > 4 ? `<br>e mais ${mudam.length - 4}…` : ''}</p>` : ''}`,
    });
    if (!ok) return;
  }

  if (alvos.length === 0) return alerta('Nenhum item na tela para aplicar.');

  // Uma requisicao por fatia de 200 (nao uma por item): antes a tela mandava os itens
  // em fila, sem aviso, e uma falha no meio parava o resto calada (audio de 23/09).
  const notaId = estado.notaAberta.nota.id;
  const FATIA = 200;
  let feitos = 0;
  mostrarEspera(`Aplicando ${cfop} em ${alvos.length} item(ns)…`);
  try {
    for (let k = 0; k < alvos.length; k += FATIA) {
      const fatia = alvos.slice(k, k + FATIA);
      await api(`/api/notas/${notaId}/aplicar-cfop`, {
        method: 'POST',
        body: JSON.stringify({ cfop, itens: fatia.map((i) => i.id), escopo }),
      });
      feitos += fatia.length;
      if (feitos < alvos.length) mostrarEspera(`Aplicando ${cfop}… ${feitos} de ${alvos.length}`);
    }
    avisarSalvo(`${cfop} aplicado em ${alvos.length} item(ns)`);
  } catch (e) {
    alerta(`Parou no meio: ${feitos} de ${alvos.length} item(ns) ficaram com ${cfop}. ` +
      `Nada se perdeu — clique de novo para terminar. (${e.message})`);
  } finally {
    esconderEspera();
    await recarregarNota().catch(() => {});
  }
}

// ------------------------------------------------------------------ extensão na nota toda

/**
 * 01/12. Mateus: "sabe o cfop que dá pra colocar pra todos? quero o mesmo tipo de
 * seleção para isso". Taís: "quando eu colocar o final 001 no primeiro, ele já coloque
 * 001 pra todos os outros produtos daquela nota" e "que eu escolhesse que essa empresa
 * é sempre à vista e que aí ele já me sugira à vista".
 *
 * "À vista" e "a prazo" levam cada item para o par da sua extensão (1102.002 → 1102.001,
 * 1556.008 → 1556.007); "final 001" põe a 001 em todo item cujo CFOP tem a 001.
 */
function atualizarBarraExtensao(n) {
  const g = $('#grupo-extensao');
  if (!g) return;
  const mostra = !!n && comComplemento(n);
  g.classList.toggle('hidden', !mostra);
  if (!mostra) return;
  const travada = !!n.nota.cancelada_em || Number(n.nota.estorno) === 1;
  const fe = $('#forma-empresa');
  fe.value = n.formaPagamento ?? '';
  const sel = $('#bulk-compl');
  const antes = sel.value;
  const cfops = new Set((n.itens ?? []).map((i) => String(i.cfop_novo ?? '').trim()));
  const finais = [...new Set(n.naturezas.filter((o) => cfops.has(o.cfop)).map((o) => o.complemento))].sort();
  sel.innerHTML = '<option value="">aplicar extensão…</option>'
    + '<option value="vista">à vista (cada CFOP no seu par)</option>'
    + '<option value="prazo">a prazo (cada CFOP no seu par)</option>'
    + finais.map((f) => `<option value="${esc(f)}">final ${esc(f)}</option>`).join('');
  if ([...sel.options].some((o) => o.value === antes)) sel.value = antes;
  sel.disabled = travada;
  $('#btn-bulk-compl').disabled = travada;
}

$('#btn-bulk-compl').addEventListener('click', async () => {
  await esperarSalvamentos();
  if (algumNaoSalvo()) return;
  const n = estado.notaAberta;
  if (!n) return;
  const alvo = $('#bulk-compl').value;
  if (!alvo) return alerta('Escolha a extensão na lista antes de aplicar.');
  const itens = itensVisiveis().map((i) => i.id);
  if (itens.length === 0) return alerta('Nenhum item na tela para aplicar.');
  const nome = alvo === 'vista' ? 'à vista' : alvo === 'prazo' ? 'a prazo' : `final ${alvo}`;
  mostrarEspera(`Aplicando ${nome} em ${itens.length} item(ns)…`);
  try {
    const r = await api(`/api/notas/${n.nota.id}/aplicar-complemento`, {
      method: 'POST', body: JSON.stringify({ alvo, itens }),
    });
    avisarSalvo(r.aplicados ? `${nome} aplicado em ${r.aplicados} item(ns)` : `todos já estavam ${nome}`);
    if (r.pulados.length) {
      alerta(`${r.pulados.length} item(ns) ficaram como estavam: `
        + r.pulados.slice(0, 6).map((p) => `${p.produto.slice(0, 40)} (${p.motivo})`).join('; ')
        + (r.pulados.length > 6 ? `; e mais ${r.pulados.length - 6}.` : '.'));
    }
  } catch (e) {
    alerta('Não apliquei a extensão: ' + e.message);
  } finally {
    esconderEspera();
    await recarregarNota().catch(() => {});
  }
});

$('#forma-empresa').addEventListener('change', async (ev) => {
  const n = estado.notaAberta;
  if (!n) return;
  const forma = ev.target.value || null;
  const ok = await confirmar({
    titulo: 'À vista ou a prazo desta empresa',
    ok: 'Salvar',
    corpo: `
      <p class="dialogo-texto">${forma
        ? `Esta empresa passa a ser <b>sempre ${forma === 'vista' ? 'à vista' : 'a prazo'}</b>: em todas as notas dela a extensão sugerida vem ${forma === 'vista' ? 'à vista' : 'a prazo'}.`
        : 'Esta empresa deixa de ter forma fixa. As extensões sugeridas ficam como estão.'}</p>
      <ul class="dialogo-lista">
        <li>O que já foi escolhido em cada item não muda</li>
        <li>CFOP sem à vista e a prazo (bonificação, outras entradas) fica como está</li>
      </ul>`,
  });
  if (!ok) { ev.target.value = n.formaPagamento ?? ''; return; }
  mostrarEspera('Salvando…');
  try {
    const r = await api(`/api/empresas/${n.nota.empresa_id}/forma-pagamento`, {
      method: 'PUT', body: JSON.stringify({ forma }),
    });
    avisarSalvo(forma ? `empresa sempre ${forma === 'vista' ? 'à vista' : 'a prazo'}${r.trocados ? ` · ${r.trocados} CFOP(s) trocados` : ''}` : 'empresa sem forma fixa');
  } catch (e) {
    alerta('Não salvei: ' + e.message);
  } finally {
    esconderEspera();
    await recarregarNota().catch(() => {});
  }
});

// ------------------------------------------------------------------ procurar

/**
 * Achar o que foi tratado errado (audios da Taís, 23/09): "só sei que o produto é
 * energético, não sei a nota". Procura em todas as notas da empresa; "Últimas
 * alterações" mostra o que mudou por último, pela trilha. Os dois abrem a nota já na
 * linha do produto.
 */
function situacaoDoItem(it) {
  if (it.cancelada_em) return '<span class="tag dan">nota cancelada</span>';
  return it.revisado
    ? `<span class="tag ok">✓ conferido</span>${it.revisado_por_nome ? `<span class="porque">${esc(it.revisado_por_nome)} · ${esc(dataCurta(it.revisado_em))}</span>` : ''}`
    : '<span class="tag warn">a revisar</span>';
}

function tabelaDeItensAchados(itens, titulo) {
  if (!itens.length) return `<div class="vazio">${titulo} — nada encontrado.</div>`;
  return `<div class="rel-notas-caixa"><div class="rel-notas-topo"><b>${titulo}</b>
      <button class="btn sm sutil" type="button" data-fechar-busca>fechar</button></div>
    <div class="scroll"><table><thead><tr><th>Emissão</th><th>Nota</th><th>Fornecedor</th><th>Produto</th>
      <th>CFOP saída → entrada</th><th class="num">Valor</th><th>Situação</th><th></th></tr></thead>
    <tbody>${itens.map((it) => `<tr>
      <td class="tiny">${esc(dataCurta(it.dh_emi))}</td>
      <td class="mono">${esc(it.numero)}</td>
      <td>${esc(it.emit_nome ?? it.emit_cnpj)}<span class="porque">${esc(it.emit_cnpj ?? '')}</span></td>
      <td>${esc(it.x_prod_novo || it.x_prod_original)}${it.x_prod_novo && it.x_prod_novo !== it.x_prod_original
        ? `<span class="porque">na nota: ${esc(it.x_prod_original)}</span>` : ''}<span class="porque">cód. ${esc(it.c_prod ?? '—')} · item ${it.n_item}</span></td>
      <td class="mono">${esc(it.cfop_original ?? '—')} → <b>${esc(it.cfop_novo || '—')}</b></td>
      <td class="num">${moeda(it.valor_total)}</td>
      <td>${situacaoDoItem(it)}</td>
      <td><button class="btn sm" type="button" data-abrir-item="${esc(it.nota_id)}" data-item="${esc(it.item_id)}">Abrir →</button></td>
    </tr>`).join('')}</tbody></table></div></div>`;
}

$('#form-busca-itens')?.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const q = $('#busca-itens').value.trim();
  const caixa = $('#resultado-busca');
  if (q.length < 2) return alerta('Digite pelo menos 2 letras do produto (ou o código, o NCM, o número da nota).');
  if (!estado.empresaId) return;
  caixa.classList.remove('hidden');
  caixa.innerHTML = '<div class="vazio">procurando…</div>';
  try {
    const r = await api(`/api/empresas/${estado.empresaId}/busca-itens?q=${encodeURIComponent(q)}`);
    const mais = r.itens.length >= r.limite ? ` (mostrando os ${r.limite} mais recentes — refine a busca)` : '';
    const empresa = estado.empresas.find((e) => e.id === estado.empresaId)?.razao_social ?? 'esta empresa';
    if (r.itens.length === 0) {
      // Vazio nao pode ser silencio: diz onde procurou e, se achou em outra empresa, onde.
      caixa.innerHTML = `<div class="vazio"><b>Nada com “${esc(q)}” em ${esc(empresa)}.</b>
        ${(r.outras ?? []).length
          ? `<div style="margin-top:8px">Encontrei em: ${r.outras.map((o) =>
              `<button class="btn sm" type="button" data-busca-empresa="${esc(o.empresaId)}">${esc(o.razaoSocial)} (${o.itens})</button>`).join(' ')}</div>`
          : '<div class="tiny" style="margin-top:6px">Dica: digite só um pedaço (ex.: “energ”), o fornecedor ou o valor.</div>'}</div>`;
      return;
    }
    caixa.innerHTML = tabelaDeItensAchados(r.itens, `${r.itens.length} item(ns) com “${esc(q)}” em ${esc(empresa)}${mais}`);
  } catch (e) {
    caixa.innerHTML = `<div class="vazio">Não consegui procurar: ${esc(e.message)}</div>`;
  }
});

$('#btn-ultimas')?.addEventListener('click', async () => {
  const caixa = $('#resultado-busca');
  if (!estado.empresaId) return;
  caixa.classList.remove('hidden');
  caixa.innerHTML = '<div class="vazio">carregando…</div>';
  try {
    const r = await api(`/api/empresas/${estado.empresaId}/ultimas-alteracoes?limite=50`);
    if (!r.alteracoes.length) { caixa.innerHTML = '<div class="vazio">Nenhuma alteração ainda nesta empresa.</div>'; return; }
    caixa.innerHTML = `<div class="rel-notas-caixa"><div class="rel-notas-topo"><b>Últimas ${r.alteracoes.length} alterações nos itens desta empresa</b>
        <span class="tiny">mais recente primeiro</span>
        <button class="btn sm sutil" type="button" data-fechar-busca>fechar</button></div>
      <div class="scroll"><table><thead><tr><th>Quando</th><th>Quem</th><th>Nota</th><th>Produto</th><th>O que mudou</th><th></th></tr></thead>
      <tbody>${r.alteracoes.map((a) => `<tr>
        <td class="tiny">${esc(dataCurta(a.quando))} ${esc(String(a.quando ?? '').slice(11, 16))}</td>
        <td class="tiny">${esc(a.usuario_email ?? '—')}</td>
        <td class="mono">${esc(a.numero)}<span class="porque">${esc(a.emit_nome ?? '')}</span></td>
        <td>${esc(a.x_prod_novo || a.x_prod_original)}<span class="porque">cód. ${esc(a.c_prod ?? '—')} · item ${a.n_item}</span></td>
        <td>${esc(ROTULO_CAMPO[a.campo] ?? a.campo)}: ${a.valor_antes ? `<s>${esc(a.valor_antes)}</s> → ` : ''}<b>${esc(a.valor_depois ?? '—')}</b></td>
        <td><button class="btn sm" type="button" data-abrir-item="${esc(a.nota_id)}" data-item="${esc(a.item_id)}">Abrir →</button></td>
      </tr>`).join('')}</tbody></table></div></div>`;
  } catch (e) {
    caixa.innerHTML = `<div class="vazio">Não consegui listar: ${esc(e.message)}</div>`;
  }
});

document.addEventListener('click', async (ev) => {
  const outra = ev.target.closest('[data-busca-empresa]');
  if (outra) {
    // Troca a empresa lá em cima e refaz a mesma busca nela.
    $('#sel-empresa').value = outra.dataset.buscaEmpresa;
    await trocarEmpresa(outra.dataset.buscaEmpresa);
    return $('#form-busca-itens').requestSubmit();
  }
  const ab = ev.target.closest('[data-abrir-item]');
  if (ab) return abrirNota(ab.dataset.abrirItem, ab.dataset.item);
  if (ev.target.closest('[data-fechar-busca]')) {
    const caixa = ev.target.closest('#resultado-busca, tr.rel-notas');
    if (caixa?.id === 'resultado-busca') { caixa.classList.add('hidden'); caixa.innerHTML = ''; }
    else if (caixa) { caixa.previousElementSibling?.querySelector('.seta') && (caixa.previousElementSibling.querySelector('.seta').textContent = '▸'); caixa.remove(); }
  }
});

// ------------------------------------------------------------------ espera

/**
 * "Aguarde" que ocupa a tela enquanto uma acao em lote roda: gira, diz o que esta
 * fazendo e impede clique duplo. Pedido de 23/09 ("animacao de carregando ate que
 * finalize"). Quem prefere menos movimento ve so o texto.
 */
function mostrarEspera(texto, opcoes = {}) {
  let el = $('#espera');
  if (!el) {
    el = document.createElement('div');
    el.id = 'espera';
    el.className = 'espera';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    el.innerHTML = '<div class="espera-caixa"><span class="espera-roda" aria-hidden="true"></span><span class="espera-texto"></span>'
      + '<button type="button" class="btn sm espera-parar hidden"></button></div>';
    document.body.appendChild(el);
    el.querySelector('.espera-parar').addEventListener('click', (ev) => {
      const b = ev.currentTarget;
      b.disabled = true;
      b.textContent = 'parando depois deste lote…';
      b._aoParar?.();
    });
  }
  el.querySelector('.espera-texto').textContent = texto;
  // Botão opcional de parar (01/10, busca na SEF): só aparece para quem passar `parar`.
  const parar = el.querySelector('.espera-parar');
  if ('parar' in opcoes) {
    parar.classList.toggle('hidden', !opcoes.parar);
    if (opcoes.parar && parar._aoParar !== opcoes.parar) {
      parar._aoParar = opcoes.parar;
      parar.disabled = false;
      parar.textContent = opcoes.rotuloParar || 'Parar';
    }
  }
  el.classList.remove('hidden');
}

function esconderEspera() {
  const el = $('#espera');
  if (!el) return;
  el.classList.add('hidden');
  const parar = el.querySelector('.espera-parar');
  parar.classList.add('hidden');
  parar._aoParar = null;
}

// ------------------------------------------------------------------ nota cancelada

$('#btn-cancelada')?.addEventListener('click', async () => {
  const n = estado.notaAberta;
  if (!n) return;
  const cancelar = !n.nota.cancelada_em;
  const ok = await confirmar({
    titulo: cancelar ? 'Marcar nota como cancelada' : 'Desfazer cancelamento',
    ok: cancelar ? 'Marcar como cancelada' : 'Desfazer',
    perigo: cancelar,
    corpo: cancelar
      ? `<p class="dialogo-texto">A NF <b>${esc(n.nota.numero)}</b> continua na lista, com a chave, mas passa a valer <b>zero</b>:</p>
         <ul class="dialogo-lista"><li>sai da soma de "Notas recebidas" e dos relatórios</li>
         <li>não entra no XML corrigido</li><li>fica registrado quem marcou — e dá para desfazer</li></ul>`
      : `<p class="dialogo-texto">A NF <b>${esc(n.nota.numero)}</b> volta a contar nas somas e nos relatórios.</p>`,
  });
  if (!ok) return;
  try {
    await api(`/api/notas/${n.nota.id}/cancelada`, { method: 'POST', body: JSON.stringify({ cancelada: cancelar }) });
    avisarSalvo(cancelar ? 'Nota marcada como cancelada' : 'Cancelamento desfeito');
    await recarregarNota();
    await carregarNotas();
  } catch (e) {
    alerta(e.message);
  }
});

// ------------------------------------------------------------------ ambiente 3

// ------------------------------------------------------------------ XML corrigido
//
// A pagina era um beco: pelo menu ela abria vazia ("Selecione uma nota") e nao
// oferecia jeito nenhum de escolher a nota dali; a "previa" era um resumo montado
// na tela, nao o arquivo; e nao havia exportacao em lote - com 77 notas numa
// competencia, baixar uma a uma nao e entrega. Agora:
//   - abre SEMPRE preenchida, com as notas da competencia e a situacao de cada uma;
//   - "Ver" mostra o XML corrigido DE VERDADE (o mesmo que sera baixado), com o que mudou;
//   - um .zip com todas as notas 100% conferidas. Nota com item nao conferido fica
//     de fora de proposito: palpite do sistema nao entra no Questor como decisao.

const xc = { competencia: '', filtro: 'todas', notas: [], notaId: null, envios: {}, enviando: false, marcadas: new Set(), fila: new Set(), falhou: {} };

// 02/12 (Taís: "tem como aparecer ali que a nota tá cancelada?"): nota cancelada ou de
// estorno não vai ao XML corrigido nem ao Questor, e a lista diz isso em vez de "pronta".
const situacaoXc = (n) =>
  n.cancelada_em ? { k: 'cancelada', txt: 'nota cancelada — não vai ao Questor', cls: 'selo-bloqueado', ic: '⊘' }
  : Number(n.estorno) === 1 ? { k: 'cancelada', txt: 'estorno — lançar nas saídas, não vai ao Questor', cls: 'selo-bloqueado', ic: '↩' }
  : n.itens_sem_cfop > 0 ? { k: 'bloqueada', txt: `▲ ${n.itens_sem_cfop} item(ns) sem CFOP`, cls: 'selo-bloqueado', ic: '▲' }
  : n.itens_revisados >= n.total_itens && n.total_itens > 0 ? { k: 'pronta', txt: 'pronta para exportar', cls: 'selo-conferido', ic: '✓' }
  : { k: 'pendente', txt: `${n.itens_revisados} de ${n.total_itens} itens conferidos`, cls: 'selo-conferir', ic: '●' };

async function abrirXmlCorrigido() {
  if (!estado.empresaId) return;
  if (estado.competencias.length === 0) await carregarCompetencias();
  const comps = estado.competencias.map((c) => c.competencia);
  // Se ha nota aberta no Tratamento, a pagina abre na competencia dela e ja mostra o XML dela.
  const daNota = estado.notaAberta?.nota?.competencia;
  if (daNota && comps.includes(daNota)) xc.competencia = daNota;
  else xc.competencia = mesDoTopo(comps, xc.competencia, comps[0] ?? '');
  const sel = $('#xc-competencia');
  sel.innerHTML = comps.length
    ? comps.map((c) => `<option value="${c}">${MESES[Number(c.slice(5)) - 1] ?? c.slice(5)} de ${c.slice(0, 4)}</option>`).join('')
    : '<option value="">nenhuma nota importada</option>';
  sel.value = xc.competencia;
  await carregarListaXc();
  if (estado.notaAberta && xc.notas.some((n) => n.id === estado.notaAberta.nota.id)) {
    await verXmlCorrigido(estado.notaAberta.nota.id);
  } else {
    $('#xc-detalhe').classList.add('hidden');
    xc.notaId = null;
  }
}

async function carregarListaXc() {
  const corpo = $('#tbl-xc tbody');
  if (!xc.competencia) {
    xc.notas = [];
    corpo.innerHTML = '<tr><td colspan="7" class="vazio">Importe notas desta empresa para gerar XML corrigido.</td></tr>';
    $('#xc-resumo').textContent = '';
    return;
  }
  corpo.innerHTML = '<tr><td colspan="7" class="vazio">carregando…</td></tr>';
  try {
    xc.notas = await api(`/api/empresas/${estado.empresaId}/notas?competencia=${xc.competencia}`);
  } catch (e) {
    corpo.innerHTML = `<tr><td colspan="7" class="vazio">Não consegui listar as notas: ${esc(e.message)}</td></tr>`;
    return;
  }
  xc.marcadas = new Set();
  xc.fila = new Set();
  xc.falhou = {};
  xc.envios = {};
  if (pode('questor.enviar')) {
    try {
      const lista = await api(`/api/empresas/${estado.empresaId}/questor/envios?competencia=${xc.competencia}`);
      xc.envios = Object.fromEntries(lista.map((e) => [e.nota_id, e]));
    } catch { /* sem a marca de enviada; o botão continua */ }
  }
  renderListaXc();
}

function renderListaXc() {
  const corpo = $('#tbl-xc tbody');
  const com = xc.notas.map((n) => ({ n, s: situacaoXc(n) }));
  const prontas = com.filter((x) => x.s.k === 'pronta').length;
  $('#xc-resumo').textContent =
    `${prontas} de ${xc.notas.length} nota(s) prontas para exportar — entram no .zip só as que têm todos os itens conferidos.`;
  $('#xc-baixar-zip').disabled = prontas === 0;
  const btnQ = $('#xc-enviar-questor');
  const podeQ = pode('questor.enviar');
  btnQ.classList.toggle('hidden', !podeQ);
  const marcadas = notasMarcadasXc();
  btnQ.textContent = marcadas.length ? `⇪ Enviar ${marcadas.length} marcada(s) ao Questor` : '⇪ Enviar conferidas ao Questor';
  btnQ.disabled = xc.enviando || (marcadas.length === 0 && paraOQuestor().length === 0);
  const todas = $('#xc-marcar-todas');
  const elegiveis = com.filter((x) => x.s.k === 'pronta');
  todas.classList.toggle('hidden', !podeQ || elegiveis.length === 0);
  todas.checked = elegiveis.length > 0 && marcadas.length === elegiveis.length;
  todas.indeterminate = marcadas.length > 0 && marcadas.length < elegiveis.length;
  if (podeQ && elegiveis.length > 0 && marcadas.length === 0 && paraOQuestor().length === 0) {
    $('#xc-resumo').textContent += ' As prontas já foram ao Questor: para mandar de novo, marque na caixinha.';
  }

  const lista = com.filter((x) => xc.filtro === 'todas' || (xc.filtro === 'prontas' ? x.s.k === 'pronta' : x.s.k === 'pendente' || x.s.k === 'bloqueada'));
  if (lista.length === 0) {
    corpo.innerHTML = `<tr><td colspan="7" class="vazio">${
      xc.filtro === 'prontas' ? 'Nenhuma nota com todos os itens conferidos ainda.' : 'Nenhuma nota pendente neste mês.'}
      <button class="btn sm" id="xc-ver-todas">Ver todas as ${xc.notas.length} notas</button></td></tr>`;
    $('#xc-ver-todas')?.addEventListener('click', () => definirFiltroXc('todas'));
    return;
  }
  corpo.innerHTML = lista.map(({ n, s }) => `<tr class="${n.id === xc.notaId ? 'nota-andando' : ''}">
    <td class="col-marca">${podeQ && s.k === 'pronta'
      ? `<input type="checkbox" data-xc-marca="${esc(n.id)}"${xc.marcadas.has(n.id) ? ' checked' : ''} title="Marcar para mandar ao Questor${xc.envios[n.id]?.situacao === 'enviado' ? ' de novo' : ''}">` : ''}</td>
    <td class="tiny">${esc(dataCurta(n.dh_emi))}</td>
    <td class="mono">${esc(n.numero ?? '—')}</td>
    <td>${esc(n.emit_nome ?? n.emit_cnpj)}</td>
    <td class="num">${n.total_itens}</td>
    <td><span class="selo ${s.cls}"><span class="ic">${s.ic}</span>${esc(s.txt)}</span>${seloEnvioXc(n.id)}</td>
    <td style="text-align:right;white-space:nowrap">
      <button class="btn sm" data-xc-ver="${n.id}">Ver XML</button>
      ${s.k === 'pendente' || s.k === 'bloqueada' ? `<button class="btn sm sutil" data-xc-tratar="${n.id}">Tratar →</button>` : ''}
    </td></tr>`).join('');
}

function definirFiltroXc(f) {
  xc.filtro = f;
  $$('#xc-filtro button').forEach((b) => b.classList.toggle('on', b.dataset.xc === f));
  renderListaXc();
}

async function verXmlCorrigido(notaId) {
  xc.notaId = notaId;
  renderListaXc();
  const det = $('#xc-detalhe');
  det.classList.remove('hidden');
  const pre = $('#previa-xml');
  pre.textContent = 'gerando o XML corrigido…';
  let r;
  try {
    r = await api(`/api/notas/${notaId}/xml-corrigido/previa`);
  } catch (e) {
    pre.textContent = 'Não consegui gerar o XML corrigido: ' + e.message;
    return;
  }
  $('#xc-titulo').textContent = `Validações — NF ${r.numero}`;
  $('#lista-validacoes').innerHTML =
    linhaCheck(r.semCfop === 0, r.semCfop === 0 ? 'Todos os itens têm CFOP de entrada' : `${r.semCfop} item(ns) sem CFOP de entrada — exportação bloqueada`) +
    linhaCheck(r.conferidos === r.itens, `${r.conferidos} de ${r.itens} itens conferidos${r.conferidos < r.itens ? ' — só entra no .zip com todos conferidos' : ''}`) +
    r.invariantes.map((i) => linhaCheck(i.ok, i.nome + (i.detalhe ? ` (${i.detalhe})` : ''))).join('');

  $('#xc-hint-mudancas').textContent = r.alteracoes.length
    ? `${r.alteracoes.length} alteração(ões) — nada além disto muda no arquivo`
    : 'nenhuma alteração: o corrigido sai idêntico ao original';
  $('#tbl-xc-mudancas tbody').innerHTML = r.alteracoes.length
    ? r.alteracoes.map((a) => `<tr><td class="num tiny">${a.nItem}</td>
        <td>${a.campo === 'CFOP' ? 'CFOP' : 'Descrição'}</td>
        <td class="mono tiny"><s>${esc(a.antes)}</s></td><td class="mono"><b>${esc(a.depois)}</b></td></tr>`).join('')
    : '<tr><td colspan="4" class="vazio">Nenhum CFOP ou descrição foi alterado nesta nota.</td></tr>';

  // O arquivo de verdade, indentado; em destaque so as tags que de fato mudaram.
  let texto = indentarXml(r.xml)
    .replace(/(<(?:X509Certificate|SignatureValue)>)[^<]{80,}(<\/)/g, '$1… (recolhido — está íntegro no arquivo) …$2');
  let html = esc(texto);
  const mudou = new Map();
  for (const a of r.alteracoes) mudou.set(`${a.nItem}|${a.campo}`, a);
  let itemAtual = 0;
  html = html.split('\n').map((l) => {
    const d = l.match(/&lt;det\b[^&]*nItem=&quot;(\d+)&quot;/);
    if (d) itemAtual = Number(d[1]);
    const t = l.match(/^(\s*)&lt;(CFOP|xProd)&gt;(.*)&lt;\/\2&gt;$/);
    const a = t && mudou.get(`${itemAtual}|${t[2]}`);
    return a ? `${t[1]}&lt;${t[2]}&gt;<mark>${t[3]}</mark>&lt;/${t[2]}&gt;   <span class="xml-antes">era: ${esc(a.antes)}</span>` : l;
  }).join('\n');
  pre.innerHTML = html;
  det.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

$('#xc-competencia').addEventListener('change', async (e) => {
  xc.competencia = e.target.value; xc.notaId = null;
  $('#xc-detalhe').classList.add('hidden');
  await carregarListaXc();
});
$$('#xc-filtro button').forEach((b) => b.addEventListener('click', () => definirFiltroXc(b.dataset.xc)));
// 30/11 (Taís e Mateus): manda ao Questor, pelo SYN, as notas 100% conferidas do mês que
// ainda não foram. Uma por vez, com a rota de nota (cada envio fica registrado); nota sem
// complemento padrão para o CFOP é recusada pelo servidor e aparece no resumo.
// 03/12 (Taís: "na segunda vez eu não sei se carregou ou não"): enquanto manda, a nota
// marcada fica clarinha "na fila" e fica verde quando vai, com a vez e a hora do envio.
function seloEnvioXc(id) {
  if (xc.fila.has(id)) return ' <span class="selo selo-fila" title="Esperando a vez de ir ao Questor">◌ na fila</span>';
  if (xc.falhou[id]) return ` <span class="selo selo-bloqueado" title="${esc(xc.falhou[id])}">▲ não foi ao Questor</span>`;
  const e = xc.envios[id];
  if (e?.situacao !== 'enviado') return '';
  const vezes = Number(e.vezes ?? 1);
  const hora = e.criado_em ? new Date(e.criado_em).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
  return ` <span class="selo selo-conferido" title="Enviada ao Questor pelo Alfa Fiscal${vezes > 1 ? ` ${vezes} vezes` : ''}${hora ? `, a última em ${hora}` : ''}">⇪ no Questor${vezes > 1 ? ` · ${vezes}ª vez` : ''}${hora ? ` · ${esc(hora)}` : ''}</span>`;
}

function paraOQuestor() {
  return xc.notas.filter((n) => situacaoXc(n).k === 'pronta' && !n.cancelada_em && Number(n.estorno) !== 1
    && xc.envios[n.id]?.situacao !== 'enviado');
}

// 03/12 (Taís: "às vezes vou precisar mandar o lote todo de novo, às vezes uma nota só,
// às vezes três"): a caixinha escolhe quais vão, mesmo as que já foram. Sem marca, o botão
// manda as conferidas que ainda não foram, como antes.
function notasMarcadasXc() {
  return xc.notas.filter((n) => xc.marcadas.has(n.id) && situacaoXc(n).k === 'pronta');
}

document.addEventListener('change', (ev) => {
  const m = ev.target.closest?.('[data-xc-marca]');
  if (m) {
    if (m.checked) xc.marcadas.add(m.dataset.xcMarca); else xc.marcadas.delete(m.dataset.xcMarca);
    return renderListaXc();
  }
  if (ev.target.id === 'xc-marcar-todas') {
    xc.marcadas = ev.target.checked
      ? new Set(xc.notas.filter((n) => situacaoXc(n).k === 'pronta').map((n) => n.id))
      : new Set();
    renderListaXc();
  }
});

$('#xc-enviar-questor').addEventListener('click', async () => {
  if (!estado.empresaId || !xc.competencia) return alerta('Escolha uma empresa e um mês.');
  const marcadas = notasMarcadasXc();
  const alvo = marcadas.length ? marcadas : paraOQuestor();
  if (alvo.length === 0) return alerta('Não há nota conferida deste mês para mandar ao Questor.');
  const mes = `${MESES[Number(xc.competencia.slice(5)) - 1] ?? xc.competencia.slice(5)} de ${xc.competencia.slice(0, 4)}`;
  const deNovo = alvo.filter((n) => xc.envios[n.id]?.situacao === 'enviado');
  const ok = await confirmar({
    titulo: 'Enviar ao Questor',
    corpo: `<p class="dialogo-texto">Vou mandar <b>${alvo.length}</b> nota(s) 100% conferida(s) de ${esc(mes)} ao Questor, com a natureza completa.</p>
      ${deNovo.length ? `<p class="dialogo-texto"><b>${deNovo.length}</b> delas já foram e vão de novo, com o que foi corrigido.
      Se já estão no Questor, exclua lá antes de importar, para não ficarem em dobro.</p>` : ''}
      <p class="dialogo-texto">Depois a Alfa importa em <b>Arquivos › Questor › Syn › Importar Dados Fiscais</b>.
      Não importe o XML dessas notas no Questor, senão elas entram duas vezes.</p>`,
    ok: 'Enviar',
  });
  if (!ok) return;
  xc.enviando = true;
  $('#xc-enviar-questor').disabled = true;
  let enviadas = 0;
  const recusadas = [];
  xc.fila = new Set(alvo.map((n) => n.id));
  xc.falhou = {};
  for (const [i, n] of alvo.entries()) {
    renderListaXc();
    $('#xc-resumo').textContent = `Enviando ao Questor: ${i + 1} de ${alvo.length}… Espere todas ficarem verdes antes de importar no Questor.`;
    try {
      await api(`/api/notas/${n.id}/questor/enviar`, { method: 'POST' });
      enviadas++;
      const antes = xc.envios[n.id]?.situacao === 'enviado' ? Number(xc.envios[n.id].vezes ?? 1) : 0;
      xc.envios[n.id] = { nota_id: n.id, situacao: 'enviado', criado_em: new Date().toISOString(), vezes: antes + 1 };
    } catch (e) {
      xc.falhou[n.id] = e.message;
      recusadas.push(`NF ${n.numero ?? '—'} (${n.emit_nome ?? n.emit_cnpj}): ${e.message}`);
    }
    xc.fila.delete(n.id);
    await new Promise((r) => setTimeout(r, 1100)); // o SYN aceita 2 chamadas por segundo
  }
  xc.enviando = false;
  const falharam = { ...xc.falhou };
  await carregarListaXc();
  xc.falhou = falharam; // a marca vermelha fica até ela trocar de mês
  renderListaXc();
  const partes = [enviadas === alvo.length
    ? `Pronto: as ${alvo.length} nota(s) foram ao Questor, todas verdes.`
    : `${enviadas} de ${alvo.length} nota(s) enviada(s) ao Questor.`];
  if (recusadas.length) partes.push(`Não foram: ${recusadas.slice(0, 5).join(' · ')}${recusadas.length > 5 ? ` · e mais ${recusadas.length - 5}` : ''}.`);
  if (enviadas) partes.push('Agora é importar no Questor: Arquivos › Questor › Syn › Importar Dados Fiscais.');
  await avisar(partes.join(' '), 'Enviar ao Questor');
});

$('#xc-baixar-zip').addEventListener('click', () => {
  if (!estado.empresaId || !xc.competencia) return alerta('Escolha uma empresa e um mês.');
  baixar(`/api/empresas/${estado.empresaId}/xml-corrigidos.zip?competencia=${xc.competencia}`);
});
document.addEventListener('click', (ev) => {
  const v = ev.target.closest('[data-xc-ver]');
  if (v) return verXmlCorrigido(v.dataset.xcVer);
  const t = ev.target.closest('[data-xc-tratar]');
  if (t) return abrirNota(t.dataset.xcTratar);
});

const linhaCheck = (ok, txt) =>
  `<li><span class="${ok ? 'ok' : 'fail'}">${ok ? '✓' : '✕'}</span> ${esc(txt)}</li>`;

$('#btn-baixar-xml').addEventListener('click', async () => {
  if (!xc.notaId) return alerta('Escolha uma nota na lista.');
  await baixar(`/api/notas/${xc.notaId}/xml-corrigido`);
});

$('#btn-baixar-csv').addEventListener('click', async () => {
  if (!xc.notaId) return alerta('Escolha uma nota na lista.');
  await baixar(`/api/notas/${xc.notaId}/escrituracao.csv`);
});

async function baixar(url) {
  const r = await fetch(url, { credentials: 'same-origin' });
  if (!r.ok) {
    const erro = await r.json().catch(() => ({ erro: 'falhou' }));
    const detalhe = (erro.falhas ?? []).map((f) => `• ${f.nome}${f.detalhe ? ' — ' + f.detalhe : ''}`).join('\n');
    return alerta((erro.erro ?? 'falhou') + (detalhe ? '\n\n' + detalhe : ''));
  }
  const nome = (r.headers.get('Content-Disposition') ?? '').match(/filename="([^"]+)"/)?.[1] ?? 'arquivo';
  const blob = await r.blob();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = nome;
  a.click();
  URL.revokeObjectURL(a.href);
}

// ------------------------------------------------------------------ empresas

$('#emp-sem-segmento')?.addEventListener('change', () => renderEmpresas());

function renderEmpresas() {
  // 17/11, Taís: "tem algum jeito de aparecer para mim qual que falta preencher o segmento?"
  const semSegmento = estado.empresas.filter((e) => !String(e.segmento ?? '').trim());
  const soSem = $('#emp-sem-segmento')?.checked && semSegmento.length > 0;
  const filtro = $('#emp-filtro-segmento');
  if (filtro) {
    filtro.classList.toggle('hidden', semSegmento.length === 0);
    $('#emp-sem-segmento-n').textContent = semSegmento.length;
    if (semSegmento.length === 0) $('#emp-sem-segmento').checked = false;
  }
  $('#tbl-empresas tbody').innerHTML = (soSem ? semSegmento : estado.empresas).map((e) => `<tr>
    <td class="mono">${esc(e.cnpj)}</td>
    <td><button class="link-tabela" data-abrir-empresa="${esc(e.id)}">${esc(e.razao_social)}</button></td>
    <td>${esc(e.uf ?? '—')}</td>
    <td><span class="tag info">${esc(e.perfil)}</span></td>
    <td class="tiny">${String(e.segmento ?? '').trim() ? esc(e.segmento) : '<span class="tag-aviso-regime">⚠ sem segmento</span>'}</td>
    <td class="tiny">${e.regime ? esc(nomeRegime(e.regime)) : '<span class="tag-aviso-regime">⚠ não informado</span>'}</td>
    <td class="mono tiny">${esc(e.cnae_principal ?? '—')}</td>
    <td class="acoes">
      ${pode('empresas.editar')
        ? `<button class="btn sm" data-abrir-empresa="${esc(e.id)}">Abrir</button>` : ''}
      ${pode('empresas.apagar')
        ? `<button class="btn sm perigo" data-apagar-empresa="${esc(e.id)}">Apagar</button>` : ''}
    </td>
  </tr>`).join('') || '<tr><td colspan="8" class="vazio">Nenhuma empresa cadastrada.</td></tr>';

  $$('#tbl-empresas button[data-apagar-empresa]').forEach((b) =>
    b.addEventListener('click', () => apagarEmpresa(b.dataset.apagarEmpresa)));

  $$('#tbl-empresas button[data-abrir-empresa]').forEach((b) =>
    b.addEventListener('click', () =>
      formularioEmpresa(estado.empresas.find((x) => x.id === b.dataset.abrirEmpresa))));
}

/**
 * Apagar empresa leva junto notas, itens, XMLs, regras e fornecedores dela.
 * Por isso pede o CNPJ digitado: é a diferença entre um clique errado e uma
 * decisão. O servidor confere de novo — a tela não é a guarda.
 */
function apagarEmpresa(id) {
  const e = estado.empresas.find((x) => x.id === id);
  abrirModal('Apagar cliente', `
    <p>Apagar <b>${esc(e?.razao_social ?? '')}</b> e <b>tudo</b> que pertence a ele:
      notas, itens, XMLs arquivados, regras aprendidas e fornecedores.</p>
    <p class="porque">Não dá para desfazer. Se a intenção é só parar de usar,
      desative o cliente em vez de apagar.</p>
    <label class="fl" style="margin-top:11px">Digite o CNPJ para confirmar</label>
    <input type="text" id="apagar-cnpj" placeholder="${esc(e?.cnpj ?? '')}" style="width:100%">
  `, async () => {
    const digitado = ($('#apagar-cnpj').value || '').replace(/\D/g, '');
    if (digitado !== (e?.cnpj ?? '')) throw new Error('o CNPJ digitado não confere');
    await api(`/api/empresas/${id}?confirmar=${digitado}`, { method: 'DELETE' });
    avisarSalvo('Cliente apagado');
    await carregarEmpresas();
    atualizarPendencias();
  });
  $('#modal-ok').textContent = 'Apagar';
  $('#modal-ok').classList.add('perigo');
}

$('#btn-nova-empresa').addEventListener('click', () => formularioEmpresa(null));

/**
 * Cadastro de cliente — o mesmo formulário para criar e para corrigir.
 *
 * Faltava a parte de corrigir: a tela listava o cliente e só deixava apagar.
 * Quem errasse o perfil fiscal no cadastro tinha que apagar a empresa inteira,
 * com notas e regras junto, para cadastrar de novo. E as permissões
 * `empresas.editar` e `empresas.desativar` existiam sem caminho na tela.
 */
/* Regime tributário da empresa (reunião 25/09): as regras de zerar e a
   antecipação dependem dele. */
// Simples dividido em três (29/09, pedido da Taís): integral, híbrido e por fora.
// 'simples' sem classificação é de cadastro antigo: continua aparecendo até alguém escolher.
const REGIMES = [['', 'não informado'],
  ['simples_integral', 'Simples Integral', 'Simples Nacional'], ['simples_hibrido', 'Simples Híbrido', 'Simples Nacional'],
  ['simples_fora', 'Simples por Fora', 'Simples Nacional'],
  ['presumido', 'Lucro Presumido'], ['real', 'Lucro Real']];
const REGIME_ANTIGO = ['simples', 'Simples Nacional (falta classificar)'];
const nomeRegime = (v) => ((v === 'simples' ? REGIME_ANTIGO : REGIMES.find(([k]) => k === (v ?? ''))) ?? REGIMES[0])[1];
function opcoesRegime(atual) {
  const op = ([v, r]) => `<option value="${v}" ${(atual ?? '') === v ? 'selected' : ''}>${r}</option>`;
  return [
    op(REGIMES[0]),
    atual === 'simples' ? op(REGIME_ANTIGO) : '',
    `<optgroup label="Simples Nacional">${REGIMES.filter((x) => x[2]).map(op).join('')}</optgroup>`,
    ...REGIMES.filter((x) => x[0] && !x[2]).map(op),
  ].join('');
}

// Responsáveis: na empresa nova, quem cadastra já vem marcado; nas outras, o que está gravado.
let responsaveisOriginais = null;
async function carregarResponsaveis(empresaId) {
  const caixa = $('#e-responsaveis');
  if (!caixa) return;
  let r;
  try {
    r = empresaId
      ? await api(`/api/empresas/${empresaId}/responsaveis`)
      // 22/10 (reunião de 15/10): empresa nova já vem com todo mundo marcado; o servidor já libera para todos.
      : { usuarios: (await api('/api/usuarios')).map((u) => ({ ...u, vinculado: true, todas: false })) };
  } catch (e) {
    caixa.innerHTML = `<span class="tiny">não consegui carregar: ${esc(e.message)}</span>`;
    return;
  }
  const podeMexer = pode('usuarios.editar');
  const lista = r.usuarios.filter((u) => u.ativo && !u.pendente);
  responsaveisOriginais = new Set(lista.filter((u) => u.vinculado).map((u) => u.id));
  caixa.innerHTML = lista.map((u) => `<label class="resp-item${u.todas ? ' todas' : ''}">
      <input type="checkbox" data-resp="${esc(u.id)}" ${u.vinculado || u.todas ? 'checked' : ''} ${u.todas || !podeMexer ? 'disabled' : ''}>
      <span>${esc(u.nome)} <span class="tiny">${esc(u.email)}${u.todas ? ' · vê todos os clientes' : ''}</span></span>
    </label>`).join('') || '<span class="tiny">Nenhum usuário ativo.</span>';
}

async function salvarResponsaveis(empresaId) {
  if (!empresaId || !$('#e-responsaveis') || !pode('usuarios.editar') || !responsaveisOriginais) return;
  const marcados = $$('#e-responsaveis input[data-resp]:not(:disabled)').filter((i) => i.checked).map((i) => i.dataset.resp);
  const iguais = marcados.length === responsaveisOriginais.size && marcados.every((id) => responsaveisOriginais.has(id));
  if (iguais) return;
  await api(`/api/empresas/${empresaId}/responsaveis`, { method: 'PUT', body: JSON.stringify({ usuarios: marcados }) });
}

function formularioEmpresa(empresa) {
  const novo = !empresa;
  abrirModal(novo ? 'Nova empresa' : `Cliente: ${empresa.razao_social}`, `
    <div class="rowflex">
      <div style="flex:1"><label class="fl">CNPJ</label>
        <input type="text" id="e-cnpj" style="width:100%" value="${esc(empresa?.cnpj ?? '')}"
               ${novo ? '' : 'disabled title="O CNPJ identifica o cliente e as notas dele — não muda"'}></div>
      <div style="width:80px"><label class="fl">UF</label>
        <input type="text" id="e-uf" maxlength="2" style="width:100%" value="${esc(empresa?.uf ?? '')}"></div>
    </div>
    <div style="margin-top:11px"><label class="fl">Razão social</label>
      <input type="text" id="e-razao" style="width:100%" value="${esc(empresa?.razao_social ?? '')}"></div>
    <div style="margin-top:11px"><label class="fl">CNAE principal</label>
      <input type="text" id="e-cnae" placeholder="47.11-3/02" style="width:100%"
             value="${esc(empresa?.cnae_principal ?? '')}"></div>
    <div id="e-sugestao" class="aviso hidden"></div>
    <div style="margin-top:11px"><label class="fl">Perfil fiscal</label>
      <select id="e-perfil" style="width:100%">
        ${[['revenda', 'Comércio — revenda'],
           ['industrializacao', 'Indústria — insumo'],
           ['uso_consumo', 'Uso e consumo / serviços']]
          .map(([v, r]) => `<option value="${v}" ${empresa?.perfil === v ? 'selected' : ''}>${r}</option>`)
          .join('')}
      </select></div>
    <p class="tiny" style="margin-top:10px">O perfil define o CFOP sugerido enquanto o produto
      não tem padrão próprio. A partir da primeira nota tratada, o aprendizado passa por cima disso.</p>
    <div style="margin-top:11px"><label class="fl">Regime tributário</label>
      <select id="e-regime" style="width:100%">
        ${opcoesRegime(empresa?.regime)}
      </select></div>
    <div style="margin-top:11px"><label class="fl">Segmento</label>
      <input type="text" id="e-segmento" list="lista-segmentos" maxlength="60" style="width:100%" autocomplete="off"
             placeholder="ex.: Restaurante, Imobiliária, Indústria" value="${esc(empresa?.segmento ?? '')}"></div>
    <p class="tiny" style="margin-top:4px">Serve para as regras por segmento (Regras de impostos › Regras por segmento):
      a linha avisa quando o CFOP não combina com o tipo de empresa.</p>
    ${pode('usuarios.visualizar') ? `<div style="margin-top:13px"><label class="fl">Responsáveis por esta empresa</label>
      <div id="e-responsaveis" class="resp-lista"><span class="tiny">carregando…</span></div>
      <p class="tiny" style="margin-top:4px">Pode marcar mais de uma pessoa. Quem vê todos os clientes aparece marcado de qualquer jeito.</p></div>` : ''}
  `, async () => {
    const cnpj = $('#e-cnpj').value.replace(/\D/g, '');
    if (novo && cnpj.length !== 14) throw new Error('CNPJ precisa ter 14 dígitos');
    if ($('#e-razao').value.trim().length < 2) throw new Error('informe a razão social');

    if (novo) {
      await api('/api/empresas', {
        method: 'POST',
        body: JSON.stringify({
          cnpj,
          razaoSocial: $('#e-razao').value.trim(),
          uf: $('#e-uf').value.toUpperCase() || null,
          perfil: $('#e-perfil').value,
          regime: $('#e-regime').value || null,
          cnaePrincipal: $('#e-cnae').value.trim() || null,
          segmento: $('#e-segmento').value.trim() || null,
          liberarParaTodos: true,
        }),
      }).then(async (r) => {
        await salvarResponsaveis(r.id);
        // 04/11: a busca no SAT já liga no cadastro, daqui para frente.
        if (r.buscaAutomaticaDesde) avisarSalvo(`Cliente cadastrado · busca no SAT ligada a partir de ${r.buscaAutomaticaDesde.split('-').reverse().join('/')}`);
      });
    } else {
      // O CNPJ fica de fora de propósito: ele é a identidade do cliente e das
      // notas dele. Trocar o CNPJ é outro cliente, não uma correção.
      await api(`/api/empresas/${empresa.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          razao_social: $('#e-razao').value.trim(),
          uf: $('#e-uf').value.toUpperCase() || null,
          perfil: $('#e-perfil').value,
          regime: $('#e-regime').value || null,
          cnae_principal: $('#e-cnae').value.trim() || null,
          segmento: $('#e-segmento').value.trim() || null,
        }),
      });
      await salvarResponsaveis(empresa.id);
      avisarSalvo('Cliente atualizado');
    }
    await carregarEmpresas();
  });

  carregarResponsaveis(empresa?.id ?? null);
  preencherListaSegmentos();

  // Pré-preenchimento pelo CNAE, como pedido: o cadastro já vem sugerido.
  $('#e-cnae').addEventListener('blur', async () => {
    const cnae = $('#e-cnae').value.trim();
    if (!cnae) return;
    try {
      const r = await api('/api/empresas/sugestao', {
        method: 'POST',
        body: JSON.stringify({ cnaePrincipal: cnae, cnaesSecundarios: [] }),
      });
      $('#e-perfil').value = r.sugestao.perfil;
      const box = $('#e-sugestao');
      box.innerHTML = esc(r.sugestao.justificativa) + (r.alerta ? `<br><br><b>${esc(r.alerta)}</b>` : '');
      box.classList.remove('hidden');
    } catch {}
  });
}

/* ---------------------------------------------------------------- administração
 *
 * Duas telas: quem entra (Usuários) e o que cada conjunto de gente pode (Papéis).
 * O papel resolve quase tudo; a exceção por pessoa existe porque o resto é gente.
 */

let catalogoPermissoes = null;   // { grupo: [{chave, descricao, podeConceder}] }
let papeisCache = [];

async function catalogo() {
  if (!catalogoPermissoes) catalogoPermissoes = await api('/api/permissoes');
  return catalogoPermissoes;
}

/**
 * Monta as caixinhas agrupadas por tela.
 * `excecoes` é um Map permissao -> true/false, usado só na tela de usuário:
 * ali a caixinha mostra o que o PAPEL dá, e a marcação do usuário por cima.
 */
function montarCaixinhas(grupos, marcadas, { doPapel = null, prefixo = 'perm' } = {}) {
  return Object.entries(grupos).map(([grupo, itens]) => `
    <div class="perm-grupo">
      <h4>${esc(grupo)}</h4>
      ${itens.map((it) => {
        const herdada = doPapel ? doPapel.has(it.chave) : false;
        const marcada = marcadas.has(it.chave);
        let classe = '';
        if (doPapel) {
          if (marcada && !herdada) classe = 'excecao-mais';
          else if (!marcada && herdada) classe = 'excecao-menos';
        }
        if (!it.podeConceder) classe += ' bloqueada';
        return `
        <label class="perm-item ${classe}">
          <input type="checkbox" data-perm="${esc(it.chave)}" id="${prefixo}-${esc(it.chave)}"
            ${marcada ? 'checked' : ''} ${it.podeConceder ? '' : 'disabled'}>
          <span>${esc(it.descricao)}
            ${doPapel && herdada ? '<span class="d">— vem do papel</span>' : ''}
            ${it.podeConceder ? '' : '<span class="d">— você não tem esta permissão</span>'}
          </span>
        </label>`;
      }).join('')}
    </div>`).join('');
}

const permsMarcadas = () =>
  [...$$('#modal-corpo input[data-perm]')].filter((i) => i.checked).map((i) => i.dataset.perm);

/* ----------------------------------------------------------------- papéis */

async function carregarPapeis() {
  papeisCache = await api('/api/papeis');
  const podeEditar = estado.eu.permissoes.includes('papeis.gerenciar');
  $('#tbl-papeis tbody').innerHTML = papeisCache.map((p) => `<tr>
    <td><b>${esc(p.nome)}</b>${p.sistema ? ' <span class="d">(sistema)</span>' : ''}</td>
    <td>${esc(p.descricao ?? '')}</td>
    <td class="num">${p.n_permissoes}</td>
    <td class="num">${p.n_usuarios}</td>
    <td>${podeEditar && !p.sistema
      ? `<button class="btn sm" data-papel="${esc(p.id)}">Editar</button>`
      : '<span class="d">—</span>'}</td>
  </tr>`).join('') || '<tr><td colspan="5" class="vazio">Nenhum papel.</td></tr>';

  for (const b of $$('#tbl-papeis button[data-papel]')) {
    b.addEventListener('click', () => editarPapel(papeisCache.find((x) => x.id === b.dataset.papel)));
  }
}

async function editarPapel(papel) {
  const grupos = await catalogo();
  const marcadas = new Set(papel ? papel.permissoes : []);
  abrirModal(papel ? `Papel: ${papel.nome}` : 'Novo papel', `
    <div class="campo">
      <label class="fl" for="pp-nome">Nome</label>
      <input type="text" id="pp-nome" maxlength="40" value="${esc(papel?.nome ?? '')}"
             placeholder="Fiscal Jr, Só leitura, Estagiário...">
    </div>
    <div class="campo">
      <label class="fl" for="pp-desc">Para que serve</label>
      <input type="text" id="pp-desc" maxlength="200" value="${esc(papel?.descricao ?? '')}">
    </div>
    <p class="page-desc">Marque o que este papel pode fazer. O que estiver esmaecido é
      permissão que <b>você</b> não tem — ninguém concede o que não possui.</p>
    ${montarCaixinhas(grupos, marcadas, { prefixo: 'pp' })}
  `, async () => {
    const corpo = {
      nome: $('#pp-nome').value.trim(),
      descricao: $('#pp-desc').value.trim() || null,
      permissoes: permsMarcadas(),
    };
    if (corpo.nome.length < 2) throw new Error('dê um nome ao papel');
    await api(papel ? `/api/papeis/${papel.id}` : '/api/papeis', {
      method: papel ? 'PUT' : 'POST', body: JSON.stringify(corpo),
    });
    await carregarPapeis();
  });
}

$('#btn-novo-papel').addEventListener('click', () => editarPapel(null).catch((e) => alerta(e.message)));

/* --------------------------------------------------------------- usuários */

/**
 * Convites em aberto, e o botão de revogar.
 *
 * A tela gerava o link e esquecia dele. Um convite de Admin que vaze — grupo
 * errado do WhatsApp, e-mail reencaminhado — valia até vencer sozinho, sem
 * como cortar. Gerar sem revogar é meia funcionalidade.
 *
 * O código nunca aparece aqui: o banco guarda só o hash. Convite perdido se
 * gera de novo, não se recupera.
 */
async function carregarConvites() {
  const card = $('#card-convites');
  if (!card) return;
  if (!pode('usuarios.convidar')) { card.classList.add('hidden'); return; }
  card.classList.remove('hidden');

  const cs = await api('/api/convites');
  const abertos = cs.filter((c) => !c.revogado && !c.vencido && c.usos < c.usos_max);
  const situacao = (c) =>
    c.revogado ? '<span class="tag dan">cancelado</span>'
    : c.vencido ? '<span class="tag mut">vencido</span>'
    : c.usos >= c.usos_max ? '<span class="tag ok">usado</span>'
    : '<span class="tag">esperando a pessoa</span>';

  $('#tbl-convites tbody').innerHTML = cs.map((c) => `<tr${c.revogado || c.vencido ? ' style="opacity:.55"' : ''}>
    <td>${c.para ? esc(c.para) : '<span class="d">—</span>'}</td>
    <td>${esc(c.papel ?? '—')}${c.usos_max > 1 ? ` <span class="d">(${c.usos} de ${c.usos_max})</span>` : ''}</td>
    <td class="tiny">${dataCurta(c.expira_em)}</td>
    <td>${situacao(c)}${c.usado_por_nome ? ` <span class="d">por ${esc(c.usado_por_nome)} (${esc(c.usado_por_email)})</span>` : ''}</td>
    <td class="acoes">${abertos.includes(c)
      ? `<button class="btn sm perigo" data-revogar="${esc(c.id)}">Cancelar</button>` : ''}</td>
  </tr>`).join('') || '<tr><td colspan="5" class="vazio">Nenhum link gerado.</td></tr>';

  $$('#tbl-convites button[data-revogar]').forEach((b) =>
    b.addEventListener('click', async () => {
      const ok = await confirmar({
        titulo: 'Cancelar link de cadastro',
        ok: 'Cancelar link',
        perigo: true,
        corpo: '<p class="dialogo-texto">Quem tiver o link para de conseguir criar conta por ele.</p>',
      });
      if (!ok) return;
      try {
        await api(`/api/convites/${b.dataset.revogar}`, { method: 'DELETE' });
        avisarSalvo('Link cancelado');
        await carregarConvites();
      } catch (e) { alerta(e.message); }
    }));
}

async function carregarUsuarios() {
  const us = await api('/api/usuarios');
  carregarConvites().catch(() => {});
  const podeEditar = estado.eu.permissoes.includes('usuarios.editar');
  const podeDesativar = estado.eu.permissoes.includes('usuarios.desativar');
  const podeSenha = estado.eu.permissoes.includes('usuarios.redefinir_senha');
  const podeCriar = estado.eu.permissoes.includes('usuarios.criar');
  const podeMfa = estado.eu.permissoes.includes('usuarios.desativar_mfa');

  const podeAprovar = estado.eu.permissoes.includes('usuarios.aprovar');
  const pendentes = us.filter((u) => u.pendente).length;
  const pediramSenha = us.filter((u) => u.pediuSenha).length;
  const avisos = [];
  if (pendentes) {
    avisos.push(pendentes === 1
      ? '1 pessoa pediu acesso e está esperando liberação.'
      : `${pendentes} pessoas pediram acesso e estão esperando liberação.`);
  }
  if (pediramSenha) {
    avisos.push(pediramSenha === 1
      ? '1 pessoa esqueceu a senha: clique em Link de acesso na linha dela e mande o link.'
      : `${pediramSenha} pessoas esqueceram a senha: clique em Link de acesso na linha de cada uma e mande o link.`);
  }
  const linkVencido = us.filter((u) => u.ativo && u.aguardandoSenha && !u.linkExpira).length;
  if (linkVencido) {
    avisos.push(linkVencido === 1
      ? '1 pessoa ainda não criou a senha e o link dela venceu: gere outro em Link de acesso.'
      : `${linkVencido} pessoas ainda não criaram a senha e o link venceu: gere outro em Link de acesso.`);
  }
  $('#aviso-pendentes').classList.toggle('hidden', avisos.length === 0);
  $('#aviso-pendentes').textContent = avisos.join(' ');

  // 23/10: o que a pessoa precisa fazer fica escrito na linha, e o botão "Link de
  // acesso" resolve os três casos (conta nova, link perdido ou vencido, esqueceu a senha).
  const situacao = (u) => {
    if (u.pendente) return '<b>esperando liberação</b>';
    if (!u.ativo) return 'desativado';
    if (u.aguardandoSenha) {
      return u.linkExpira
        ? `<b>link enviado</b> <span class="d">(ainda não criou a senha; vale até ${dataHora(u.linkExpira)})</span>`
        : '<b>link vencido</b> <span class="d">(ainda não criou a senha: gere outro)</span>';
    }
    if (u.pediuSenha) return '<b>esqueceu a senha</b>';
    if (u.linkExpira) return `ativo <span class="d">(link de senha nova vale até ${dataHora(u.linkExpira)})</span>`;
    return `ativo${u.deveTrocarSenha ? ' <span class="d">(senha provisória)</span>' : ''}`;
  };
  const precisaLink = (u) => u.pediuSenha || (u.aguardandoSenha && !u.linkExpira)
    || (u.deveTrocarSenha && !u.ultimo_login);
  const podeLink = (u) => !u.pendente && u.ativo && (podeSenha || (u.aguardandoSenha && podeCriar));

  $('#tbl-usuarios tbody').innerHTML = us.map((u) => `<tr${u.pendente || (u.ativo && precisaLink(u)) ? ' class="linha-pendente"' : (u.ativo ? '' : ' style="opacity:.55"')}>
    <td><b>${esc(u.nome)}</b></td>
    <td>${esc(u.email)}</td>
    <td>${esc(u.papel ?? '—')}</td>
    <td>${u.excecoes > 0 ? `${u.excecoes} ajuste(s)` : '<span class="d">—</span>'}</td>
    <td>${u.mfa ? '✓ ligado' : '<span class="d">não</span>'}</td>
    <td>${u.ultimo_login ? new Date(u.ultimo_login).toLocaleDateString('pt-BR') : '<span class="d">nunca</span>'}</td>
    <td>${situacao(u)}</td>
    <td style="white-space:nowrap">
      ${u.pendente && podeAprovar ? `<button class="btn primary sm" data-aprovar="${esc(u.id)}">Liberar</button>
        <button class="btn sm" data-recusar="${esc(u.id)}">Recusar</button>` : ''}
      ${!u.pendente && podeEditar ? `<button class="btn sm" data-editar="${esc(u.id)}">Editar</button>` : ''}
      ${podeLink(u) ? `<button class="btn ${precisaLink(u) ? 'primary ' : ''}sm" data-link="${esc(u.id)}"
        title="Gera um link para a pessoa criar a senha. Mande pelo WhatsApp.">🔗 Link de acesso</button>` : ''}
      ${!u.pendente && podeDesativar ? `<button class="btn sm" data-ativo="${esc(u.id)}" data-para="${u.ativo ? '0' : '1'}">${u.ativo ? 'Desativar' : 'Reativar'}</button>` : ''}
      ${!u.pendente && u.mfa && podeMfa ? `<button class="btn sm" data-mfa="${esc(u.id)}"
        title="Para quem trocou de celular e ficou trancado para fora">Desligar 2º fator</button>` : ''}
    </td>
  </tr>`).join('') || '<tr><td colspan="8" class="vazio">Nenhum usuário.</td></tr>';

  for (const b of $$('#tbl-usuarios button[data-editar]')) {
    b.addEventListener('click', () => editarUsuario(b.dataset.editar).catch((e) => alerta(e.message)));
  }
  for (const b of $$('#tbl-usuarios button[data-aprovar]')) {
    b.addEventListener('click', () => aprovarPedido(b.dataset.aprovar).catch((e) => alerta(e.message)));
  }
  for (const b of $$('#tbl-usuarios button[data-recusar]')) {
    b.addEventListener('click', async () => {
      const ok = await confirmar({
        titulo: 'Recusar pedido de acesso',
        ok: 'Recusar',
        perigo: true,
        corpo: '<p class="dialogo-texto">A conta é apagada. A pessoa pode pedir acesso de novo.</p>',
      });
      if (!ok) return;
      try {
        await api(`/api/usuarios/${b.dataset.recusar}/recusar`, { method: 'POST' });
        await carregarUsuarios();
      } catch (e) { alerta(e.message); }
    });
  }
  // Trocar de celular sem desligar o segundo fator antes tranca a pessoa para
  // fora, e não havia caminho nenhum para destravar — a permissão existia, o
  // botão não.
  for (const b of $$('#tbl-usuarios button[data-mfa]')) {
    b.addEventListener('click', async () => {
      const ok = await confirmar({
        titulo: 'Desligar o segundo fator',
        ok: 'Desligar',
        perigo: true,
        corpo: `
          <p class="dialogo-texto">Ela volta a entrar só com e-mail e senha.</p>
          <p class="dialogo-texto sutil">Use quando a pessoa trocou de celular e ficou trancada
          para fora. Ela precisa configurar o segundo fator de novo depois.</p>`,
      });
      if (!ok) return;
      try {
        await api(`/api/usuarios/${b.dataset.mfa}/desativar-mfa`, { method: 'POST' });
        await carregarUsuarios();
      } catch (e) { alerta(e.message); }
    });
  }

  for (const b of $$('#tbl-usuarios button[data-link]')) {
    const u = us.find((x) => x.id === b.dataset.link);
    b.addEventListener('click', () => gerarLinkDe(u).catch((e) => alerta(e.message)));
  }
  for (const b of $$('#tbl-usuarios button[data-ativo]')) {
    b.addEventListener('click', async () => {
      const ativar = b.dataset.para === '1';
      const ok = await confirmar({
        titulo: ativar ? 'Reativar usuário' : 'Desativar usuário',
        ok: ativar ? 'Reativar' : 'Desativar',
        perigo: !ativar,
        corpo: ativar
          ? '<p class="dialogo-texto">A pessoa volta a conseguir entrar.</p>'
          : '<p class="dialogo-texto">As sessões dela caem na hora, em todos os aparelhos.</p>',
      });
      if (!ok) return;
      try {
        await api(`/api/usuarios/${b.dataset.ativo}/ativo`, {
          method: 'POST', body: JSON.stringify({ ativo: ativar }),
        });
        await carregarUsuarios();
      } catch (e) { alerta(e.message); }
    });
  }
}

async function editarUsuario(id) {
  const grupos = await catalogo();
  if (!papeisCache.length) papeisCache = await api('/api/papeis');
  const u = id ? await api(`/api/usuarios/${id}`) : null;
  const empresas = estado.empresas ?? [];

  const papelSelecionado = () => papeisCache.find((p) => p.id === $('#us-papel').value);

  abrirModal(u ? `Usuário: ${u.nome}` : 'Novo usuário', `
    <div class="campo">
      <label class="fl" for="us-nome">Nome</label>
      <input type="text" id="us-nome" value="${esc(u?.nome ?? '')}">
    </div>
    <div class="campo">
      <label class="fl" for="us-email">E-mail</label>
      <input type="email" id="us-email" value="${esc(u?.email ?? '')}" ${u ? 'disabled' : ''}>
      ${u ? '<span class="d">o e-mail identifica a conta e não muda</span>'
        : '<span class="d">depois de salvar aparece um link para você mandar à pessoa (o sistema não manda e-mail)</span>'}
    </div>
    <div class="campo">
      <label class="fl" for="us-papel">Papel</label>
      <select id="us-papel">
        ${papeisCache.map((p) => `<option value="${esc(p.id)}" ${u?.papelId === p.id ? 'selected' : ''}>${esc(p.nome)}</option>`).join('')}
      </select>
    </div>
    <div class="campo">
      <label class="fl">Clientes que esta pessoa enxerga</label>
      ${empresas.length === 0 ? '<span class="d">nenhuma empresa cadastrada ainda</span>'
        : empresas.map((e) => `
        <label class="perm-item">
          <input type="checkbox" data-empresa="${esc(e.id)}" ${u?.empresas?.includes(e.id) ? 'checked' : ''}>
          <span>${esc(e.razao_social)}</span>
        </label>`).join('')}
      <p class="page-desc">Nenhum marcado: a pessoa só vê tudo se o papel dela tiver
        “ver TODOS os clientes”. Senão, não vê nada — e isso é proposital.</p>
    </div>
    <h3 style="margin:1rem 0 .4rem;font-size:.9rem">Ajustes só para esta pessoa</h3>
    <p class="page-desc">Verde = a mais do que o papel dá. Vermelho = tirado do papel.
      Se estiver mexendo muito aqui, provavelmente falta um papel novo.</p>
    <div id="us-perms"></div>
  `, async () => {
    const corpo = {
      nome: $('#us-nome').value.trim(),
      papelId: $('#us-papel').value,
      empresas: [...$$('#modal-corpo input[data-empresa]')].filter((i) => i.checked).map((i) => i.dataset.empresa),
      excecoes: [],
    };
    // A exceção é a DIFERENÇA entre o que está marcado e o que o papel dá.
    // Guardar a lista inteira faria a pessoa parar de acompanhar mudanças no
    // papel dela — que é justamente o motivo de o papel existir.
    const doPapel = new Set(papelSelecionado()?.permissoes ?? []);
    for (const i of $$('#modal-corpo input[data-perm]')) {
      const p = i.dataset.perm;
      if (i.checked && !doPapel.has(p)) corpo.excecoes.push({ permissao: p, concedida: true });
      if (!i.checked && doPapel.has(p)) corpo.excecoes.push({ permissao: p, concedida: false });
    }
    if (corpo.nome.length < 2) throw new Error('informe o nome');

    if (u) {
      await api(`/api/usuarios/${u.id}`, { method: 'PUT', body: JSON.stringify(corpo) });
      alerta('Salvo. As sessões desta pessoa foram encerradas para a mudança valer agora.');
    } else {
      corpo.email = $('#us-email').value.trim();
      const r = await api('/api/usuarios', { method: 'POST', body: JSON.stringify(corpo) });
      mostrarLinkAcesso(r);
    }
    await carregarUsuarios();
  });

  // Redesenha as caixinhas quando o papel muda: o efeito de trocar de papel
  // tem de ser visível ANTES de salvar.
  const desenhar = () => {
    const doPapel = new Set(papelSelecionado()?.permissoes ?? []);
    const marcadas = new Set(doPapel);
    for (const e of (u?.excecoes ?? [])) {
      if (e.concedida) marcadas.add(e.permissao); else marcadas.delete(e.permissao);
    }
    $('#us-perms').innerHTML = montarCaixinhas(grupos, marcadas, { doPapel, prefixo: 'us' });
  };
  desenhar();
  $('#us-papel').addEventListener('change', desenhar);
}

/**
 * Liberar um pedido é a mesma decisão de criar um usuário — quem entra e com que
 * poder — então a tela é a mesma: papel, clientes e ajustes. A diferença é que a
 * senha já existe: quem se cadastrou escolheu a dela.
 */
async function aprovarPedido(id) {
  const grupos = await catalogo();
  if (!papeisCache.length) papeisCache = await api('/api/papeis');
  const u = await api(`/api/usuarios/${id}`);
  const empresas = estado.empresas ?? [];
  const papelSelecionado = () => papeisCache.find((p) => p.id === $('#ap-papel').value);

  abrirModal(`Liberar acesso de ${u.nome}`, `
    <p class="page-desc"><b>${esc(u.email)}</b> pediu acesso e escolheu a própria senha.
      Defina o papel e o que ela enxerga.</p>
    <div class="campo">
      <label class="fl" for="ap-papel">Papel</label>
      <select id="ap-papel">
        ${papeisCache.map((p) => `<option value="${esc(p.id)}">${esc(p.nome)}</option>`).join('')}
      </select>
    </div>
    <div class="campo">
      <label class="fl">Clientes que esta pessoa enxerga</label>
      ${empresas.length === 0 ? '<span class="d">nenhuma empresa cadastrada ainda</span>'
        : empresas.map((e) => `
        <label class="perm-item">
          <input type="checkbox" data-empresa="${esc(e.id)}"><span>${esc(e.razao_social)}</span>
        </label>`).join('')}
    </div>
    <h3 style="margin:1rem 0 .4rem;font-size:.9rem">Ajustes só para esta pessoa</h3>
    <div id="ap-perms"></div>
  `, async () => {
    const doPapel = new Set(papelSelecionado()?.permissoes ?? []);
    const excecoes = [];
    for (const i of $$('#modal-corpo input[data-perm]')) {
      const p = i.dataset.perm;
      if (i.checked && !doPapel.has(p)) excecoes.push({ permissao: p, concedida: true });
      if (!i.checked && doPapel.has(p)) excecoes.push({ permissao: p, concedida: false });
    }
    await api(`/api/usuarios/${id}/aprovar`, {
      method: 'POST',
      body: JSON.stringify({
        papelId: $('#ap-papel').value,
        empresas: [...$$('#modal-corpo input[data-empresa]')].filter((i) => i.checked).map((i) => i.dataset.empresa),
        excecoes,
      }),
    });
    await carregarUsuarios();
  });
  $('#modal-ok').textContent = 'Liberar';

  const desenhar = () => {
    const doPapel = new Set(papelSelecionado()?.permissoes ?? []);
    $('#ap-perms').innerHTML = montarCaixinhas(grupos, new Set(doPapel), { doPapel, prefixo: 'ap' });
  };
  desenhar();
  $('#ap-papel').addEventListener('change', desenhar);
}

/* Link de acesso (23/10). Substitui a senha provisória: quem administra manda o link
   pelo WhatsApp, a pessoa abre, cria a senha dela e entra. O sistema não manda e-mail,
   e a tela diz isso com todas as letras — foi o que confundiu no caso da Amanda. */
function mostrarLinkAcesso({ nome, email, link }) {
  const url = `${location.origin}/?acesso=${encodeURIComponent(link.codigo)}`;
  const primeiro = link.motivo === 'primeiro';
  const texto = primeiro
    ? `Oi ${nome}! Este é o seu acesso ao Alfa Fiscal. Abre o link, cria a sua senha e já entra (o e-mail é ${email}): ${url}`
    : `Oi ${nome}! Este é o link para criar uma senha nova no Alfa Fiscal (o e-mail é ${email}): ${url}`;
  setTimeout(() => {
    abrirModal(primeiro ? `Link para ${nome} criar a senha` : `Link de senha nova: ${nome}`, `
      <p class="page-desc">Mande este link para <b>${esc(nome)}</b> pelo WhatsApp. Ela abre,
        cria a senha dela e já entra. <b>O sistema não manda e-mail</b>: se você não mandar,
        ela não fica sabendo.</p>
      <div class="link-acesso">
        <input type="text" id="la-url" readonly value="${esc(url)}">
        <button type="button" class="btn sm" id="la-copiar">Copiar link</button>
        <a class="btn primary sm" id="la-whats" target="_blank" rel="noopener"
           href="https://wa.me/?text=${encodeURIComponent(texto)}">Mandar no WhatsApp</a>
      </div>
      <p class="page-desc">Vale até <b>${esc(dataHora(link.expiraEm))}</b> e uma vez só.
        ${primeiro ? '' : 'A senha atual dela continua valendo até ela usar o link. '}
        Perdeu o link ou venceu? Na lista, botão <b>Link de acesso</b> gera outro (o anterior
        para de valer).</p>
    `, async () => {});
    $('#modal-cancelar').classList.add('hidden');
    $('#modal-ok').textContent = 'Pronto';
    $('#la-copiar').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(url); } catch { $('#la-url').select(); }
      $('#la-copiar').textContent = 'copiado';
      setTimeout(() => { $('#la-copiar').textContent = 'Copiar link'; }, 1500);
    });
  }, 30);
}

async function gerarLinkDe(u) {
  // 23/10 (Mateus): "vamos fazer ela só mandar o link". Um clique: o link aparece com
  // o botão do WhatsApp. Sem confirmar senha.
  const r = await api(`/api/usuarios/${u.id}/link-acesso`, { method: 'POST', body: '{}' });
  mostrarLinkAcesso(r);
  await carregarUsuarios();
}

/* "+ Novo usuário" (pedido do Mateus, 23/10): a gestora escolhe o papel e as empresas e
   gera um link de uso único. A pessoa abre, cria a conta dela (nome, e-mail e senha) e já
   entra com o papel e as empresas escolhidos. Ninguém digita o e-mail de ninguém. */
async function novoUsuarioPorLink() {
  if (!papeisCache.length) papeisCache = await api('/api/papeis');
  const empresas = estado.empresas ?? [];
  abrirModal('Novo usuário', `
    <p class="page-desc">Escolha o que a pessoa vai poder fazer e gere o link. Ela abre o link,
      cria a conta dela (e-mail e senha) e já entra. O link serve uma vez só.</p>
    <div class="campo">
      <label class="fl" for="nu-para">Para quem é <span class="d">(só para você se lembrar)</span></label>
      <input type="text" id="nu-para" maxlength="80" placeholder="Ex.: Amanda">
    </div>
    <div class="campo">
      <label class="fl" for="nu-papel">Papel</label>
      <select id="nu-papel">
        ${papeisCache.map((p) => `<option value="${esc(p.id)}">${esc(p.nome)}</option>`).join('')}
      </select>
    </div>
    <div class="campo">
      <label class="fl">Clientes que esta pessoa enxerga</label>
      ${empresas.length === 0 ? '<span class="d">nenhuma empresa cadastrada ainda</span>'
        : `<label class="perm-item"><input type="checkbox" id="nu-todas" checked><span><b>Todas</b></span></label>
          ${empresas.map((e) => `
          <label class="perm-item">
            <input type="checkbox" data-nu-empresa="${esc(e.id)}" checked>
            <span>${esc(e.razao_social)}</span>
          </label>`).join('')}`}
      <p class="page-desc">Dá para mudar depois, no Editar da pessoa.</p>
    </div>
  `, async () => {
    const r = await api('/api/convites', {
      method: 'POST',
      body: JSON.stringify({
        papelId: $('#nu-papel').value,
        usos: 1,
        horas: 168,
        para: $('#nu-para').value.trim() || undefined,
        empresas: [...$$('#modal-corpo input[data-nu-empresa]')].filter((i) => i.checked).map((i) => i.dataset.nuEmpresa),
      }),
    });
    mostrarLinkCadastro(r);
  });
  $('#modal-ok').textContent = 'Gerar link';
  $('#nu-todas')?.addEventListener('change', (ev) => {
    for (const i of $$('#modal-corpo input[data-nu-empresa]')) i.checked = ev.target.checked;
  });
}

function mostrarLinkCadastro(r) {
  carregarConvites().catch(() => {});
  const url = `${location.origin}/?convite=${encodeURIComponent(r.codigo)}`;
  const quem = r.para ? ` ${r.para}` : '';
  const texto = `Oi${quem}! Este é o link para você criar a sua conta no Alfa Fiscal. Abre, coloca teu nome, teu e-mail e uma senha, e já entra: ${url}`;
  setTimeout(() => {
    abrirModal(r.para ? `Link de cadastro: ${r.para}` : 'Link de cadastro', `
      <p class="page-desc">Mande este link para ${r.para ? `<b>${esc(r.para)}</b>` : 'a pessoa'} pelo
        WhatsApp. Ela abre, cria a conta dela (e-mail e senha) e já entra como
        <b>${esc(r.papel)}</b>${r.empresas ? `, vendo ${r.empresas} empresa(s)` : ''}.
        <b>O sistema não manda e-mail</b>: se você não mandar, ela não fica sabendo.</p>
      <div class="link-acesso">
        <input type="text" id="la-url" readonly value="${esc(url)}">
        <button type="button" class="btn sm" id="la-copiar">Copiar link</button>
        <a class="btn primary sm" target="_blank" rel="noopener"
           href="https://wa.me/?text=${encodeURIComponent(texto)}">Mandar no WhatsApp</a>
      </div>
      <p class="page-desc">Vale até <b>${esc(dataHora(r.expiraEm))}</b> e uma vez só. Perdeu ou
        venceu? Gere outro em + Novo usuário (e cancele este em Links de cadastro).</p>
    `, async () => {});
    $('#modal-cancelar').classList.add('hidden');
    $('#modal-ok').textContent = 'Pronto';
    $('#la-copiar').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(url); } catch { $('#la-url').select(); }
      $('#la-copiar').textContent = 'copiado';
      setTimeout(() => { $('#la-copiar').textContent = 'Copiar link'; }, 1500);
    });
  }, 30);
}

$('#btn-novo-usuario').addEventListener('click', () => novoUsuarioPorLink().catch((e) => alerta(e.message)));

// ------------------------------------------------------------------ fornecedores e regras

// ------------------------------------------------------------------ relatorios
//
// Por CFOP e por produto, por empresa e competencia. Pedido da contadora para
// bater o tratamento dela com o da colega no fim do mes - e o instrumento de
// medicao do projeto. A conta e do servidor; a tela so desenha, e a planilha
// baixada sai da MESMA rota (formato=csv), para tela e arquivo nunca discordarem.

const rel = { qual: 'cfop', competencia: '', filtro: '', ultimo: null, soNaoFechou: false, de: '', ate: '', questor: null, cfopProd: '' };

/* Filtro "CFOP de entrada" do relatório por produto (15/10, reunião): "o que eu botei
   1101 me apareça só os produtos do 1101" - bater o olho e achar o pão de queijo no
   uso e consumo sem abrir nota por nota. */
function qsCfopProd() {
  return rel.qual === 'produtos' && rel.cfopProd ? `&cfop=${encodeURIComponent(rel.cfopProd)}` : '';
}
function montarFiltroCfopProd(r) {
  const sel = $('#rel-cfop-prod');
  if (!sel) return;
  sel.classList.toggle('hidden', rel.qual !== 'produtos');
  if (rel.qual !== 'produtos') return;
  const ops = r?.cfopsDoPeriodo ?? [];
  if (rel.cfopProd && !ops.some((o) => o.cfop === rel.cfopProd)) ops.push({ cfop: rel.cfopProd, itens: 0 });
  sel.innerHTML = '<option value="">todos os CFOPs de entrada</option>' + ops.map((o) =>
    `<option value="${esc(o.cfop)}">${esc(o.cfop)}${descricaoCfop(o.cfop) ? ` · ${esc(descricaoCfop(o.cfop))}` : ''} (${o.itens} ${o.itens === 1 ? 'item' : 'itens'})</option>`).join('');
  sel.value = rel.cfopProd;
}

/* Período de emissão nos relatórios (29/09, pedido da Taís): "do dia 1 ao dia 20",
   e a data tem que aparecer no print e no PDF para saber de que período era. */
function qsPeriodo() {
  return (rel.de ? `&de=${rel.de}` : '') + (rel.ate ? `&ate=${rel.ate}` : '');
}
function textoPeriodo() {
  if (!rel.de && !rel.ate) return '';
  const br = (d) => d.split('-').reverse().join('/');
  return `Emissão ${rel.de ? `de ${br(rel.de)}` : 'desde o início do mês'} ${rel.ate ? `a ${br(rel.ate)}` : 'até o fim do mês'}`;
}
function mostrarPeriodoRel() {
  const t = textoPeriodo();
  const el = $('#rel-periodo');
  el.classList.toggle('hidden', !t);
  el.innerHTML = t ? `📅 <b>${esc(t)}</b> — os totais abaixo são só desse período.` : '';
}

/**
 * O mês que as telas de mês (relatórios, DIFAL, XML corrigido) abrem: o escolhido lá em
 * cima (05/11, Taís: "se está em outubro, os relatórios têm que estar de outubro"). Antes
 * a tela guardava o último mês visto e, sem ele, ia para o mês mais recente. Lá em cima só
 * o ano: o mês da tela, se for daquele ano, senão o mais recente do ano. "Todos": como antes.
 */
function mesDoTopo(comps, atual, padrao) {
  const topo = estado.competencia;
  if (/^\d{4}-\d{2}$/.test(topo) && comps.includes(topo)) return topo;
  if (/^\d{4}$/.test(topo)) {
    const doAno = comps.filter((c) => c.startsWith(`${topo}-`));
    if (doAno.length) return doAno.includes(atual) ? atual : doAno[0];
  }
  return comps.includes(atual) ? atual : padrao;
}

async function abrirRelatorios() {
  if (!estado.empresaId) return;
  if (estado.competencias.length === 0) await carregarCompetencias();
  const sel = $('#rel-competencia');
  // As opcoes vem do universo inteiro de competencias, nunca de um resultado filtrado.
  const comps = estado.competencias.map((c) => c.competencia);
  rel.competencia = mesDoTopo(comps, rel.competencia, comps[0] ?? '');
  sel.innerHTML = comps.length
    ? comps.map((c) => `<option value="${c}">${MESES[Number(c.slice(5)) - 1] ?? c.slice(5)} de ${c.slice(0, 4)}</option>`).join('')
    : '<option value="">nenhuma nota importada</option>';
  sel.value = rel.competencia;
  await carregarRelatorio();
}

async function carregarRelatorio() {
  const tabela = $('#tbl-relatorio');
  const aviso = $('#rel-aviso');
  const [cab, corpo, pe] = [tabela.querySelector('thead'), tabela.querySelector('tbody'), tabela.querySelector('tfoot')];
  if (!estado.empresaId || !rel.competencia) {
    cab.innerHTML = pe.innerHTML = '';
    limparGruposNota();
    corpo.innerHTML = '<tr><td class="vazio">Importe notas desta empresa para ver os relatórios.</td></tr>';
    aviso.classList.add('hidden');
    return;
  }
  limparGruposNota();
  mostrarPeriodoRel();
  const meu = ++seqRelatorio;
  // Data sendo digitada ("0002-09-30" enquanto ela escreve o ano): espera terminar.
  if ((rel.de && rel.de < '2000-01-01') || (rel.ate && rel.ate < '2000-01-01')) {
    cab.innerHTML = pe.innerHTML = '';
    corpo.innerHTML = '<tr><td class="vazio">Termine de digitar a data.</td></tr>';
    return;
  }
  if (rel.de && rel.ate && rel.de > rel.ate) {
    cab.innerHTML = pe.innerHTML = '';
    corpo.innerHTML = '<tr><td class="vazio">A data "de" está depois da data "até". Troque uma das duas.</td></tr>';
    return;
  }
  corpo.innerHTML = '<tr><td class="vazio">calculando…</td></tr>';
  const pedido = rel.qual;
  let r;
  try {
    // "Por nota" usa o analítico (um item por linha) e agrupa aqui.
    if (pedido === 'divergencias') {
      r = await api(`/api/empresas/${estado.empresaId}/auditoria/divergencias?competencia=${rel.competencia}`);
      if (meu !== seqRelatorio || pedido !== rel.qual) return;
      montarFiltroCfopProd(null);
      return desenharDivergencias(r);
    }
    const rota = pedido === 'nota' ? 'analitico' : pedido;
    r = await api(`/api/empresas/${estado.empresaId}/relatorios/${rota}?competencia=${rel.competencia}${qsPeriodo()}${qsCfopProd()}`);
    if (pedido === 'nota') {
      r.linhas = r.linhas.map((l) => aplicarRegraNoItem(l, r.regras?.[l.cfop_novo] ?? null));
      r.totais = { itens: r.linhas.length, conferidos: r.linhas.filter((l) => l.revisado).length };
    }
  } catch (e) {
    if (meu !== seqRelatorio) return; // já tem pedido mais novo: esta falha não importa
    cab.innerHTML = pe.innerHTML = '';
    corpo.innerHTML = `<tr><td class="vazio">Não consegui montar o relatório (${esc(e.message)}).
      <button type="button" class="btn sm" id="rel-tentar">Tentar de novo</button></td></tr>`;
    $('#rel-tentar')?.addEventListener('click', carregarRelatorio);
    return;
  }

  // Só a resposta do ÚLTIMO pedido vai para a tela (29/09): com a data sendo mexida,
  // um pedido antigo que chegasse depois pintaria o total de outro período.
  if (meu !== seqRelatorio || pedido !== rel.qual) return;
  rel.ultimo = { ...r, qual: pedido };
  montarFiltroCfopProd(r);
  desenharRelatorio();
}
let seqRelatorio = 0;

/* Busca dentro do relatório (27/09, pedido da Taís): filtra as linhas que já
   estão na tela - produto, código, CFOP ou valor - e o total passa a ser só do
   que sobrou. Não vai ao banco. */
function semAcentoMaiusc(v) {
  return String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
}
function comoValorTela(p) {
  const t = String(p).trim().replace(/^R\$/i, '');
  if (!/^\d[\d.,]*$/.test(t)) return null;
  let n;
  if (t.includes(',')) n = t.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(\.\d{3})+$/.test(t)) n = t.replace(/\./g, '');
  else n = t;
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
}
function linhaPassaNoFiltro(l, filtro, qual) {
  const palavras = filtro.trim().split(/\s+/).filter((w) => w && !/^R\$$/i.test(w));
  if (!palavras.length) return true;
  const texto = semAcentoMaiusc(qual === 'cfop' || qual === 'naturezas'
    ? [l.cfop, l.naturezaCodigo, l.natureza, l.origem].join(' ')
    : qual === 'nota'
      ? [l.x_prod_novo, l.x_prod_original, l.c_prod, l.ncm, l.unidade, l.cfop_novo, l.cfop_original,
          l.numero, l.emit_nome, l.emit_cnpj].join(' ')
      : qual === 'fornecedores'
        ? [l.fornecedor, l.cnpj, l.descricao, l.descricaoOriginal, l.unidade, l.codigos, l.cfopVeio,
            (l.entradas ?? []).map((e) => e.cfop).join(' ')].join(' ')
        : [l.descricao, l.descricaoOriginal, l.unidade, l.cfops, l.codigos].join(' '));
  const valores = (qual === 'cfop' || qual === 'naturezas'
    ? [l.valorContabil, l.baseIcms, l.icms, l.outras, l.st, l.ipi]
    : qual === 'nota'
      ? [l.valor_total, l.valor_contabil, l.v_bc, l.v_icms, l.v_st, l.v_ipi, l.valor_nota]
      : [l.valor, l.valorUnitarioMedio, l.quantidade]
  ).filter((v) => v !== null && v !== undefined).map((v) => Math.round(Number(v) * 100) / 100);
  return palavras.every((w) => {
    if (texto.includes(semAcentoMaiusc(w))) return true;
    const v = comoValorTela(w);
    return v !== null && valores.includes(v);
  });
}

function desenharRelatorio() {
  const r = rel.ultimo;
  if (!r) return;
  const qual = r.qual;
  const tabela = $('#tbl-relatorio');
  const aviso = $('#rel-aviso');
  const [cab, corpo, pe] = [tabela.querySelector('thead'), tabela.querySelector('tbody'), tabela.querySelector('tfoot')];
  const filtro = rel.filtro.trim();
  limparGruposNota();
  const soNf = qual === 'produtos' && rel.soNaoFechou;
  const linhas = r.linhas
    .filter((l) => !soNf || l.naoFechou)
    .filter((l) => !filtro || linhaPassaNoFiltro(l, filtro, qual));
  atualizarBotaoNaoFechou();
  const soma = (k) => linhas.reduce((s, l) => s + Number(l[k] ?? 0), 0);
  const rotuloFiltro = `${linhas.length} de ${r.linhas.length} ${qual === 'cfop' ? 'CFOPs' : qual === 'naturezas' ? 'naturezas' : qual === 'nota' ? 'itens' : 'produtos'}`
    + (soNf ? ' que não fecharam' : '') + (filtro ? ` com “${esc(filtro)}”` : '');
  // O relatorio inclui o que ainda nao foi conferido - e diz isso, para o total
  // bater com o do outro sistema sem fazer palpite passar por decisao.
  const pendentes = r.totais.itens - r.totais.conferidos;
  const canceladas = Number(r.canceladas ?? 0);
  aviso.classList.toggle('hidden', pendentes === 0 && canceladas === 0);
  aviso.textContent = [
    pendentes > 0 ? `⚠ ${pendentes} de ${r.totais.itens} itens ainda não foram conferidos — entram aqui com o valor sugerido pelo sistema.` : '',
    canceladas > 0 ? `⊘ ${canceladas} nota(s) cancelada(s) fora do relatório.` : '',
  ].filter(Boolean).join(' ');
  const est = $('#rel-estornos');
  est.classList.toggle('hidden', !(r.estornos ?? []).length);
  est.innerHTML = faixaEstornos(r.estornos ?? [], 'fora deste relatório');

  const qtd = (v) => Number(v).toLocaleString('pt-BR', { maximumFractionDigits: 4 });
  if (qual === 'nota') {
    desenharPorNota(r, linhas, filtro, rotuloFiltro);
  } else if (qual === 'naturezas') {
    // 03/12 (Taís): CFOP + extensão, como o "Totais ICMS por Natureza" do Questor. A linha
    // abre as notas daquela natureza, para achar a que não bate.
    cab.innerHTML = '<tr><th>Natureza (Questor)</th><th>Descrição</th><th class="num">Notas</th><th class="num">Itens</th><th class="num">Conferidos</th><th class="num">Valor contábil</th><th class="num">Base ICMS</th><th class="num">ICMS</th><th class="num">Outras</th><th class="num">ICMS ST</th><th class="num">IPI</th><th>CFOP original (itens)</th></tr>';
    corpo.innerHTML = linhas.map((l) => `<tr class="rel-cfop" data-rel-natureza="${esc(l.naturezaCodigo)}" title="Clique para ver as notas desta natureza">
      <td class="mono"><span class="seta">▸</span> <b>${esc(l.cfop)}</b></td><td>${esc(l.natureza ?? '')}${seloRegra(l)}</td>
      <td class="num">${l.notas}</td><td class="num">${l.itens}</td><td class="num">${l.conferidos}</td>
      <td class="num"><b>${moeda(l.valorContabil)}</b></td><td class="num">${moeda(l.baseIcms)}</td><td class="num">${moeda(l.icms)}</td>
      <td class="num">${l.regra === 'outras' ? moeda(l.outras) : ''}</td>
      <td class="num">${moeda(l.st)}</td><td class="num">${moeda(l.ipi)}</td><td class="tiny">${esc(l.origem)}</td></tr>`).join('');
    const t = filtro
      ? { notas: '—', itens: soma('itens'), conferidos: soma('conferidos'), valorContabil: soma('valorContabil'),
          baseIcms: soma('baseIcms'), icms: soma('icms'), outras: soma('outras'), st: soma('st'), ipi: soma('ipi') }
      : r.totais;
    pe.innerHTML = `<tr><th>${filtro ? rotuloFiltro : 'Total'}</th><th></th><th class="num">${t.notas}</th><th class="num">${t.itens}</th><th class="num">${t.conferidos}</th><th class="num">${moeda(t.valorContabil)}</th><th class="num">${moeda(t.baseIcms)}</th><th class="num">${moeda(t.icms)}</th><th class="num">${moeda(t.outras ?? 0)}</th><th class="num">${moeda(t.st)}</th><th class="num">${moeda(t.ipi)}</th><th></th></tr>`;
  } else if (qual === 'cfop') {
    // Sintetico no formato do livro de entradas; clicar na linha abre as notas
    // daquele CFOP (analitico). Pedido da Tais, 22/09: "so um CFOP fechou (...)
    // eu nao consigo procurar a minha diferenca".
    cab.innerHTML = '<tr><th>CFOP de entrada</th><th>Natureza</th><th class="num">Notas</th><th class="num">Itens</th><th class="num">Conferidos</th><th class="num">Valor contábil</th><th class="num">Base ICMS</th><th class="num">ICMS</th><th class="num">Outras</th><th class="num">ICMS ST</th><th class="num">IPI</th><th>CFOP original (itens)</th></tr>';
    corpo.innerHTML = linhas.map((l) => `<tr class="rel-cfop" data-rel-cfop="${esc(l.cfop)}" title="Clique para ver as notas deste CFOP">
      <td class="mono"><span class="seta">▸</span> <b>${esc(l.cfop)}</b></td><td>${esc(l.natureza)}${seloRegra(l)}${seloSegmento(r, l.cfop)}</td>
      <td class="num">${l.notas}</td><td class="num">${l.itens}</td><td class="num">${l.conferidos}</td>
      <td class="num"><b>${moeda(l.valorContabil)}</b></td><td class="num">${moeda(l.baseIcms)}</td><td class="num">${moeda(l.icms)}</td>
      <td class="num">${l.regra === 'outras' ? moeda(l.outras) : ''}</td>
      <td class="num">${moeda(l.st)}</td><td class="num">${moeda(l.ipi)}</td><td class="tiny">${esc(l.origem)}
        <button type="button" class="btn sm sutil" data-produtos-do-cfop="${esc(l.cfop)}" title="Ver só os produtos deste CFOP, sem abrir nota">produtos →</button></td></tr>`).join('');
    const t = filtro
      ? { notas: '—', itens: soma('itens'), conferidos: soma('conferidos'), valorContabil: soma('valorContabil'),
          baseIcms: soma('baseIcms'), icms: soma('icms'), outras: soma('outras'), st: soma('st'), ipi: soma('ipi') }
      : r.totais;
    pe.innerHTML = `<tr><th>${filtro ? rotuloFiltro : 'Total'}</th><th></th><th class="num">${t.notas}</th><th class="num">${t.itens}</th><th class="num">${t.conferidos}</th><th class="num">${moeda(t.valorContabil)}</th><th class="num">${moeda(t.baseIcms)}</th><th class="num">${moeda(t.icms)}</th><th class="num">${moeda(t.outras ?? 0)}</th><th class="num">${moeda(t.st)}</th><th class="num">${moeda(t.ipi)}</th><th></th></tr>`;
  } else if (qual === 'fornecedores') {
    desenharPorFornecedor(r, linhas, filtro, rotuloFiltro);
  } else {
    cab.innerHTML = '<tr><th>Produto</th><th>Un.</th><th class="num">Quantidade</th><th class="num">Unitário médio</th><th class="num">Valor total</th><th>CFOP</th><th>Cód. fornecedor</th><th class="num">Notas</th></tr>';
    corpo.innerHTML = linhas.map((l) => `<tr class="rel-cfop${l.naoFechou ? ' nao-fechou' : ''}" data-rel-produto="${esc(l.descricao)}" data-rel-unidade="${esc(l.unidade)}" title="Clique para ver as notas deste produto">
      <td>${botaoNaoFechou(l)}<span class="seta">▸</span> ${esc(l.descricao)}${l.descricaoOriginal && l.descricaoOriginal !== l.descricao
        ? `<span class="porque">na nota: ${esc(l.descricaoOriginal)}</span>` : ''}</td>
      <td class="tiny">${esc(l.unidade)}</td>
      <td class="num">${qtd(l.quantidade)}</td>
      <td class="num">${l.valorUnitarioMedio === null ? '—' : Number(l.valorUnitarioMedio).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}</td>
      <td class="num">${moeda(l.valor)}</td>
      <td class="mono tiny">${esc(l.cfops)}${String(l.cfops ?? '').split(/[^0-9]+/).filter(Boolean).map((c) => seloSegmento(r, c)).join('')}</td><td class="mono tiny">${esc(l.codigos)}</td>
      <td class="num">${l.notas}</td></tr>`).join('');
    const filtrado = !!filtro || soNf;
    pe.innerHTML = `<tr><th>${filtrado ? rotuloFiltro : `Total · ${r.linhas.length} produtos`}</th><th></th><th></th><th></th><th class="num">${moeda(filtrado ? soma('valor') : r.totais.valor)}</th><th></th><th></th><th></th></tr>`;
  }
  if (r.linhas.length === 0) {
    limparGruposNota();
    corpo.innerHTML = '<tr><td class="vazio" colspan="12">Nenhum item nesta competência.</td></tr>';
  } else if (linhas.length === 0) {
    limparGruposNota();
    corpo.innerHTML = soNf && !filtro
      ? '<tr><td class="vazio" colspan="12">Nenhum produto marcado como “não fechou” neste mês. Marque no ✗ de cada linha.</td></tr>'
      : `<tr><td class="vazio" colspan="12">Nada com “${esc(filtro)}”${soNf ? ' entre os que não fecharam' : ''} neste relatório. Tente só um pedaço do nome, o código ou o valor.</td></tr>`;
  }
}

/* ---- Relatório "Por fornecedor" (16/10, pedido da Taís) ----
   "aquele relatório por fornecedor/produto... e do ladinho o CFOP que veio, o 5102 ou
   o 5949, que aí eu já consigo dar uma olhada rápida no olho para ver o que tá errado."
   Cada fornecedor com os produtos dele; cada produto separado pelo CFOP que veio.
   Fora do 5102 vem em âmbar (como na lista de itens). Mais de um CFOP de entrada para
   o mesmo produto, fornecedor e CFOP que veio vem em alerta: é onde mora o erro. */
function desenharPorFornecedor(r, linhas, filtro, rotuloFiltro) {
  const tabela = $('#tbl-relatorio');
  const [cab, corpo, pe] = [tabela.querySelector('thead'), tabela.querySelector('tbody'), tabela.querySelector('tfoot')];
  const cnpj = (d) => String(d ?? '').replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
  cab.innerHTML = '<tr><th>Produto</th><th>Un.</th><th class="num">Quantidade</th><th class="num">Valor total</th><th>CFOP que veio</th><th>CFOP de entrada</th><th>Cód. fornecedor</th><th class="num">Notas</th></tr>';
  const porForn = new Map();
  for (const l of linhas) {
    const t = porForn.get(l.cnpj) ?? { produtos: 0, valor: 0, alertas: 0 };
    t.produtos += 1; t.valor += Number(l.valor ?? 0); t.alertas += l.entradasDiferentes ? 1 : 0;
    porForn.set(l.cnpj, t);
  }
  const entradas = (l) => {
    if (!l.entradas?.length) return '—';
    if (!l.entradasDiferentes) return `<b>${esc(l.entradas[0].cfop)}</b>`;
    return `<span class="tag warn" title="O mesmo produto, do mesmo fornecedor e com o mesmo CFOP que veio, ficou com CFOPs de entrada diferentes. Confira qual está certo.">⚠ ${l.entradas.map((e) => `${esc(e.cfop)} · ${e.itens}x`).join(' / ')}</span>`;
  };
  let atual = null;
  let html = '';
  for (const l of linhas) {
    if (l.cnpj !== atual) {
      atual = l.cnpj;
      const t = porForn.get(l.cnpj);
      html += `<tr class="forn-cab"><td colspan="8"><b>${esc(l.fornecedor)}</b> <span class="tiny">CNPJ ${esc(cnpj(l.cnpj))}</span>
        <span class="forn-cab-total">${t.produtos} ${t.produtos === 1 ? 'produto' : 'produtos'}${t.alertas ? ` · <span class="tag warn">⚠ ${t.alertas} com CFOPs diferentes</span>` : ''} · R$ ${moeda(t.valor)}</span></td></tr>`;
    }
    html += `<tr class="rel-cfop${l.entradasDiferentes ? ' forn-alerta' : ''}" data-rel-produto="${esc(l.descricao)}" data-rel-unidade="${esc(l.unidade)}" data-rel-cnpj="${esc(l.cnpj)}" data-rel-saida="${esc(l.cfopVeio)}" title="Clique para ver os itens deste produto deste fornecedor">
      <td><span class="seta">▸</span> ${esc(l.descricao)}${l.descricaoOriginal && l.descricaoOriginal !== l.descricao
        ? `<span class="porque">na nota: ${esc(l.descricaoOriginal)}</span>` : ''}</td>
      <td class="tiny">${esc(l.unidade)}</td>
      <td class="num">${qtdTela(l.quantidade)}</td>
      <td class="num">${moeda(l.valor)}</td>
      <td class="mono">${l.cfopVeioIncomum
        ? `<span class="etiqueta etiqueta-cfop" title="O normal é 5102 (venda de mercadoria). Este CFOP que veio é outro: confira o tratamento.">◆ ${esc(l.cfopVeio)}</span>`
        : esc(l.cfopVeio || '—')}</td>
      <td class="mono">${entradas(l)}</td>
      <td class="mono tiny">${esc(l.codigos)}</td>
      <td class="num">${l.notas}</td></tr>`;
  }
  corpo.innerHTML = html;
  const valor = filtro ? linhas.reduce((s, l) => s + Number(l.valor ?? 0), 0) : r.totais.valor;
  pe.innerHTML = `<tr><th>${filtro ? rotuloFiltro : `Total · ${r.totais.fornecedores} fornecedores · ${r.linhas.length} produtos`}</th><th></th><th></th><th class="num">${moeda(valor)}</th><th></th><th></th><th></th><th></th></tr>`;
}

/* ---- Divergências (15/10, auditoria pedida na reunião) ----
   O mesmo produto, do mesmo fornecedor, na mesma operação (CFOP de saída), decidido
   com CFOPs de entrada diferentes - em qualquer mês, para os produtos deste mês. É
   onde mora o erro do tipo Sprite. Não diz qual está certo: mostra as decisões. */
function desenharDivergencias(r) {
  const tabela = $('#tbl-relatorio');
  const [cab, corpo, pe] = [tabela.querySelector('thead'), tabela.querySelector('tbody'), tabela.querySelector('tfoot')];
  limparGruposNota();
  $('#rel-aviso')?.classList.add('hidden');
  atualizarBotaoNaoFechou();
  const filtro = rel.filtro.trim();
  const grupos = r.grupos.filter((g) => !filtro || semAcentoMaiusc([g.descricao, g.fornecedor, g.codigo, g.saida, Object.keys(g.cfops).join(' ')].join(' ')).includes(semAcentoMaiusc(filtro)));
  cab.innerHTML = '<tr><th>Produto</th><th>Fornecedor</th><th>Cód.</th><th>CFOP de saída</th><th>Decisões</th></tr>';
  pe.innerHTML = `<tr><th colspan="5">${grupos.length} produto${grupos.length === 1 ? '' : 's'} com CFOPs diferentes na mesma operação · o histórico inteiro, para os produtos desta competência</th></tr>`;
  if (grupos.length === 0) {
    corpo.innerHTML = `<tr><td class="vazio" colspan="5">✓ Nenhum produto desta competência foi tratado com CFOPs diferentes na mesma operação${filtro ? ` (com “${esc(filtro)}”)` : ''}.</td></tr>`;
    return;
  }
  corpo.innerHTML = grupos.map((g) => `
    <tr class="div-grupo"><td><b>${esc(g.descricao ?? '')}</b></td><td>${esc(g.fornecedor ?? '')}</td><td class="mono tiny">${esc(g.codigo ?? '')}</td>
      <td class="mono">${esc(g.saida ?? '')}</td>
      <td>${Object.entries(g.cfops).map(([c, n]) => `<span class="tag warn mono">${esc(c)} · ${n}x</span>`).join(' ')}</td></tr>
    <tr class="div-itens"><td colspan="5"><table class="div-sub"><tbody>${g.itens.map((x) => `
      <tr><td>${esc(dataCurta(x.emissao))}</td><td class="mono">nota ${esc(x.numero ?? '')}</td><td class="mono"><b>${esc(x.cfop)}</b></td>
        <td class="tiny">${esc(x.como)}${x.quem ? ` · ${esc(x.quem)}` : ''}${x.quando ? ` · ${esc(dataCurta(x.quando))}` : ''}</td>
        <td><button type="button" class="btn sm" data-div-abrir="${esc(x.notaId)}" data-item="${esc(x.itemId)}">Abrir →</button></td></tr>`).join('')}
    </tbody></table></td></tr>`).join('');
}

/* ---- Relatório "Por nota (item a item)" (28/09, pedido da Taís) ----
   A auxiliar confere no Questor pela capa da nota e pelo detalhamento dos
   itens; não tira relatório de lá. Então o nosso vem no mesmo jeito: cada nota
   com a capa em cima, os itens embaixo e o total por CFOP da nota, em ordem de
   emissão - para comparar tela com tela ou imprimir e riscar no papel. */
function aplicarRegraNoItem(l, regra) {
  if (regra !== 'outras') return { ...l, regra, outras: 0 };
  return { ...l, regra, outras: Number(l.valor_contabil ?? 0), v_bc_xml: l.v_bc, v_icms_xml: l.v_icms, v_bc: 0, v_icms: 0 };
}

function limparGruposNota() {
  $$('#tbl-relatorio tbody.nota-grupo').forEach((t) => t.remove());
}

function desenharPorNota(r, linhas, filtro, rotuloFiltro) {
  const tabela = $('#tbl-relatorio');
  const [cab, corpo, pe] = [tabela.querySelector('thead'), tabela.querySelector('tbody'), tabela.querySelector('tfoot')];
  const cnpj = (d) => String(d ?? '').replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
  const n2 = (v) => Math.round(Number(v ?? 0) * 100) / 100;
  const somar = (lista) => lista.reduce((t, l) => {
    t.valor += n2(l.valor_total); t.contabil += n2(l.valor_contabil); t.base += n2(l.v_bc); t.icms += n2(l.v_icms);
    t.outras += n2(l.outras); t.st += n2(l.v_st); t.ipi += n2(l.v_ipi);
    return t;
  }, { valor: 0, contabil: 0, base: 0, icms: 0, outras: 0, st: 0, ipi: 0 });
  const celulas = (t) => `<td class="num">${moeda(t.valor)}</td><td class="num"><b>${moeda(t.contabil)}</b></td>
    <td class="num">${moeda(t.base)}</td><td class="num">${moeda(t.icms)}</td>
    <td class="num">${t.outras ? moeda(t.outras) : ''}</td><td class="num">${t.st ? moeda(t.st) : ''}</td><td class="num">${t.ipi ? moeda(t.ipi) : ''}</td>`;

  cab.innerHTML = '<tr><th class="num">Item</th><th>Produto</th><th>CFOP saída → entrada</th><th class="num">Valor produto</th><th class="num">Valor contábil</th><th class="num">Base ICMS</th><th class="num">ICMS</th><th class="num">Outras</th><th class="num">ICMS ST</th><th class="num">IPI</th><th>Conf.</th></tr>';
  corpo.innerHTML = '';

  // Agrupa na ordem que veio do servidor (emissão, número, item).
  const todas = new Map();
  for (const l of r.linhas) todas.set(l.nota_id, (todas.get(l.nota_id) ?? 0) + 1);
  const grupos = new Map();
  for (const l of linhas) {
    if (!grupos.has(l.nota_id)) grupos.set(l.nota_id, []);
    grupos.get(l.nota_id).push(l);
  }

  const html = [...grupos.values()].map((itens) => {
    const n = itens[0];
    const t = somar(itens);
    const parcial = itens.length < todas.get(n.nota_id);
    const porCfop = new Map();
    for (const i of itens) {
      const k = i.cfop_novo || '(sem CFOP)';
      if (!porCfop.has(k)) porCfop.set(k, []);
      porCfop.get(k).push(i);
    }
    const dif = n2(n.valor_nota) - n2(t.contabil);
    const capa = `<tr class="nota-capa"><td colspan="11">
      <div class="nota-capa-linha">
        <span><b>Nota nº ${esc(n.numero)}</b>${n.serie ? ` · série ${esc(n.serie)}` : ''} · ${esc(dataCurta(n.dh_emi))}</span>
        <span>${esc(n.emit_nome ?? '')} <span class="tiny">CNPJ ${esc(cnpj(n.emit_cnpj))}${n.emit_uf ? ` · ${esc(n.emit_uf)}` : ''}</span></span>
        <span class="nota-capa-valores">Total da nota <b>R$ ${moeda(n.valor_nota)}</b> · Base ICMS ${moeda(t.base)} · ICMS ${moeda(t.icms)}</span>
        <button class="btn sm" data-abrir-nota-rel="${esc(n.nota_id)}">Abrir →</button>
      </div>
      ${parcial ? `<div class="porque">mostrando ${itens.length} de ${todas.get(n.nota_id)} itens desta nota (busca “${esc(filtro)}”)</div>` : ''}
    </td></tr>`;
    const linhasItens = itens.map((i) => {
      const desc = i.x_prod_novo || i.x_prod_original;
      return `<tr class="nota-item">
        <td class="num tiny">${i.n_item}</td>
        <td>${esc(desc)}${i.x_prod_novo && i.x_prod_novo !== i.x_prod_original ? `<span class="porque">na nota: ${esc(i.x_prod_original)}</span>` : ''}
          <span class="porque">cód. ${esc(i.c_prod ?? '—')} · NCM ${esc(i.ncm ?? '—')} · ${qtdTela(i.quantidade)} ${esc(i.unidade ?? '')}</span></td>
        <td class="mono">${esc(i.cfop_original ?? '—')} → <b>${esc(i.cfop_novo || '—')}</b>${i.regra === 'outras' ? ' <span class="tag" title="Regra de ICMS deste CFOP: base e ICMS vão para Outras">outras</span>' : ''}</td>
        <td class="num">${moeda(i.valor_total)}</td><td class="num"><b>${moeda(i.valor_contabil)}</b></td>
        <td class="num">${moeda(i.v_bc)}</td><td class="num">${moeda(i.v_icms)}</td>
        <td class="num">${i.outras ? moeda(i.outras) : ''}</td><td class="num">${Number(i.v_st) ? moeda(i.v_st) : ''}</td><td class="num">${Number(i.v_ipi) ? moeda(i.v_ipi) : ''}</td>
        <td class="tiny">${i.revisado ? '✓' : '—'}</td></tr>`;
    }).join('');
    const subtotais = [...porCfop.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([cfop, lista]) => `<tr class="nota-subtotal">
        <td></td><td colspan="2">Total CFOP <b>${esc(cfop)}</b>${parcial ? ' <span class="tiny">(só os itens mostrados)</span>' : ''}</td>${celulas(somar(lista))}<td></td></tr>`).join('');
    const aviso = !parcial && Math.abs(dif) > 0.009
      ? `<tr class="nota-subtotal"><td></td><td colspan="10" class="tiny">Diferença de R$ ${moeda(dif)} entre o total da nota e a soma do valor contábil dos itens.</td></tr>` : '';
    return `<tbody class="nota-grupo" data-nota="${esc(n.nota_id)}">${capa}${linhasItens}${subtotais}${aviso}</tbody>`;
  }).join('');
  corpo.insertAdjacentHTML('afterend', html);

  const t = somar(linhas);
  pe.innerHTML = `<tr><th colspan="3">${filtro ? rotuloFiltro : `Total do mês · ${grupos.size} notas · ${linhas.length} itens`}</th>${celulas(t).replace(/<td/g, '<th').replace(/<\/td>/g, '</th>')}<th></th></tr>`;
  pintarVistas(tabela);
}

function qtdTela(v) { return Number(v ?? 0).toLocaleString('pt-BR', { maximumFractionDigits: 4 }); }

/* Imprimir o relatório que está na tela (qualquer um dos três), já filtrado. */
function imprimirRelatorio() {
  const r = rel.ultimo;
  if (!r || !rel.competencia) return alerta('Escolha uma empresa com notas importadas.');
  const emp = (estado.empresas || []).find((x) => x.id === estado.empresaId);
  const cnpj = (d) => String(d ?? '').replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
  const nome = { cfop: 'por CFOP', produtos: 'por produto', fornecedores: 'por fornecedor e produto', nota: 'por nota (item a item)' }[r.qual] ?? '';
  const mes = `${MESES[Number(rel.competencia.slice(5)) - 1] ?? rel.competencia.slice(5)} de ${rel.competencia.slice(0, 4)}`;
  const copia = $('#tbl-relatorio').cloneNode(true);
  copia.removeAttribute('id');
  copia.querySelectorAll('button, .seta, .tag-vista, .marca-nf').forEach((x) => x.remove());
  copia.querySelectorAll('tr').forEach((x) => x.classList.remove('vista', 'parou-aqui', 'linha-procurada'));
  const aviso = $('#rel-aviso');
  const filtros = [rel.filtro.trim() ? `busca “${esc(rel.filtro.trim())}”` : '', r.qual === 'produtos' && rel.soNaoFechou ? 'só os que não fecharam' : '']
    .filter(Boolean).join(' · ');
  const periodo = textoPeriodo();
  $('#impressao-nota').innerHTML = `
    <div class="imp-topo">
      <div><b>Relatório ${esc(nome)}</b> · ${esc(mes)}${periodo ? ` · <b>${esc(periodo)}</b>` : ''}${filtros ? ` · ${filtros}` : ''}</div>
      <div>Empresa: <b>${esc(emp?.razao_social ?? '')}</b> · CNPJ ${esc(cnpj(emp?.cnpj))}</div>
      ${aviso.classList.contains('hidden') ? '' : `<div class="obs">${esc(aviso.textContent)}</div>`}
      ${(r.estornos ?? []).length ? `<div><b>Estorno (lançar nas saídas, fora deste relatório):</b> ${r.estornos.map((n) => `NF ${esc(n.numero)} · ${esc(n.emit_nome ?? '')} · R$ ${moeda(n.valor_total)}`).join(' — ')}</div>` : ''}
      <div class="obs">Impresso em ${new Date().toLocaleString('pt-BR')} por ${esc(estado.eu?.nome ?? '')}</div>
    </div>
    ${copia.outerHTML}`;
  document.body.classList.add('imprimindo-nota');
  const fim = () => { document.body.classList.remove('imprimindo-nota'); window.removeEventListener('afterprint', fim); };
  window.addEventListener('afterprint', fim);
  window.print();
  setTimeout(fim, 1000);
}
$('#rel-imprimir')?.addEventListener('click', imprimirRelatorio);

$('#rel-cfop-prod')?.addEventListener('change', (e) => { rel.cfopProd = e.target.value; carregarRelatorio(); });
$$('#rel-qual button').forEach((b) => b.addEventListener('click', () => {
  rel.qual = b.dataset.rel;
  $$('#rel-qual button').forEach((x) => x.classList.toggle('on', x === b));
  carregarRelatorio();
}));
$('#rel-competencia').addEventListener('change', (e) => { rel.competencia = e.target.value; carregarRelatorio(); });
// Emissão de/até: só recarrega no OK ou no Enter (public/periodo.js, 13/10). Sem atalhos:
// o mês do relatório já é escolhido na lista ao lado.
ligarPeriodo('rel', (de, ate) => { rel.de = de; rel.ate = ate; carregarRelatorio(); });
let esperaFiltroRel = null;
$('#rel-busca').addEventListener('input', (e) => {
  clearTimeout(esperaFiltroRel);
  esperaFiltroRel = setTimeout(() => { rel.filtro = e.target.value; desenharRelatorio(); }, 150);
});
// Abre/fecha as notas de um CFOP logo abaixo da linha dele.
$('#tbl-relatorio').addEventListener('click', async (ev) => {
  const abrir = ev.target.closest('button[data-abrir-nota-rel]');
  if (abrir) return abrirNotaDoRelatorio(abrir.dataset.abrirNotaRel, null, abrir);
  const trocarExt = ev.target.closest('button[data-trocar-ext]');
  if (trocarExt) return trocarExtensaoDoMes(trocarExt);
  if (ev.target.closest('.rel-troca')) return;
  const abrirItem = ev.target.closest('[data-abrir-item]');
  if (abrirItem) {
    ev.stopPropagation(); // o clique geral abriria sem lembrar do relatório
    return abrirNotaDoRelatorio(abrirItem.dataset.abrirItem, abrirItem.dataset.item, abrirItem);
  }
  const baixarCfop = ev.target.closest('button[data-baixar-cfop]');
  if (baixarCfop) {
    return baixar(`/api/empresas/${estado.empresaId}/relatorios/analitico?competencia=${rel.competencia}&cfop=${encodeURIComponent(baixarCfop.dataset.baixarCfop)}&formato=csv${qsPeriodo()}`);
  }
  const prodCfop = ev.target.closest('[data-produtos-do-cfop]');
  if (prodCfop) {
    rel.qual = 'produtos';
    rel.cfopProd = prodCfop.dataset.produtosDoCfop;
    $$('#rel-qual button').forEach((x) => x.classList.toggle('on', x.dataset.rel === 'produtos'));
    return carregarRelatorio();
  }
  const divAbrir = ev.target.closest('[data-div-abrir]');
  if (divAbrir) return abrirNota(divAbrir.dataset.divAbrir, divAbrir.dataset.item);
  const marcar = ev.target.closest('[data-marcar-produto]');
  if (marcar) return alternarNaoFechou(marcar.closest('tr[data-rel-produto]'));
  const linhaProduto = ev.target.closest('tr[data-rel-produto]');
  if (linhaProduto) return abrirNotasDoProduto(linhaProduto);
  const natLinha = ev.target.closest('tr[data-rel-natureza]');
  if (natLinha) return abrirNotasDaNatureza(natLinha);
  const linha = ev.target.closest('tr[data-rel-cfop]');
  if (!linha) return;
  const cfop = linha.dataset.relCfop;
  const aberto = linha.nextElementSibling?.classList.contains('rel-notas');
  if (aberto) { linha.nextElementSibling.remove(); linha.querySelector('.seta').textContent = '▸'; return; }
  linha.querySelector('.seta').textContent = '▾';
  const sub = document.createElement('tr');
  sub.className = 'rel-notas';
  sub.innerHTML = '<td colspan="12" class="vazio">carregando as notas…</td>';
  linha.after(sub);
  try {
    const r = await api(`/api/empresas/${estado.empresaId}/relatorios/notas?competencia=${rel.competencia}&cfop=${encodeURIComponent(cfop)}${qsPeriodo()}`);
    const soma = (k) => r.notas.reduce((s, n) => s + n[k], 0);
    sub.innerHTML = `<td colspan="12"><div class="rel-notas-caixa">
      <div class="rel-notas-topo"><b>${r.notas.length} nota(s) no CFOP ${esc(cfop)}</b>
        <span class="tiny">os valores somam só os itens deste CFOP; "Total da nota" é a nota inteira</span>
        <button class="btn sm" data-baixar-cfop="${esc(cfop)}">⇩ Analítico deste CFOP (item a item)</button></div>
      <table><thead><tr><th>Emissão</th><th>Número</th><th>Fornecedor</th><th class="num">Itens</th><th class="num">Valor contábil</th><th class="num">Base ICMS</th><th class="num">ICMS</th><th class="num">Outras</th><th class="num">ICMS ST</th><th class="num">IPI</th><th class="num">Total da nota</th><th></th></tr></thead>
      <tbody>${r.notas.map((n) => `<tr>
        <td class="tiny">${esc(dataCurta(n.data))}</td><td class="mono">${esc(n.numero)}</td>
        <td>${esc(n.fornecedor)}<span class="porque">${esc(n.cnpj)}</span></td>
        <td class="num">${n.itens}${n.conferidos < n.itens ? `<span class="porque">${n.conferidos} conf.</span>` : ''}</td>
        <td class="num"><b>${moeda(n.valorContabil)}</b></td><td class="num">${moeda(n.baseIcms)}</td><td class="num">${moeda(n.icms)}</td>
        <td class="num">${r.regra === 'outras' ? moeda(n.outras) : ''}</td>
        <td class="num">${moeda(n.st)}</td><td class="num">${moeda(n.ipi)}</td>
        <td class="num tiny">${moeda(n.valorNota)}${Math.abs(n.valorNota - n.valorContabil) > 0.009 ? '<span class="porque">tem itens em outro CFOP</span>' : ''}</td>
        <td><button class="btn sm" data-abrir-nota-rel="${esc(n.notaId)}">Abrir →</button></td></tr>`).join('')}</tbody>
      <tfoot><tr><th colspan="3">Total do CFOP ${esc(cfop)}</th><th class="num">${soma('itens')}</th><th class="num">${moeda(soma('valorContabil'))}</th><th class="num">${moeda(soma('baseIcms'))}</th><th class="num">${moeda(soma('icms'))}</th><th class="num">${r.regra === 'outras' ? moeda(soma('outras')) : ''}</th><th class="num">${moeda(soma('st'))}</th><th class="num">${moeda(soma('ipi'))}</th><th></th><th></th></tr></tfoot>
      </table></div></td>`;
    pintarVistas(sub);
  } catch (e) {
    sub.innerHTML = `<td colspan="12" class="vazio">Não consegui listar as notas: ${esc(e.message)}</td>`;
  }
});


// 03/12: as notas de uma natureza (já vieram com o relatório), com o valor dela em cada nota.
function abrirNotasDaNatureza(linha) {
  const codigo = linha.dataset.relNatureza;
  const aberto = linha.nextElementSibling?.classList.contains('rel-notas');
  if (aberto) { linha.nextElementSibling.remove(); linha.querySelector('.seta').textContent = '▸'; return; }
  const l = (rel.ultimo?.linhas ?? []).find((x) => x.naturezaCodigo === codigo);
  if (!l) return;
  linha.querySelector('.seta').textContent = '▾';
  const sub = document.createElement('tr');
  sub.className = 'rel-notas';
  const notas = l.notasLista ?? [];
  const total = notas.reduce((s, n) => s + Number(n.valorContabil ?? 0), 0);
  sub.innerHTML = `<td colspan="12"><div class="rel-notas-caixa">
    <div class="rel-notas-topo"><b>${notas.length} nota(s) na natureza ${esc(l.cfop)}</b>
      <span class="tiny">o valor é só dos itens desta natureza em cada nota</span></div>
    ${caixaTrocaExtensao(l)}
    <table><thead><tr><th>Emissão</th><th>Número</th><th>Fornecedor</th><th class="num">Valor contábil</th><th></th></tr></thead>
    <tbody>${notas.map((n) => `<tr><td class="tiny">${esc(dataCurta(n.emissao))}</td><td class="mono">${esc(n.numero ?? '—')}</td>
      <td>${esc(n.fornecedor ?? '')}</td><td class="num"><b>${moeda(n.valorContabil)}</b></td>
      <td><button class="btn sm" data-abrir-nota-rel="${esc(n.notaId)}">Abrir →</button></td></tr>`).join('')}</tbody>
    <tfoot><tr><th colspan="3">Total da natureza ${esc(l.cfop)}</th><th class="num">${moeda(total)}</th><th></th></tr></tfoot>
    </table></div></td>`;
  linha.after(sub);
  pintarVistas(sub);
}

// 04/12, Taís: "um utilitário que eu consiga trocar as extensões tudo de uma vez só do mês".
// Troca a extensão de todas as notas desta natureza no mês, só nos itens dela.
function caixaTrocaExtensao(l) {
  const codigo = String(l.naturezaCodigo ?? '');
  if (!pode('notas.complemento') || !/^\d{7}$/.test(codigo)) return '';
  const outras = (l.opcoes ?? []).filter((o) => o.complemento !== codigo.slice(4));
  if (!outras.length) return '';
  if (!/^\d{4}-\d{2}$/.test(rel.competencia || '')) return '<div class="rel-troca tiny">Para trocar a extensão de todas de uma vez, escolha um mês.</div>';
  if (rel.de || rel.ate) return '<div class="rel-troca tiny">Para trocar a extensão de todas de uma vez, tire o filtro de emissão.</div>';
  const c = codigo.slice(0, 4);
  return `<div class="rel-troca">Trocar todas as notas desta natureza em ${esc(mesDaCompetencia(rel.competencia))} para
    <select data-troca-para>${outras.map((o) => `<option value="${esc(o.complemento)}">${esc(`${c[0]}.${c.slice(1)}.${o.complemento}`)}${o.descricao ? ` · ${esc(o.descricao)}` : ''}</option>`).join('')}</select>
    <button class="btn sm" data-trocar-ext="${esc(codigo)}">Trocar</button></div>`;
}
const mesDaCompetencia = (comp) => `${comp.slice(5, 7)}/${comp.slice(0, 4)}`;

async function trocarExtensaoDoMes(botao) {
  const codigo = botao.dataset.trocarExt;
  const para = botao.closest('.rel-troca')?.querySelector('[data-troca-para]')?.value;
  if (!para) return;
  const l = (rel.ultimo?.linhas ?? []).find((x) => x.naturezaCodigo === codigo);
  const cfop = codigo.slice(0, 4);
  const nova = `${cfop[0]}.${cfop.slice(1)}.${para}`;
  const mes = mesDaCompetencia(rel.competencia);
  const ok = await confirmar({
    titulo: 'Trocar a extensão no mês',
    corpo: `<p class="dialogo-texto">As ${l?.notasLista?.length ?? 0} nota(s) de ${esc(mes)} que estão em <b>${esc(l?.cfop ?? codigo)}</b> passam para <b>${esc(nova)}</b>, só nos itens desta natureza.</p>
      <p class="dialogo-texto tiny">Nota que já foi ao Questor precisa ser enviada de novo depois.</p>`,
    ok: 'Trocar',
  });
  if (!ok) return;
  botao.disabled = true;
  try {
    const r = await api(`/api/empresas/${estado.empresaId}/trocar-extensao`, {
      method: 'POST', body: JSON.stringify({ competencia: rel.competencia, cfop, de: codigo.slice(4), para }),
    });
    await carregarRelatorio();
    avisar(`${r.trocados} item(ns) de ${r.notas} nota(s) de ${mes} foram para ${nova}.`, 'Extensão trocada');
  } catch (e) {
    botao.disabled = false;
    avisar(`Não consegui trocar: ${e.message}`);
  }
}

/* ---- Voltar para o relatório e marcas de "aberta" (reunião 25/09) ----
   Ela confere o relatório nota por nota com a auxiliar, que usa o Questor.
   Abria uma nota, arrumava, e ao voltar tinha que perguntar "em que nota a
   gente tava?". Agora o voltar leva ao mesmo CFOP/produto aberto, com a nota
   destacada, e as notas já abertas ficam marcadas (neste navegador, por
   empresa e competência). */
function chaveVistas() { return `alfa-vistas:${estado.empresaId}:${rel.competencia}`; }
function lerVistas() {
  try { return JSON.parse(localStorage.getItem(chaveVistas()) || '{"ids":[],"ultima":null}'); }
  catch { return { ids: [], ultima: null }; }
}
function marcarVista(notaId) {
  try {
    const v = lerVistas();
    if (!v.ids.includes(notaId)) v.ids.push(notaId);
    v.ultima = notaId;
    localStorage.setItem(chaveVistas(), JSON.stringify({ ids: v.ids.slice(-3000), ultima: v.ultima }));
  } catch { /* navegador sem armazenamento: só não marca */ }
}
function pintarVistas(caixa) {
  const v = lerVistas();
  for (const b of caixa.querySelectorAll('[data-abrir-nota-rel], [data-abrir-item]')) {
    const id = b.dataset.abrirNotaRel ?? b.dataset.abrirItem;
    const tr = b.closest('tr');
    tr.classList.toggle('vista', v.ids.includes(id));
    tr.classList.toggle('parou-aqui', v.ultima === id);
    if (v.ids.includes(id) && !b.dataset.marcado) {
      b.dataset.marcado = '1';
      b.insertAdjacentHTML('beforebegin', `<span class="tag-vista" title="Você já abriu esta nota">${v.ultima === id ? '◀ parou aqui' : '✓ aberta'}</span>`);
    }
  }
}

async function abrirNotaDoRelatorio(notaId, itemId, botao) {
  const pai = botao.closest('tr.rel-notas')?.previousElementSibling;
  marcarVista(notaId);
  return abrirNota(notaId, itemId, {
    qual: rel.qual, competencia: rel.competencia, notaId,
    cfop: pai?.dataset.relCfop ?? null,
    produto: pai?.dataset.relProduto ?? null,
    unidade: pai?.dataset.relUnidade ?? null,
    cnpj: pai?.dataset.relCnpj ?? null,
    saida: pai?.dataset.relSaida ?? null,
    rolagem: window.scrollY,
  });
}

async function voltarAoRelatorio() {
  const v = estado.voltar;
  estado.voltar = null;
  $('#btn-voltar-notas').textContent = '← Notas';
  rel.qual = v.qual;
  rel.competencia = v.competencia;
  $$('#rel-qual button').forEach((x) => x.classList.toggle('on', x.dataset.rel === v.qual));
  await irPara('vRelatorios'); // monta de novo: os valores mudam quando ela arruma a nota
  if (v.qual === 'nota') {
    const alvo = document.querySelector(`#tbl-relatorio [data-abrir-nota-rel="${CSS.escape(v.notaId)}"]`);
    const tr = alvo?.closest('tr');
    if (!tr) return window.scrollTo(0, v.rolagem ?? 0);
    tr.classList.add('linha-procurada');
    tr.scrollIntoView({ block: 'center' });
    setTimeout(() => tr.classList.remove('linha-procurada'), 4000);
    return;
  }
  const linhas = [...document.querySelectorAll('#tbl-relatorio tbody > tr')];
  const linha = v.cfop
    ? linhas.find((t) => t.dataset.relCfop === v.cfop)
    : linhas.find((t) => t.dataset.relProduto === v.produto && t.dataset.relUnidade === v.unidade
      && (v.cnpj == null || t.dataset.relCnpj === v.cnpj) && (v.saida == null || t.dataset.relSaida === v.saida));
  if (!linha) return window.scrollTo(0, v.rolagem ?? 0);
  linha.click();
  // Espera a lista de notas daquele CFOP/produto chegar para destacar a nota.
  for (let i = 0; i < 50; i++) {
    const sub = linha.nextElementSibling;
    if (sub?.classList.contains('rel-notas') && !sub.querySelector('td.vazio')) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const alvo = document.querySelector(`#tbl-relatorio [data-abrir-nota-rel="${CSS.escape(v.notaId)}"], #tbl-relatorio [data-abrir-item="${CSS.escape(v.notaId)}"]`);
  const tr = alvo?.closest('tr') ?? linha;
  tr.classList.add('linha-procurada');
  tr.scrollIntoView({ block: 'center' });
  setTimeout(() => tr.classList.remove('linha-procurada'), 4000);
}

$('#rel-limpar-vistas')?.addEventListener('click', () => {
  try { localStorage.removeItem(chaveVistas()); } catch { /* nada */ }
  $$('#tbl-relatorio tr.rel-notas, #tbl-relatorio tbody.nota-grupo').forEach((t) => {
    t.querySelectorAll('.tag-vista').forEach((x) => x.remove());
    t.querySelectorAll('[data-marcado]').forEach((x) => delete x.dataset.marcado);
    pintarVistas(t);
  });
});


/* ---- "Não fechou" no relatório por produto (28/09, pedido da Taís) ----
   Ela confere com a auxiliar do Questor e vai marcando de vermelho o que não
   bate, sem parar para abrir; depois filtra só esses e baixa a planilha deles.
   A marca fica no banco, por empresa e mês. */
function botaoNaoFechou(l) {
  const dica = l.naoFechou
    ? `Não fechou${l.naoFechouPor ? ` — marcado por ${l.naoFechouPor}` : ''}. Clique para desmarcar.`
    : 'Marcar: não fechou com o outro sistema';
  return `<button type="button" class="marca-nf${l.naoFechou ? ' on' : ''}" data-marcar-produto title="${esc(dica)}">✗</button>`;
}

function atualizarBotaoNaoFechou() {
  const b = $('#rel-so-nf');
  if (!b) return;
  const produtos = rel.qual === 'produtos' && rel.ultimo?.qual === 'produtos';
  $('#rel-questor')?.classList.toggle('hidden', !produtos);
  desenharConferenciaQuestor();
  b.classList.toggle('hidden', !produtos);
  const n = produtos ? rel.ultimo.linhas.filter((l) => l.naoFechou).length : 0;
  b.textContent = `✗ Só os que não fecharam (${n})`;
  b.classList.toggle('on', rel.soNaoFechou);
}

async function alternarNaoFechou(tr) {
  if (!tr || !rel.ultimo || !/^\d{4}-\d{2}$/.test(rel.competencia)) return;
  const l = rel.ultimo.linhas.find((x) => x.descricao === tr.dataset.relProduto && x.unidade === tr.dataset.relUnidade);
  if (!l) return;
  const marcar = !l.naoFechou;
  try {
    await api(`/api/empresas/${estado.empresaId}/relatorios/produtos/marca`, {
      method: 'PUT',
      body: JSON.stringify({ competencia: rel.competencia, descricao: l.descricao, unidade: l.unidade, naoFechou: marcar }),
    });
  } catch (e) {
    return alerta(`Não consegui marcar: ${e.message}`);
  }
  l.naoFechou = marcar;
  l.naoFechouPor = marcar ? (estado.eu?.nome ?? null) : null;
  // Com o filtro "só os que não fecharam" ligado, desmarcar tira a linha da lista.
  if (rel.soNaoFechou && !marcar) return desenharRelatorio();
  tr.classList.toggle('nao-fechou', marcar);
  const b = tr.querySelector('[data-marcar-produto]');
  b.outerHTML = botaoNaoFechou(l);
  atualizarBotaoNaoFechou();
}

$('#rel-so-nf')?.addEventListener('click', () => {
  rel.soNaoFechou = !rel.soNaoFechou;
  desenharRelatorio();
});

/* ---- Conferência com o Questor (02/10, pedido da Taís) ----
   Ela sobe o PDF do "Totais ICMS por Produto" do Questor; o servidor lê, compara com
   os itens do mês e devolve os grupos (o que bate, valor diferente, só de um lado) e
   as pistas. O resultado fica em memória enquanto ela está na tela: abrir uma nota e
   voltar não perde a conferência. */
const NOME_SITUACAO = { diferenca: 'Valor diferente', so_questor: 'Só no Questor', so_alfa: 'Só no Alfa Fiscal', ok: 'Bate' };

$('#rel-questor')?.addEventListener('click', () => {
  if (!estado.empresaId) return alerta('Escolha a empresa no topo.');
  $('#questor-arquivo').value = '';
  $('#questor-arquivo').click();
});

$('#questor-arquivo')?.addEventListener('change', async (ev) => {
  const arq = ev.target.files?.[0];
  if (!arq) return;
  const empresaId = estado.empresaId;
  mostrarEspera('Lendo o relatório do Questor e comparando produto por produto…');
  try {
    const paginas = await textoDoPdf(arq);
    const r = await api(`/api/empresas/${empresaId}/relatorios/produtos/questor`, {
      method: 'POST', body: JSON.stringify({ paginas }),
    });
    rel.questor = { ...r, empresaId, verOk: false, arquivo: arq.name };
    if (r.competencia !== rel.competencia) {
      // O mês da conferência é o do PDF: a tela vai para ele.
      rel.competencia = r.competencia;
      if ([...$('#rel-competencia').options].some((o) => o.value === r.competencia)) $('#rel-competencia').value = r.competencia;
      await carregarRelatorio();
    } else {
      desenharConferenciaQuestor();
    }
    $('#rel-questor-resultado').scrollIntoView({ block: 'start', behavior: 'smooth' });
  } catch (e) {
    alerta(e.message);
  } finally {
    esconderEspera();
  }
});

/**
 * Abre o PDF aqui no navegador e devolve os pedaços de texto com a posição; o servidor
 * monta as linhas e lê o relatório. O pdf.js não roda no Worker da Cloudflare.
 * public/pdfjs.mjs é o pdf.js "serverless" do pacote unpdf (dist/pdfjs.mjs),
 * carregado só quando ela usa a conferência.
 */
async function textoDoPdf(arq) {
  const dados = new Uint8Array(await arq.arrayBuffer());
  if (!(dados[0] === 0x25 && dados[1] === 0x50 && dados[2] === 0x44 && dados[3] === 0x46)) {
    throw new Error('O arquivo não é um PDF. No Questor, salve o relatório em PDF e suba de novo.');
  }
  let doc;
  try {
    const pdfjs = await import('/pdfjs.mjs');
    doc = await pdfjs.getDocument({ data: dados, isEvalSupported: false, useSystemFonts: true }).promise;
  } catch (e) {
    throw new Error(`Não consegui abrir o PDF: ${e.message}`);
  }
  if (doc.numPages > 300) throw new Error('O PDF tem páginas demais para o relatório de um mês.');
  const paginas = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const tc = await (await doc.getPage(i)).getTextContent();
    paginas.push(tc.items.filter((it) => typeof it.str === 'string')
      .map((it) => ({ str: it.str, x: it.transform[4], y: it.transform[5], largura: it.width })));
  }
  return paginas;
}

function desenharConferenciaQuestor() {
  const caixa = $('#rel-questor-resultado');
  if (!caixa) return;
  const c = rel.questor;
  const visivel = c && c.empresaId === estado.empresaId && rel.qual === 'produtos' && c.competencia === rel.competencia;
  caixa.classList.toggle('hidden', !visivel);
  if (!visivel) return;
  const t = c.totais;
  const mes = `${MESES[Number(c.competencia.slice(5)) - 1] ?? c.competencia.slice(5)} de ${c.competencia.slice(0, 4)}`;
  const ruins = c.grupos.filter((g) => g.situacao !== 'ok');
  const oks = c.grupos.filter((g) => g.situacao === 'ok');
  const linha = (g, i) => {
    const q = g.questor.map((x) => `${esc(x.descricao)}<span class="porque">cód. ${esc(x.codigo)} · NCM ${esc(x.ncm)} · ${qtdTela(x.quantidade)}</span>`).join('<br>') || '<span class="tiny">—</span>';
    const n = g.nossos.map((x) => `<span class="q-ver" data-q-produto="${esc(x.descricao)}" data-q-unidade="${esc(x.unidade)}" title="Ver as notas deste produto">${esc(x.descricao)}</span>`
      + `<span class="porque">${qtdTela(x.quantidade)} ${esc(x.unidade)} · ${x.itens} item(ns)${x.originais.length && x.originais.some((o) => o !== x.descricao) ? ` · na nota: ${esc(x.originais.join(' / '))}` : ''}</span>`).join('<br>') || '<span class="tiny">—</span>';
    const classe = g.situacao === 'ok' ? 'q-ok' : g.situacao === 'diferenca' ? 'q-diferenca' : 'q-so';
    return `<tr class="${classe}" data-q-grupo="${i}">
      <td>${NOME_SITUACAO[g.situacao]}${g.parecido ? ' <span class="tag mut" title="Juntei pelo nome parecido, não igual. Confira se é o mesmo produto.">nome parecido</span>' : ''}</td>
      <td>${q}</td><td class="num">${g.questor.length ? moeda(g.valorQuestor) : ''}</td>
      <td>${n}</td><td class="num">${g.nossos.length ? moeda(g.valorNosso) : ''}</td>
      <td class="num dif">${g.situacao === 'ok' ? '' : moeda(g.diferenca)}</td></tr>`;
  };
  const chip = (texto, ruim) => `<span class="${ruim ? 'ruim' : 'ok'}">${texto}</span>`;
  caixa.innerHTML = `
    <div class="questor-topo">
      <div><b>Conferência com o Questor — ${esc(mes)}</b>
        <span class="tiny">· ${c.questor.produtos} produtos no PDF${c.arquivo ? ` (${esc(c.arquivo)})` : ''}</span></div>
      <div class="acoes">
        <button type="button" class="btn sm" data-q-baixar>⇩ Baixar a conferência</button>
        <button type="button" class="btn sm sutil" data-q-fechar>Fechar</button>
      </div>
    </div>
    <div class="questor-placar">
      <span>Questor <b>R$ ${moeda(t.questor)}</b></span>
      <span>Alfa Fiscal <b>R$ ${moeda(t.nosso)}</b></span>
      ${chip(`Diferença no total <b>R$ ${moeda(t.diferenca)}</b>`, Math.abs(t.diferenca) >= 0.005)}
      ${chip(`✓ ${t.ok} batem`, false)}
      ${chip(`${t.diferencas} com valor diferente`, t.diferencas > 0)}
      ${chip(`${t.soQuestor} só no Questor`, t.soQuestor > 0)}
      ${chip(`${t.soAlfa} só no Alfa Fiscal`, t.soAlfa > 0)}
    </div>
    ${c.pistas.length ? `<ul class="questor-pistas">${c.pistas.map((p) => `<li>💡 ${esc(p)}</li>`).join('')}</ul>` : ''}
    ${ruins.length ? '' : '<p><b>Tudo bate:</b> todos os produtos do Questor estão aqui com o mesmo valor.</p>'}
    <div class="scroll"><table class="questor-tabela">
      <thead><tr><th>Situação</th><th>No Questor</th><th class="num">Valor Questor</th><th>No Alfa Fiscal <span class="tiny">(clique para ver as notas)</span></th><th class="num">Valor Alfa Fiscal</th><th class="num">Diferença</th></tr></thead>
      <tbody>${ruins.map((g) => linha(g, c.grupos.indexOf(g))).join('')}
        ${c.verOk ? oks.map((g) => linha(g, c.grupos.indexOf(g))).join('') : ''}</tbody>
    </table></div>
    ${oks.length ? `<button type="button" class="btn sm sutil" data-q-ver-ok style="margin-top:8px">${c.verOk ? 'Esconder' : 'Mostrar'} os ${oks.length} que batem</button>` : ''}`;
}

$('#rel-questor-resultado')?.addEventListener('click', async (ev) => {
  const c = rel.questor;
  if (!c) return;
  if (ev.target.closest('[data-q-fechar]')) { rel.questor = null; return desenharConferenciaQuestor(); }
  if (ev.target.closest('[data-q-ver-ok]')) { c.verOk = !c.verOk; return desenharConferenciaQuestor(); }
  if (ev.target.closest('[data-q-baixar]')) return baixarConferenciaQuestor();
  const ab = ev.target.closest('[data-abrir-item]');
  if (ab) return abrirNotaDoRelatorio(ab.dataset.abrirItem, ab.dataset.item, ab);
  if (ev.target.closest('[data-fechar-busca]')) return ev.target.closest('tr.rel-notas')?.remove();
  const ver = ev.target.closest('[data-q-produto]');
  if (!ver) return;
  // As notas do produto, logo abaixo da linha (o mesmo do relatório por produto).
  const tr = ver.closest('tr');
  const aberto = tr.nextElementSibling?.classList.contains('rel-notas') && tr.nextElementSibling.dataset.qDe === ver.dataset.qProduto;
  tr.nextElementSibling?.classList.contains('rel-notas') && tr.nextElementSibling.remove();
  if (aberto) return;
  const sub = document.createElement('tr');
  sub.className = 'rel-notas';
  sub.dataset.qDe = ver.dataset.qProduto;
  sub.innerHTML = '<td colspan="6" class="vazio">carregando as notas…</td>';
  tr.after(sub);
  // abrirNotaDoRelatorio lê o produto da linha de cima para saber para onde voltar.
  tr.dataset.relProduto = ver.dataset.qProduto;
  tr.dataset.relUnidade = ver.dataset.qUnidade;
  try {
    const q = new URLSearchParams({ produto: ver.dataset.qProduto, unidade: ver.dataset.qUnidade, competencia: c.competencia });
    const r = await api(`/api/empresas/${estado.empresaId}/busca-itens?${q}`);
    sub.innerHTML = `<td colspan="6">${tabelaDeItensAchados(r.itens, `${r.itens.length} item(ns) de ${esc(ver.dataset.qProduto)}`)}</td>`;
    pintarVistas(sub);
  } catch (e) {
    sub.innerHTML = `<td colspan="6" class="vazio">Não consegui listar: ${esc(e.message)}</td>`;
  }
});

function baixarConferenciaQuestor() {
  const c = rel.questor;
  if (!c) return;
  const num = (v) => Number(v ?? 0).toFixed(2).replace('.', ',');
  const cel = (v) => { const t = String(v ?? ''); return /[;"\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const linhas = [['Situação', 'Produto no Questor', 'Código Questor', 'NCM', 'Valor Questor', 'Produto no Alfa Fiscal', 'Unidade', 'Descrição na nota', 'Valor Alfa Fiscal', 'Diferença (Questor - Alfa Fiscal)', 'Nome parecido']];
  for (const g of c.grupos) {
    linhas.push([
      NOME_SITUACAO[g.situacao],
      g.questor.map((q) => q.descricao).join(' + '), g.questor.map((q) => q.codigo).join(' + '), g.questor.map((q) => q.ncm).join(' + '),
      g.questor.length ? num(g.valorQuestor) : '',
      g.nossos.map((n) => n.descricao).join(' + '), g.nossos.map((n) => n.unidade).join(' + '),
      g.nossos.flatMap((n) => n.originais).join(' / '),
      g.nossos.length ? num(g.valorNosso) : '',
      g.situacao === 'ok' ? '' : num(g.diferenca), g.parecido ? 'sim' : '',
    ]);
  }
  linhas.push(['TOTAL', '', '', '', num(c.totais.questor), '', '', '', num(c.totais.nosso), num(c.totais.diferenca), '']);
  for (const p of c.pistas) linhas.push(['Pista', p]);
  const texto = '﻿' + linhas.map((l) => l.map(cel).join(';')).join('\r\n') + '\r\n';
  const emp = (estado.empresas || []).find((x) => x.id === estado.empresaId);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([texto], { type: 'text/csv;charset=utf-8' }));
  a.download = `conferencia-questor-${String(emp?.cnpj ?? 'empresa').replace(/\D/g, '') || 'empresa'}-${c.competencia}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}


/* ---- Regras de ICMS por CFOP (28/09, planilha da Taís) ----
   "Outras": no relatório, base e ICMS saem zerados e o valor contábil vai para a
   coluna Outras. Não muda item nem XML: trocar a regra muda o relatório na hora. */
/** 22/10: CFOP que ela disse que não combina com o segmento desta empresa. */
function seloSegmento(r, cfop) {
  const seg = r?.segmento;
  if (!seg?.nome || !seg.proibidos || !(String(cfop) in seg.proibidos)) return '';
  const motivo = seg.proibidos[String(cfop)];
  return ` <span class="tag warn" title="Regra do segmento ${esc(seg.nome)}: o ${esc(cfop)} não pode aparecer${motivo ? ' — ' + esc(motivo) : ''}.">⚠ não combina com ${esc(seg.nome)}</span>`;
}

function seloRegra(l) {
  if (l.regra !== 'outras') return '';
  const xml = (l.baseIcmsXml || l.icmsXml)
    ? ` No XML: base ${moeda(l.baseIcmsXml)}, ICMS ${moeda(l.icmsXml)}.` : '';
  return ` <span class="tag mut" title="Regra de ICMS deste CFOP: base e ICMS zerados, valor em Outras.${esc(xml)}">Outras</span>`;
}

const descricaoCfop = (c) => (CFOPS.find(([x]) => x === c) ?? [c, ''])[1];

async function carregarRegrasIcms() {
  const corpo = $('#tbl-regras-icms tbody');
  corpo.innerHTML = '<tr><td colspan="6" class="vazio">carregando…</td></tr>';
  let r;
  try { r = await api('/api/regras-icms'); } catch (e) {
    corpo.innerHTML = `<tr><td colspan="6" class="vazio">Não consegui carregar: ${esc(e.message)}</td></tr>`;
    return;
  }
  const podeMudar = pode('empresas.editar');
  // Uma linha por CFOP, uma coluna por regime (13/10).
  const porCfop = new Map();
  for (const g of r.regras) {
    if (!porCfop.has(g.cfop)) porCfop.set(g.cfop, {});
    porCfop.get(g.cfop)[g.grupo] = g;
  }
  // Na ordem da lista de CFOPs dela; os que não estão na lista vão no fim.
  const ordem = (c) => { const i = CFOPS.findIndex(([x]) => x === c); return i < 0 ? 999 : i; };
  const cfops = [...porCfop.keys()].sort((a, b) => ordem(a) - ordem(b) || a.localeCompare(b));
  const celula = (cfop, grupo, rotulo, g) => {
    const quem = g?.atualizado_por ? `${g.atualizado_por} · ${dataCurta(g.atualizado_em)}` : 'padrão';
    return `<td class="${g?.regra === 'outras' ? 'regra-outras' : ''}"><select data-regra-cfop="${esc(cfop)}" data-regra-grupo="${grupo}"
        title="${esc(rotulo)} · ${esc(quem)}" ${podeMudar ? '' : 'disabled'}>
        ${g ? '' : '<option value="" selected>—</option>'}
        <option value="manter" ${g?.regra === 'manter' ? 'selected' : ''}>Manter alíquota</option>
        <option value="outras" ${g?.regra === 'outras' ? 'selected' : ''}>Outras (zera base e ICMS)</option>
      </select></td>`;
  };
  corpo.innerHTML = cfops.map((cfop) => {
    const linha = porCfop.get(cfop);
    const ultima = Object.values(linha).filter((g) => g.atualizado_por)
      .sort((a, b) => String(b.atualizado_em).localeCompare(String(a.atualizado_em)))[0];
    const rotuloUltima = ultima ? GRUPOS_ICMS.find(([k]) => k === ultima.grupo)?.[1] : '';
    return `<tr>
      <td class="mono"><b>${esc(cfop)}</b></td>
      <td>${esc(descricaoCfop(cfop))}</td>
      ${GRUPOS_ICMS.map(([k, rotulo]) => celula(cfop, k, rotulo, linha[k])).join('')}
      <td class="tiny">${ultima ? `${esc(ultima.atualizado_por)} · ${esc(dataCurta(ultima.atualizado_em))} (${esc(rotuloUltima)})` : 'da planilha'}</td>
    </tr>`;
  }).join('');
}

$('#tbl-regras-icms')?.addEventListener('change', async (ev) => {
  const sel = ev.target.closest('select[data-regra-cfop]');
  if (!sel || !sel.value) return;
  const rotulo = GRUPOS_ICMS.find(([k]) => k === sel.dataset.regraGrupo)?.[1] ?? '';
  try {
    await api(`/api/regras-icms/${sel.dataset.regraCfop}`, {
      method: 'PUT', body: JSON.stringify({ regra: sel.value, grupo: sel.dataset.regraGrupo }),
    });
    avisarSalvo(`${rotulo} · CFOP ${sel.dataset.regraCfop}: ${sel.value === 'outras' ? 'Outras' : 'manter alíquota'}`);
  } catch (e) {
    alerta(`Não consegui salvar: ${e.message}`);
  }
  carregarRegrasIcms();
  carregarRegrasIcmsCache();
});

$('#form-regra-nova')?.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const cfop = $('#regra-nova-cfop').value.trim();
  if (!/^[123]\d{3}$/.test(cfop)) return alerta('CFOP de entrada com 4 dígitos (começa com 1, 2 ou 3).');
  try {
    // Entra igual nas três colunas; depois ela ajusta cada uma.
    for (const [grupo] of GRUPOS_ICMS) {
      await api(`/api/regras-icms/${cfop}`, { method: 'PUT', body: JSON.stringify({ regra: $('#regra-nova-regra').value, grupo }) });
    }
    $('#regra-nova-cfop').value = '';
    carregarRegrasIcms();
    carregarRegrasIcmsCache();
  } catch (e) {
    alerta(`Não consegui salvar: ${e.message}`);
  }
});

/** Relatório por produto: clicar abre as notas em que ele aparece (23/09). */
async function abrirNotasDoProduto(linha) {
  const aberto = linha.nextElementSibling?.classList.contains('rel-notas');
  if (aberto) { linha.nextElementSibling.remove(); linha.querySelector('.seta').textContent = '▸'; return; }
  linha.querySelector('.seta').textContent = '▾';
  const sub = document.createElement('tr');
  sub.className = 'rel-notas';
  sub.innerHTML = '<td colspan="8" class="vazio">carregando as notas…</td>';
  linha.after(sub);
  try {
    const q = new URLSearchParams({ produto: linha.dataset.relProduto, unidade: linha.dataset.relUnidade, competencia: rel.competencia });
    if (linha.dataset.relCnpj) q.set('cnpj', linha.dataset.relCnpj);
    if (linha.dataset.relSaida !== undefined) q.set('saida', linha.dataset.relSaida);
    const r = await api(`/api/empresas/${estado.empresaId}/busca-itens?${q}${qsPeriodo()}`);
    sub.innerHTML = `<td colspan="8">${tabelaDeItensAchados(r.itens, `${r.itens.length} item(ns) de ${esc(linha.dataset.relProduto)}`)}</td>`;
    pintarVistas(sub);
  } catch (e) {
    sub.innerHTML = `<td colspan="8" class="vazio">Não consegui listar: ${esc(e.message)}</td>`;
  }
}

$('#rel-baixar-analitico').addEventListener('click', () => {
  if (!estado.empresaId || !rel.competencia) return alerta('Escolha uma empresa com notas importadas.');
  baixar(`/api/empresas/${estado.empresaId}/relatorios/analitico?competencia=${rel.competencia}&formato=csv${qsPeriodo()}`);
});

$('#rel-baixar').addEventListener('click', () => {
  if (!estado.empresaId || !rel.competencia) return alerta('Escolha uma empresa com notas importadas.');
  const so = rel.qual === 'produtos' && rel.soNaoFechou ? '&soNaoFechou=1' : '';
  const rota = rel.qual === 'nota' ? 'analitico' : rel.qual; // "Por nota" baixa o analítico, item a item
  baixar(`/api/empresas/${estado.empresaId}/relatorios/${rota}?competencia=${rel.competencia}&formato=csv${so}${qsPeriodo()}${qsCfopProd()}`);
});

async function carregarFornecedores() {
  if (!estado.empresaId) return;
  const fs = await api(`/api/empresas/${estado.empresaId}/fornecedores`);
  $('#tbl-fornecedores tbody').innerHTML = fs.map((f) => `<tr>
    <td class="mono">${esc(f.cnpj)}</td>
    <td>${esc(f.nome ?? '—')}</td>
    <td>${esc(f.uf ?? '—')}</td>
    <td class="num">${f.notas_recebidas}</td>
    <td class="tiny">${dataCurta(f.ultima_nota_em)}</td>
    <td>${f.padrao_fixado ? '<span class="tag ok">fixado</span>' : '<span class="tag mut">aprendendo</span>'}</td>
  </tr>`).join('') || '<tr><td colspan="6" class="vazio">Nenhum fornecedor ainda.</td></tr>';
}

$$('#filtro-regras button').forEach((b) => b.addEventListener('click', () => {
  $$('#filtro-regras button').forEach((x) => x.classList.remove('on'));
  b.classList.add('on');
  carregarRegras(b.dataset.s === '1');
}));

const ROTULO_NIVEL = {
  1: 'fornecedor + produto', 2: 'fornecedor + EAN', 3: 'EAN',
  4: 'fornecedor + NCM', 5: 'padrão do fornecedor', 6: 'NCM', 7: 'perfil',
};

/**
 * Padrões do produto que não batem com a última conferência (27/10, auditoria). A regra
 * ficava com uma decisão antiga e a nota seguinte vinha com ela, verde. Aqui ela vê cada
 * um e escolhe: usar a última conferência. Padrão fixado aparece, mas não se troca daqui.
 */
async function carregarDesencontradas() {
  const card = $('#card-desencontradas');
  if (!card || !estado.empresaId) return;
  let lista = [];
  try { lista = await api(`/api/empresas/${estado.empresaId}/regras/desencontradas`); } catch { lista = []; }
  estado.desencontradas = lista;
  card.classList.toggle('hidden', lista.length === 0);
  if (!lista.length) return;
  const corrigir = pode('regras.aprovar');
  const trocaveis = lista.filter((r) => !r.fixada).length;
  $('#desenc-resumo').textContent = `${lista.length} padrão(ões) de produto diferentes do que vocês decidiram por último ao conferir. `
    + 'Enquanto não corrigir, a próxima nota desse produto vem com o padrão de hoje.';
  $('#tbl-desencontradas tbody').innerHTML = lista.map((r) => `<tr>
      <td>${!r.fixada && corrigir ? `<input type="checkbox" data-desenc="${esc(r.regraId)}" checked aria-label="Corrigir ${esc(r.produto)}">` : ''}</td>
      <td>${esc(r.produto)}<span class="porque">${esc(ROTULO_NIVEL[r.nivel] ?? '')} · veio ${esc(r.saida || 'sem CFOP')}</span></td>
      <td class="mono">${esc(r.valorRegra || '(vazio)')}${r.fixada ? ' <span class="tag ok">fixado</span>' : ''}</td>
      <td class="mono"><b>${esc(r.decidido)}</b>${r.outrasDecisoes > 0 ? ` <span class="tag warn" title="Em outras notas vocês conferiram outro CFOP para este produto">${r.outrasDecisoes} de ${r.decisoes} diferente(s)</span>` : ''}</td>
      <td class="tiny">nota ${esc(r.numero)} · item ${esc(r.nItem)}${r.quando ? ` · ${esc(dataCurta(r.quando))}` : ''}${r.fixada ? '<br>fixado: troque pelo ☆ na nota' : ''}</td>
    </tr>`).join('');
  $('#desenc-todas').checked = true;
  $('#desenc-todas').disabled = !corrigir || trocaveis === 0;
  $('#btn-corrigir-desenc').classList.toggle('hidden', !corrigir || trocaveis === 0);
}

$('#desenc-todas')?.addEventListener('change', (ev) => {
  $$('#tbl-desencontradas [data-desenc]').forEach((c) => { c.checked = ev.target.checked; });
});

$('#btn-corrigir-desenc')?.addEventListener('click', async () => {
  const marcadas = $$('#tbl-desencontradas [data-desenc]').filter((c) => c.checked).map((c) => c.dataset.desenc);
  const porId = new Map((estado.desencontradas ?? []).map((r) => [r.regraId, r]));
  const regras = marcadas.map((id) => porId.get(id)).filter(Boolean);
  if (!regras.length) return alerta('Marque pelo menos um padrão.');
  const ok = await confirmar({
    titulo: 'Usar a última conferência',
    ok: `Corrigir ${regras.length} padrão(ões)`,
    corpo: `<p class="dialogo-texto"><b>${regras.length}</b> padrão(ões) passam a ter o CFOP que vocês conferiram por último.</p>
      <ul class="dialogo-lista">
        <li>Vale para as próximas notas desses produtos</li>
        <li>Nenhuma nota já conferida muda</li>
        <li>Cada troca fica registrada na trilha</li>
      </ul>`,
  });
  if (!ok) return;
  try {
    const r = await api(`/api/empresas/${estado.empresaId}/regras/desencontradas/corrigir`, {
      method: 'POST', body: JSON.stringify({ regras: regras.map((x) => ({ regraId: x.regraId, valor: x.decidido })) }),
    });
    avisarSalvo(`${r.corrigidas} padrão(ões) corrigido(s)`);
    if (r.puladas?.length) alerta(`${r.puladas.length} ficaram como estavam: ${r.puladas.map((p) => p.motivo).join('; ')}.`);
  } catch (e) {
    alerta('Não consegui corrigir: ' + e.message);
  }
  await carregarRegras();
});

async function carregarRegras(suspeitas = false) {
  if (!estado.empresaId) return;
  carregarDesencontradas();
  const rs = await api(`/api/empresas/${estado.empresaId}/regras${suspeitas ? '?suspeitas=1' : ''}`);
  $('#tbl-regras tbody').innerHTML = rs.map((r) => {
    const selo = r.fixada
      ? '<span class="tag ok">fixada</span>'
      : r.suspeita ? '<span class="tag dan">suspeita</span>'
      : r.nivel <= 2 && r.acertos >= 1 ? '<span class="tag ok">confiável</span>'
      : '<span class="tag warn">aprendendo</span>';
    return `<tr>
      <td><span class="tag mut">${r.nivel}</span> <span class="tiny">${ROTULO_NIVEL[r.nivel] ?? ''}</span></td>
      <td class="mono tiny">${esc(r.chave)}</td>
      <td class="tiny">${esc(r.campo)}</td>
      <td class="mono">${esc(r.valor)}</td>
      <td class="num">${r.usos}</td>
      <td class="num">${r.erros}</td>
      <td>${selo}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="7" class="vazio">Nada aprendido ainda — trate uma nota para começar.</td></tr>';
}

// ------------------------------------------------------------------ modal

let acaoModal = null;
/** Chamado quando o modal fecha SEM confirmar. Usado por confirmar(). */
let aoDesistir = null;

/* ---- Certificados A1 da captura no SAT (29/09) ----
   O arquivo vai para o servidor, que lê e manda a chave para o intermediário da busca
   na SEF (01/10; antes ia para o cofre da Cloudflare, que não serve para a SEF). Aqui
   fica só titular, validade e onde está guardado. */
async function carregarCertificados() {
  const corpo = $('#tbl-certificados tbody');
  corpo.innerHTML = '<tr><td colspan="8" class="vazio">carregando…</td></tr>';
  let r;
  try { r = await api('/api/certificados'); } catch (e) {
    corpo.innerHTML = `<tr><td colspan="8" class="vazio">Não consegui listar: ${esc(e.message)}</td></tr>`;
    return;
  }
  const aviso = $('#cert-aviso');
  aviso.classList.toggle('hidden', r.configurado);
  aviso.innerHTML = r.configurado ? '' : '<b>O cofre ainda não foi ligado.</b> Falta a Planee configurar o servidor da busca na SEF; até lá o envio fica bloqueado.';
  $('#cert-enviar').disabled = !r.configurado;
  const dias = (d) => Math.floor((new Date(d).getTime() - Date.now()) / 86400000);
  const doc = (d) => !d ? '—' : d.length === 14 ? d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5') : d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
  corpo.innerHTML = r.certificados.length ? r.certificados.map((c) => {
    const d = dias(c.valido_ate);
    const vence = d < 0 ? '<span class="tag dan">vencido</span>' : d <= 30 ? `<span class="tag warn">vence em ${d} dia(s)</span>` : '';
    return `<tr>
      <td><b>${esc(c.nome)}</b></td><td>${esc(c.titular)}</td><td>${esc(c.tipo)}</td><td class="mono">${esc(doc(c.documento))}</td>
      <td>${esc(dataCurta(c.valido_ate))} ${vence}</td>
      <td class="tiny">${esc(dataCurta(c.enviado_em))}${c.enviado_por_nome ? ` · ${esc(c.enviado_por_nome)}` : ''}</td>
      <td class="tiny">${c.guardado_em === 'ponte' ? 'servidor da busca na SEF' : '<span class="tag warn">cofre antigo: envie de novo</span>'}</td>
      <td><button type="button" class="btn sm perigo" data-remover-cert="${esc(c.id)}">Remover</button></td></tr>`;
  }).join('') : '<tr><td colspan="8" class="vazio">Nenhum certificado enviado ainda.</td></tr>';
}

$('#form-certificado').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const arquivo = $('#cert-arquivo').files?.[0];
  if (!arquivo) return alerta('Escolha o arquivo do certificado (.pfx).');
  const form = new FormData();
  form.append('arquivo', arquivo);
  form.append('nome', $('#cert-nome').value);
  form.append('senha', $('#cert-senha').value);
  form.append('minhaSenha', $('#cert-minha-senha').value);
  mostrarEspera('Lendo o certificado e guardando no cofre…');
  try {
    const r = await api('/api/certificados', { method: 'POST', body: form });
    $('#form-certificado').reset();
    avisarSalvo(`Certificado de ${r.titular} guardado`);
  } catch (e) {
    alerta(e.message);
  } finally {
    // As senhas não ficam na tela, deu certo ou não.
    $('#cert-senha').value = '';
    $('#cert-minha-senha').value = '';
    esconderEspera();
  }
  carregarCertificados();
});

$('#tbl-certificados').addEventListener('click', async (ev) => {
  const b = ev.target.closest('[data-remover-cert]');
  if (!b) return;
  abrirModal('Remover certificado', `
    <p class="dialogo-texto">O certificado sai do cofre e a busca no SAT das empresas que usam ele para. Não dá para desfazer: para voltar, envie o arquivo de novo.</p>
    <div class="campo"><label class="fl" for="cert-rem-senha">Sua senha do sistema</label><input type="password" id="cert-rem-senha"></div>`,
  async () => {
    await api(`/api/certificados/${b.dataset.removerCert}`, { method: 'DELETE', body: JSON.stringify({ minhaSenha: $('#cert-rem-senha').value }) });
    avisarSalvo('Certificado removido');
    carregarCertificados();
  });
  $('#modal-ok').textContent = 'Remover';
  $('#modal-ok').classList.add('perigo');
});

function abrirModal(titulo, html, aoSalvar) {
  $('.modal')?.classList.remove('largo');
  $('#modal-titulo').textContent = titulo;
  $('#modal-corpo').innerHTML = html;
  acaoModal = aoSalvar;
  // Volta ao padrão antes de abrir. A tela de códigos de recuperação esconde o
  // Cancelar e troca o rótulo do botão; sem este reset, o próximo modal a abrir
  // herdaria isso e apareceria sem saída — bug que só se vê duas telas adiante.
  $('#modal-cancelar').classList.remove('hidden');
  $('#modal-cancelar').textContent = 'Cancelar';
  $('#modal-ok').textContent = 'Salvar';
  $('#modal-ok').classList.remove('perigo');
  $('#modal-fundo').classList.remove('hidden');
}

function fecharModal() {
  $('#modal-fundo').classList.add('hidden');
  acaoModal = null;
  const desistiu = aoDesistir;
  aoDesistir = null;
  if (desistiu) desistiu();
}

$('#modal-cancelar').addEventListener('click', fecharModal);

// Esc fecha, como qualquer caixa de dialogo. Sem isto o unico jeito de sair e
// achar o botao, e a pessoa fica presa quando a janela esta pequena.
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && !$('#modal-fundo').classList.contains('hidden')) fecharModal();
});
$('#modal-ok').addEventListener('click', async () => {
  if (!acaoModal) return fecharModal();
  const btn = $('#modal-ok');
  btn.disabled = true;
  try {
    await acaoModal();
    fecharModal();
  } catch (e) {
    alerta(e.message);
  } finally {
    btn.disabled = false;
  }
});

/**
 * Caixas de dialogo da propria tela, no lugar das do navegador.
 *
 * `confirm()` e `alert()` nativos foram trocados por estes. O motivo nao e so
 * estetica, embora ela conte: a caixa do navegador escreve "fiscal.alfa-contabil.com
 * says" em cima do texto, ignora a tipografia do sistema, e o Chrome oferece
 * "impedir esta pagina de criar mais caixas" - se a pessoa marcar isso sem ler,
 * o `confirm` passa a devolver false calado e a acao simplesmente nao acontece,
 * sem nenhum aviso. Uma confirmacao que some em silencio e pior que nenhuma.
 *
 * E havia incoerencia: a tela ja tinha modal proprio (editar cliente, papeis),
 * e estas caixas passavam por fora dele.
 */
function confirmar({ titulo, corpo, ok = 'Confirmar', perigo = false, cancelar = null }) {
  return new Promise((resolve) => {
    let decidiu = false;
    abrirModal(titulo, corpo, () => { decidiu = true; resolve(true); });
    aoDesistir = () => { if (!decidiu) resolve(false); };
    if (cancelar) $('#modal-cancelar').textContent = cancelar;
    $('#modal-ok').textContent = ok;
    $('#modal-ok').classList.toggle('perigo', perigo);
    $('#modal-ok').focus();
  });
}

/** Aviso de uma informacao so, com um botao de fechar. */
function avisar(msg, titulo = 'Aviso') {
  return new Promise((resolve) => {
    abrirModal(titulo, `<p class="dialogo-texto">${esc(msg)}</p>`, () => resolve());
    aoDesistir = () => resolve();
    $('#modal-cancelar').classList.add('hidden');
    $('#modal-ok').textContent = 'Entendi';
    $('#modal-ok').focus();
  });
}

const alerta = avisar;

// ------------------------------------------------------------------ boot

(async () => {
  try { await iniciar(); } catch { mostrarLogin(); }
})();

/* ---- Busca na SEF: tela do administrador (30/09) ----
   Só o teste de conexão e o histórico. A busca é feita em Notas recebidas. */
async function carregarCaptura() {
  const cb = $('#tbl-captura-buscas tbody');
  cb.innerHTML = '<tr><td colspan="5" class="vazio">carregando…</td></tr>';
  let r;
  try { r = await api('/api/captura'); } catch (e) {
    cb.innerHTML = `<tr><td colspan="5" class="vazio">Não consegui carregar: ${esc(e.message)}</td></tr>`;
    return;
  }
  const certs = r.certificados;
  const semLigacao = certs.filter((c) => !c.ligado);
  const msgs = [];
  if (!certs.length) msgs.push('<b>Nenhum certificado no cofre.</b> Envie o A1 na tela Certificados.');
  if (semLigacao.length) msgs.push(`<b>${semLigacao.map((c) => esc(c.nome)).join(', ')}</b>: não está pronto para a busca. Envie o .pfx de novo em Administração › Certificados.`);
  $('#cap-aviso').innerHTML = msgs.join('<br>');
  $('#cap-aviso').classList.toggle('hidden', !msgs.length);
  $('#cap-cert-teste').innerHTML = certs.length
    ? certs.map((c) => `<option value="${esc(c.id)}">${esc(c.nome)} · ${esc(c.tipo)}${c.ligado ? '' : ' (não ligado)'}</option>`).join('')
    : '<option value="">nenhum certificado</option>';
  $('#cap-testar').disabled = !certs.length;
  cb.innerHTML = r.buscas.length ? r.buscas.map((b) => `<tr>
      <td>${esc(dataHora(b.quando))}</td><td>${esc(b.razao_social)}</td><td>${esc(b.usuario_nome || '—')}</td>
      <td>${b.erro ? `<span class="tag dan">problema</span> ${esc(b.erro)}` : esc(b.motivo || '')}</td>
      <td class="num">${b.documentos}</td></tr>`).join('')
    : '<tr><td colspan="5" class="vazio">Nenhuma consulta feita ainda.</td></tr>';
}

/* ---- Conversas do assistente (19/10, pedido do Mateus) ----
   "isso tem que ficar gravado, para que possamos usar para ajustar a IA, ver o que ela
   está falando e sugerindo". Só leitura. Cada resposta tem endereço próprio
   (#t=vConversas&c=<conversa>&m=<resposta>) para ser citada na revisão. */
const convs = { pedida: null };

async function carregarConversas() {
  if (!$('#conv-de').value) $('#conv-de').value = isoLocal(new Date());
  if (!$('#conv-ate').value) $('#conv-ate').value = $('#conv-de').value;
  const tb = $('#tbl-conversas tbody');
  tb.innerHTML = '<tr><td colspan="10" class="vazio">carregando…</td></tr>';
  const q = new URLSearchParams({ de: $('#conv-de').value, ate: $('#conv-ate').value });
  if ($('#conv-ajuste').checked) q.set('comAjuste', '1');
  let r;
  try { r = await api(`/api/assistente/conversas?${q}`); } catch (e) {
    tb.innerHTML = `<tr><td colspan="10" class="vazio">Não consegui carregar: ${esc(e.message)}</td></tr>`;
    return;
  }
  tb.innerHTML = r.conversas.length ? r.conversas.map((c) => `<tr class="clicavel" data-conv="${esc(c.id)}">
      <td>${esc(dataHora(c.atualizada_em))}</td><td>${esc(c.razao_social || '—')}</td><td>${esc(c.usuario_nome || '—')}</td>
      <td class="conv-primeira">${esc(String(c.primeira ?? '').slice(0, 90))}</td>
      <td class="num">${c.perguntas}</td><td class="num">${c.propostas}</td><td class="num">${c.confirmadas}</td><td class="num">${c.descartadas}</td>
      <td class="num">${c.ajustes ? `<span class="tag warn">${c.ajustes}</span>` : '0'}</td>
      <td class="num">${c.erros ? `<span class="tag dan">${c.erros}</span>` : '0'}</td></tr>`).join('')
    : '<tr><td colspan="10" class="vazio">Nenhuma conversa nesse período.</td></tr>';
  carregarAvisosRevisao();
  if (convs.pedida) {
    const { id, msg } = convs.pedida;
    convs.pedida = null;
    await abrirConversa(id, msg);
  }
}

function passoDaIa(p) {
  if (p.ferramenta === 'procurar_produtos') {
    const achados = Array.isArray(p.achados) ? p.achados : [];
    const aprox = achados.some((a) => a?.aproximado);
    const linhas = achados.slice(0, 25).map((a) => `<tr><td>${esc(a?.codigo)}</td><td>${esc(a?.produto)}${a?.na_nota ? `<div class="tiny">na nota: ${esc(a.na_nota)}</div>` : ''}</td>
      <td>${esc(a?.fornecedor)}</td><td>${esc(a?.cfop_que_veio ?? '—')}</td><td>${esc(a?.entradas ?? '')}</td>
      <td>${a?.ja_automatico ? `sim${a.cfop_fixado ? ` (${esc(a.cfop_fixado)})` : ''}` : ''}</td><td>${a?.em_atencao ? 'sim' : ''}</td>
      <td>${a?.aproximado ? 'sim' : ''}</td></tr>`).join('');
    return `<div class="conv-passo">Procurou “${esc(p.texto)}”: ${achados.length ? `${achados.length} ${achados.length === 1 ? 'produto' : 'produtos'}${aprox ? ' (aproximado)' : ''}` : 'nada'}
      ${achados.length ? `<details><summary>ver o que a IA viu</summary><table class="conv-achados"><thead><tr><th>Cód.</th><th>Produto</th><th>Fornecedor</th><th>Veio</th><th>Entradas</th><th>Automático</th><th>Atenção</th><th>Aproximado</th></tr></thead><tbody>${linhas}</tbody></table></details>` : ''}</div>`;
  }
  if (p.ferramenta === 'propor_marcas') {
    return `<div class="conv-passo">Propôs ${(p.pedidas ?? []).length}, ${p.aceitas} ${p.aceitas === 1 ? 'foi para a tela' : 'foram para a tela'}${(p.recusadas ?? []).length ? `; recusadas pelo sistema: ${esc(p.recusadas.join('; '))}` : ''}</div>`;
  }
  if (p.ferramenta === 'anotar_ajuste') return '<div class="conv-passo">Anotou um ajuste, preso à resposta que ela corrigiu.</div>';
  return `<div class="conv-passo">Chamou uma ferramenta que não existe: ${esc(p.ferramenta)}</div>`;
}

function propostaNaRevisao(p, eventos) {
  const igual = (x) => x && x.tipo === p.tipo && x.cnpj === p.cnpj && x.codigo === p.codigo && (x.cfopVeio ?? null) === (p.cfopVeio ?? null);
  const conf = eventos.find((v) => v.tipo === 'confirmou' && igual(v.proposta));
  const lado = eventos.find((v) => v.tipo === 'descartou' && igual(v.proposta));
  const situacao = conf ? `<span class="tag ok">confirmada${conf.proposta?.mudou === false ? ' (já estava assim)' : ''}</span>`
    : lado ? '<span class="tag mut">deixada de lado</span>' : '<span class="tag mut">sem resposta</span>';
  return `<div class="ass-prop ${esc(p.tipo)}">${textoProposta(p)}<div class="acoes">${situacao}</div></div>`;
}

async function abrirConversa(id, msgId) {
  const caixa = $('#conv-msgs');
  $('#conv-detalhe').classList.remove('hidden');
  caixa.innerHTML = '<p class="tiny">carregando…</p>';
  let c;
  try { c = await api(`/api/assistente/conversas/${encodeURIComponent(id)}`); } catch (e) {
    caixa.innerHTML = `<p class="tiny">Não consegui abrir: ${esc(e.message)}</p>`;
    return;
  }
  $('#conv-titulo').textContent = `${c.razao_social || '—'} · ${c.usuario_nome || '—'} · começou ${dataHora(c.iniciada_em)}`;
  caixa.innerHTML = c.mensagens.map((m) => {
    if (m.papel === 'ela') return `<div class="conv-msg ela" id="m-${esc(m.id)}"><div class="conv-meta">${esc(dataHora(m.quando))} · ${esc(c.usuario_nome || 'ela')}</div><div class="conv-texto">${esc(m.texto)}</div></div>`;
    const ajustes = m.eventos.filter((v) => v.tipo === 'ajuste');
    const meta = [dataHora(m.quando), m.ms != null ? `${(m.ms / 1000).toFixed(1)} s` : '', m.uso ? `${m.uso.entrada} + ${m.uso.saida} tokens` : '']
      .filter(Boolean).join(' · ');
    return `<div class="conv-msg ia${m.erro ? ' erro' : ''}${ajustes.length ? ' com-ajuste' : ''}" id="m-${esc(m.id)}">
      <div class="conv-meta">${esc(meta)} · <a href="#t=vConversas&c=${encodeURIComponent(c.id)}&m=${encodeURIComponent(m.id)}" class="conv-link">link desta resposta</a></div>
      <div class="conv-texto">${esc(m.texto)}</div>
      ${m.passos.length ? `<div class="conv-passos">${m.passos.map(passoDaIa).join('')}</div>` : ''}
      ${m.propostas.length ? `<div class="ass-propostas">${m.propostas.map((p) => propostaNaRevisao(p, m.eventos)).join('')}</div>` : ''}
      ${ajustes.map((v) => `<div class="conv-ajuste"><b>Ajuste ${v.origem === 'ia' ? 'anotado pela IA' : `escrito por ${esc(v.usuario || 'ela')}`}</b> · ${esc(dataHora(v.quando))}
        <div>“${esc(v.texto)}”</div>${v.sobre ? `<div class="tiny">sobre: ${esc(v.sobre)}</div>` : ''}</div>`).join('')}
    </div>`;
  }).join('') || '<p class="tiny">Conversa sem mensagens.</p>';
  try { history.replaceState(null, '', `#t=vConversas&c=${encodeURIComponent(c.id)}${msgId ? `&m=${encodeURIComponent(msgId)}` : ''}`); } catch { /* segue */ }
  const alvo = msgId ? document.getElementById(`m-${msgId}`) : null;
  if (alvo) { alvo.classList.add('apontada'); alvo.scrollIntoView({ block: 'center' }); }
  else $('#conv-detalhe').scrollIntoView({ block: 'start' });
}

$('#conv-ver')?.addEventListener('click', carregarConversas);
$('#conv-fechar')?.addEventListener('click', () => { $('#conv-detalhe').classList.add('hidden'); gravarEndereco('vConversas'); });
$('#tbl-conversas')?.addEventListener('click', (ev) => {
  const tr = ev.target.closest('[data-conv]');
  if (tr) abrirConversa(tr.dataset.conv);
});
$('#conv-msgs')?.addEventListener('click', (ev) => {
  const a = ev.target.closest('.conv-link');
  if (!a) return;
  ev.preventDefault();
  const p = new URLSearchParams(a.getAttribute('href').slice(1));
  $$('#conv-msgs .apontada').forEach((x) => x.classList.remove('apontada'));
  document.getElementById(`m-${p.get('m')}`)?.classList.add('apontada');
  try { history.replaceState(null, '', a.getAttribute('href')); } catch { /* segue */ }
  navigator.clipboard?.writeText(location.href).catch(() => {});
});

/* ---- Buscar na SEF, em Notas recebidas (30/09) ----
   A SEF não filtra por data: o servidor baixa o que houver para uma caixa à parte
   e devolve só as notas do período escolhido. Nada entra sem ela confirmar. */
let sefNotas = [];
const dataSef = (d) => (d ? String(d).split('-').reverse().join('/') : '');

function isoLocal(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function abrirPainelSef() {
  if (!estado.empresaId) return alerta('Escolha uma empresa antes de buscar na SEF.');
  const painel = $('#painel-sef');
  painel.classList.remove('hidden');
  $('#sef-resultado').innerHTML = '';
  if (!$('#sef-de').value) {
    // Do dia 1º do mês anterior até hoje: no começo do mês, o mês que fechou é o que ela quer.
    const hoje = new Date();
    $('#sef-de').value = isoLocal(new Date(hoje.getFullYear(), hoje.getMonth() - 1, 1));
    $('#sef-ate').value = isoLocal(hoje);
  }
  // A SEF guarda o mês atual e os dois anteriores.
  const h = new Date();
  $('#sef-de').min = isoLocal(new Date(h.getFullYear(), h.getMonth() - 2, 1));
  $('#sef-info').textContent = 'carregando…';
  try {
    const r = await api(`/api/empresas/${estado.empresaId}/sef`);
    // Com mais de um certificado, o padrão é o sistema descobrir qual a SEF aceita para a
    // empresa (e gravar). Escolher um na lista força só aquele.
    const sel = $('#sef-cert');
    const confirmado = r.certificados.find((c) => c.id === r.estado?.certificadoConfirmado);
    sel.innerHTML = '<option value="">certificado: descobrir sozinho</option>' +
      r.certificados.map((c) => `<option value="${esc(c.id)}">só o certificado ${esc(c.nome)}${c.ligado ? '' : ' (não ligado)'}</option>`).join('');
    sel.value = '';
    sel.classList.toggle('hidden', r.certificados.length < 2);
    const partes = [];
    if (!r.certificados.length) partes.push('Nenhum certificado no cofre: envie o A1 em Administração › Certificados.');
    else if (confirmado) partes.push(`Certificado desta empresa na SEF: ${confirmado.nome}.`);
    else if (r.certificados.length === 1) partes.push(`Certificado: ${r.certificados[0].nome}.`);
    else partes.push('O sistema vai descobrir qual certificado a SEF aceita para esta empresa e guardar.');
    if (r.estado?.ultimaConsulta) partes.push(`Última consulta à SEF: ${dataHora(r.estado.ultimaConsulta)}.`);
    if (r.estado?.liberadaEm && new Date(r.estado.liberadaEm) > new Date()) {
      partes.push(`Nova consulta liberada pela SEF a partir de ${dataHora(r.estado.liberadaEm)}; até lá, a busca usa o que já foi baixado.`);
    }
    $('#sef-info').textContent = partes.join(' ');
    $('#sef-consultar').disabled = !r.certificados.length;
    mostrarBuscaAutomatica(r.automatica);
    desenharMesesSef(r);
  } catch (e) {
    $('#sef-info').textContent = 'Não consegui carregar: ' + e.message;
  }
}

/**
 * Busca automática (01/10, ideia da Taís): ligada, o sistema consulta a SEF da empresa
 * sempre que ela libera (de 12 em 12 horas) e importa sozinho as notas emitidas a partir
 * da data escolhida. As de antes, as emitidas pela própria empresa e as canceladas ficam
 * na caixa, para a busca manual aqui em cima.
 */
function mostrarBuscaAutomatica(a) {
  const ligada = !!a?.ligada;
  const dBr = (d) => (d ? d.slice(0, 10).split('-').reverse().join('/') : '');
  let texto;
  if (ligada) {
    texto = `<span class="on">Busca automática ligada</span>: o sistema consulta a SEF sozinho de 12 em 12 horas e importa as notas emitidas a partir de ${esc(dBr(a.desde))}` +
      (a.ligadaPor ? ` (ligada por ${esc(a.ligadaPor)})` : '') + '.';
    if (a.ultima) texto += ` Última vez: ${esc(dataHora(a.ultima))} — ${esc(a.resultado || '')}`;
  } else {
    texto = 'Busca automática desligada: as notas só entram quando alguém busca aqui.';
  }
  $('#sef-auto-texto').innerHTML = texto;
  // Ligada, o mesmo campo serve para mudar a data de início (13/10): pôr uma data mais
  // antiga faz o sistema importar sozinho o que a SEF ainda tem desde ela.
  $('#sef-auto-ligar').classList.remove('hidden');
  $('#sef-auto-rotulo').textContent = ligada ? 'mudar o início para' : 'importar sozinho as emitidas a partir de';
  $('#sef-auto-ligar-btn').textContent = ligada ? 'Mudar data de início' : 'Ligar busca automática';
  $('#sef-auto-ligar-btn').classList.toggle('primary', !ligada);
  $('#sef-auto-desligar').classList.toggle('hidden', !ligada);
  const campo = $('#sef-auto-desde');
  // Padrão: dia 01 do mês corrente (05/11, Mateus: "puxar somente a partir do dia 01 daquele
  // mês"). Ligada: a data que está valendo.
  campo.value = ligada ? (a.desde || '') : (campo.value || a?.desde || `${isoLocal(new Date()).slice(0, 8)}01`);
}

/**
 * Situação de cada mês na SEF (13/10, pedido da Taís): completo (a SEF já entregou o
 * mês inteiro), em andamento, ou sem movimento. A SEF entrega a nota um dia depois da
 * emissão, então o mês só fecha uns dois dias depois de acabar.
 */
function desenharMesesSef(r) {
  const caixa = $('#sef-meses');
  const meses = r?.meses || [];
  caixa.classList.toggle('hidden', !meses.length);
  if (!meses.length) { caixa.innerHTML = ''; return; }
  const nomeMes = (c) => `${MESES[Number(c.slice(5)) - 1] ?? c.slice(5)}/${c.slice(0, 4)}`;
  const linhas = meses.slice().reverse().map((m) => {
    const notas = `${m.noSistema} nota(s) no sistema` + (m.naCaixa ? ` · <b>${m.naCaixa} na SEF ainda sem importar</b>` : '');
    if (m.semMovimento) return `<span class="mes sem" title="A SEF já entregou o mês inteiro e não veio nenhuma nota.">${nomeMes(m.competencia)}: <b>sem movimento</b></span>`;
    if (m.completo) return `<span class="mes completo" title="A SEF já entregou todas as notas deste mês.">${nomeMes(m.competencia)}: ✓ completo · ${notas}</span>`;
    return `<span class="mes andamento" title="A SEF entrega a nota um dia depois da emissão: o mês fecha uns dois dias depois de acabar.">${nomeMes(m.competencia)}: em andamento · ${notas}</span>`;
  }).join('');
  const ate = r.cobertura?.ate ? `A SEF já entregou tudo o que foi emitido até <b>${dataSef(r.cobertura.ate)}</b>.` : 'Ainda não houve uma consulta completa à SEF desta empresa.';
  caixa.innerHTML = `<div><b>Mês a mês na SEF</b> · ${ate} Ela guarda desde ${dataSef(r.cobertura?.de ?? '')}.</div><div class="linhas">${linhas}</div>`;
}

async function ligarBuscaAutomatica(ligada) {
  if (!estado.empresaId) return;
  const desde = ligada ? $('#sef-auto-desde').value : null;
  if (ligada && !desde) return alerta('Escolha a data de início.');
  try {
    const antes = await api(`/api/empresas/${estado.empresaId}/sef`);
    // A SEF guarda o mês atual e os dois anteriores: antes disso, não tem o que puxar.
    const limite = antes.cobertura?.de ?? isoLocal(new Date(new Date().getFullYear(), new Date().getMonth() - 2, 1));
    if (ligada && desde < limite) {
      const ok = await confirmar({
        titulo: 'A SEF não guarda notas tão antigas',
        corpo: `<p class="dialogo-texto">A SEF só tem as notas desta empresa a partir de <b>${dataSef(limite)}</b>. O que for de antes disso não vem pela busca: tem que subir o XML à mão.</p>`,
        ok: 'Entendi, ligar mesmo assim',
      });
      if (!ok) return;
    }
    await api(`/api/empresas/${estado.empresaId}/sef/automatica`, { method: 'POST', body: JSON.stringify({ ligada, desde }) });
    const r = await api(`/api/empresas/${estado.empresaId}/sef`);
    mostrarBuscaAutomatica(r.automatica);
    desenharMesesSef(r);
  } catch (e) {
    alerta('Não consegui ' + (ligada ? 'ligar' : 'desligar') + ': ' + e.message);
  }
}
$('#sef-auto-ligar-btn').addEventListener('click', () => ligarBuscaAutomatica(true));
$('#sef-auto-desligar').addEventListener('click', () => ligarBuscaAutomatica(false));

$('#btn-sef').addEventListener('click', abrirPainelSef);
$('#sef-fechar').addEventListener('click', () => $('#painel-sef').classList.add('hidden'));

/** Mais que isso num clique só, a tela para e pede para consultar de novo (40 × 50 = 2.000 documentos). */
const SEF_RODADAS_MAX = 40;

$('#form-sef').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const de = $('#sef-de').value, ate = $('#sef-ate').value;
  if (!de || !ate) return alerta('Escolha as duas datas.');
  if (de > ate) return alerta('A data inicial é depois da final.');
  const saida = $('#sef-resultado');
  saida.innerHTML = '';
  $('#sef-consultar').disabled = true;
  // A SEF pode levar alguns segundos por lote e não diz quantos faltam. A roda gira,
  // o relógio anda, e a tela conta os lotes, os documentos e as notas do período que
  // já apareceram. "Parar" encerra depois do lote em andamento e mostra o que já veio
  // (o resto continua na SEF e vem na próxima consulta).
  const inicio = Date.now();
  let recebidos = 0;
  let lotes = 0;
  let doPeriodo = 0;
  let parou = false;
  const texto = () => {
    const seg = Math.round((Date.now() - inicio) / 1000);
    const tempo = seg >= 60 ? `${Math.floor(seg / 60)} min ${String(seg % 60).padStart(2, '0')} s` : `${seg} s`;
    if (!lotes) return `Consultando a SEF… ${tempo}\nConectando e pedindo o primeiro lote.`;
    return `Consultando a SEF… ${tempo}\n${lotes} lote(s) recebido(s) · ${recebidos} documento(s), entre notas e eventos\n`
      + `${doPeriodo} nota(s) emitidas no período até agora\nA SEF entrega de 50 em 50 e não avisa quantos faltam.`;
  };
  const parar = () => { parou = true; };
  mostrarEspera(texto(), { parar, rotuloParar: 'Parar e ver o que já veio' });
  const relogio = setInterval(() => mostrarEspera(texto()), 1000);
  try {
    const certificadoId = $('#sef-cert').classList.contains('hidden') ? null : $('#sef-cert').value || null;
    let r;
    let consultou = false;
    let canceladas = 0;
    let rodadas = 0;
    do {
      r = await api(`/api/empresas/${estado.empresaId}/sef/consultar`, { method: 'POST', body: JSON.stringify({ de, ate, certificadoId }) });
      rodadas++;
      consultou = consultou || r.download.consultou;
      if (r.download.consultou) lotes++;
      recebidos += r.download.documentos;
      doPeriodo = r.notas.length;
      canceladas += r.canceladasAplicadas || 0;
      mostrarEspera(texto());
    } while (r.download.temMais && !r.download.erro && rodadas < SEF_RODADAS_MAX && !parou);
    sefNotas = r.notas;
    const d = r.download;
    const avisos = [];
    if (d.erro) avisos.push(`<div class="aviso">${esc(d.erro)}</div>`);
    if (consultou && !d.erro) {
      const quanto = recebidos ? `A SEF mandou ${recebidos} documento(s) novo(s).` : 'Nada novo na SEF desde a última consulta.';
      const depois = d.temMais
        ? (parou ? ' Você parou a busca: o resto continua na SEF e vem quando apertar Consultar de novo.' : ' Ainda tem mais na SEF: aperte Consultar de novo para baixar o resto.')
        : (d.liberadaEm ? ` Próxima consulta à SEF liberada a partir de ${dataHora(d.liberadaEm)}.` : '');
      const cert = d.certificado ? ` Certificado aceito pela SEF para esta empresa: ${d.certificado}.` : '';
      avisos.push(`<p class="tiny">${esc(quanto + depois + cert)} (${Math.round((Date.now() - inicio) / 1000)} s)</p>`);
    } else if (!consultou && !d.erro) {
      avisos.push(`<p class="tiny">${esc(d.frase)}${d.liberadaEm ? ` Liberada a partir de ${esc(dataHora(d.liberadaEm))}.` : ''}</p>`);
    }
    if (canceladas) avisos.push(`<div class="aviso"><b>${canceladas} nota(s) que já estavam no sistema foram canceladas na SEF</b> e foram marcadas como canceladas.</div>`);
    const novas = sefNotas.filter((n) => !n.noSistema);
    const periodo = `${dataSef(de)} a ${dataSef(ate)}`;
    // O período inteiro já veio da SEF? (13/10: "que ele me avise que não tem movimento")
    const cob = r.cobertura;
    const inteiro = cob && cob.ate && de >= cob.de && ate <= cob.ate;
    const falta = !cob || !cob.ate ? 'A SEF ainda não entregou tudo desta empresa; consulte de novo depois.'
      : de < cob.de ? `A SEF só guarda as notas desta empresa a partir de ${dataSef(cob.de)}.`
      : ate > cob.ate ? `A SEF entrega a nota um dia depois da emissão: tudo o que foi emitido até ${dataSef(cob.ate)} já veio; o resto do período ainda pode chegar.` : '';
    const resumo = sefNotas.length
      ? `<p><b>${sefNotas.length} nota(s) emitidas de ${periodo}</b>${sefNotas.length - novas.length ? `, ${sefNotas.length - novas.length} já no sistema` : ''}.</p>`
        + (inteiro ? '<p class="tiny">✓ Período completo: a SEF já mandou todas as notas dele.</p>' : falta ? `<p class="tiny">⚠ ${esc(falta)}</p>` : '')
      : inteiro
        ? `<div class="sem-movimento"><b>Sem movimento:</b> a SEF não tem nenhuma nota desta empresa emitida de ${periodo}. O período já veio inteiro.</div>`
        : `<p>Nenhuma nota emitida de ${periodo} no que a SEF mandou até agora.</p>${falta ? `<p class="tiny">⚠ ${esc(falta)}</p>` : ''}`;
    const tabela = sefNotas.length ? `<div class="scroll sef-lista"><table>
        <thead><tr><th>Emissão</th><th>Número</th><th>Fornecedor</th><th class="num">Valor</th><th></th></tr></thead>
        <tbody>${sefNotas.map((n) => `<tr>
          <td>${esc(dataSef(String(n.emissao || '').slice(0, 10)))}</td><td class="mono">${esc(n.numero || '')}</td>
          <td>${esc(n.fornecedor || '')}</td><td class="num">${n.valor != null ? moeda(n.valor) : ''}</td>
          <td>${n.noSistema ? '<span class="tag">já no sistema</span>' : '<span class="tag ok">nova</span>'}${n.cancelada ? ' <span class="tag dan">cancelada na SEF</span>' : ''}</td></tr>`).join('')}</tbody>
      </table></div>` : '';
    const botao = novas.length
      ? `<div class="sef-acoes"><button class="btn primary" type="button" id="sef-importar">Importar ${novas.length} nota(s) nova(s)</button></div>` : '';
    saida.innerHTML = avisos.join('') + resumo + tabela + botao;
    // Depois de consultar, a linha mês a mês e a busca automática se atualizam.
    api(`/api/empresas/${estado.empresaId}/sef`).then((info) => { desenharMesesSef(info); mostrarBuscaAutomatica(info.automatica); }).catch(() => {});
  } catch (e) {
    saida.innerHTML = `<div class="aviso">${esc(e.message)}</div>`;
  } finally {
    clearInterval(relogio);
    esconderEspera();
    $('#sef-consultar').disabled = false;
  }
});

$('#sef-resultado').addEventListener('click', async (ev) => {
  if (!ev.target.closest('#sef-importar')) return;
  if (importando) return alerta('Já existe uma importação em andamento. Espere ela terminar.');
  const chaves = sefNotas.filter((n) => !n.noSistema).map((n) => n.chave);
  if (!chaves.length) return;
  const empresaDoEnvio = estado.empresaId;
  const envioId = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + '-' + Math.random().toString(36).slice(2));
  const tot = { importadas: 0, duplicadas: 0, duplicadasTratadas: 0, eventos: 0, recusadas: 0 };
  const linhas = [];
  let canceladas = 0;
  const log = $('#log-import');
  log.classList.remove('hidden');
  $('#painel-sef').classList.add('hidden');
  travarImportacao(true);
  log.textContent = `importando da SEF… 0 de ${chaves.length}`;
  mostrarEspera(`Importando da SEF… 0 de ${chaves.length} nota(s)\nCada nota já entra com os padrões aplicados.`);
  try {
    for (let i = 0; i < chaves.length; i += TAMANHO_LOTE_IMPORT) {
      const fatia = chaves.slice(i, i + TAMANHO_LOTE_IMPORT);
      try {
        const r = await api(`/api/empresas/${empresaDoEnvio}/sef/importar`, { method: 'POST', body: JSON.stringify({ chaves: fatia, envio: envioId }) });
        tot.importadas += r.importadas; tot.duplicadas += r.duplicadas;
        tot.duplicadasTratadas += r.duplicadasTratadas ?? 0; tot.eventos += r.eventos ?? 0; tot.recusadas += r.recusadas;
        canceladas += r.canceladas ?? 0;
        linhas.push(...r.arquivos);
      } catch (e) {
        tot.recusadas += fatia.length;
        linhas.push(...fatia.map((c) => ({ arquivo: `nota ${c}`, status: 'recusada', motivo: 'o envio falhou: ' + e.message })));
      }
      log.textContent = `importando da SEF… ${Math.min(i + TAMANHO_LOTE_IMPORT, chaves.length)} de ${chaves.length}`;
      mostrarEspera(`Importando da SEF… ${Math.min(i + TAMANHO_LOTE_IMPORT, chaves.length)} de ${chaves.length} nota(s)`);
    }
    log.textContent = textoResultadoImportacao(chaves.length, tot, linhas)
      + (canceladas ? `\n\n${canceladas} nota(s) importada(s) já vieram canceladas pela SEF e foram marcadas como canceladas.` : '');
    await carregarCompetencias();
    await carregarImportacoes();
    await carregarNotas();
  } catch (e) {
    log.textContent = 'falhou: ' + e.message;
  } finally {
    esconderEspera();
    travarImportacao(false);
  }
});

$('#cap-testar').addEventListener('click', async () => {
  const certificadoId = $('#cap-cert-teste').value;
  if (!certificadoId) return;
  const saida = $('#cap-teste-resultado');
  saida.textContent = 'conectando na SEF…';
  $('#cap-testar').disabled = true;
  try {
    const r = await api('/api/captura/testar', { method: 'POST', body: JSON.stringify({ certificadoId }) });
    saida.innerHTML = `${r.ok ? '<span class="tag ok">OK</span>' : '<span class="tag dan">não conectou</span>'} ${esc(r.detalhe)}`
      + (r.diagnostico?.length ? `<pre class="cap-diag">${esc(r.diagnostico.join('\n'))}</pre>` : '');
  } catch (e) {
    saida.innerHTML = `<span class="tag dan">erro</span> ${esc(e.message)}`;
  } finally {
    $('#cap-testar').disabled = false;
  }
});

/* ---- Campo de data no formato brasileiro (01/10) ----
   O <input type="date"> mostra o formato e o calendário no idioma do Chrome de quem
   usa: no Chrome em inglês aparecia mm/dd/aaaa e os meses em inglês. Aqui cada campo
   de data ganha uma caixa de texto dd/mm/aaaa (digita só os números) e um calendário
   em português. O campo original continua existindo, escondido, com o valor em
   AAAA-MM-DD: o resto do código lê e escreve nele como sempre, e recebe o 'change'. */
const MESES_BR = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const DIAS_BR = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
const valorNativo = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');

function isoParaBr(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
  return m ? `${m[3]}/${m[2]}/${m[1]}` : '';
}
function brParaIso(br) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(br || '');
  if (!m) return null;
  const d = new Date(+m[3], +m[2] - 1, +m[1]);
  if (d.getFullYear() !== +m[3] || d.getMonth() !== +m[2] - 1 || d.getDate() !== +m[1]) return null;
  return `${m[3]}-${m[2]}-${m[1]}`;
}

let calAberto = null;
function fecharCalendario() {
  calAberto?.remove();
  calAberto = null;
}
document.addEventListener('mousedown', (ev) => {
  if (calAberto && !calAberto.contains(ev.target) && !ev.target.closest('.data-br-btn')) fecharCalendario();
});
document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') fecharCalendario(); });

function campoDataBr(orig) {
  if (orig.dataset.dataBr) return;
  orig.dataset.dataBr = '1';
  const caixa = document.createElement('span');
  caixa.className = 'data-br';
  const txt = document.createElement('input');
  txt.type = 'text';
  txt.inputMode = 'numeric';
  txt.placeholder = 'dd/mm/aaaa';
  txt.maxLength = 10;
  txt.autocomplete = 'off';
  txt.style.cssText = orig.style.cssText;
  txt.setAttribute('aria-label', document.querySelector(`label[for="${orig.id}"]`)?.textContent?.trim() || 'data');
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'data-br-btn';
  btn.title = 'Abrir o calendário';
  btn.setAttribute('aria-label', 'Abrir o calendário');
  btn.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="12" rx="2" fill="none" stroke="currentColor"/><path d="M1.5 6h13M5 1v3M11 1v3" stroke="currentColor"/></svg>';
  orig.parentNode.insertBefore(caixa, orig);
  caixa.append(txt, btn, orig);
  orig.style.display = 'none';
  // O rótulo "for" aponta para o campo escondido: clicar nele foca a caixa de texto.
  document.querySelector(`label[for="${orig.id}"]`)?.addEventListener('click', (ev) => { ev.preventDefault(); txt.focus(); });

  // Quem escreve no campo original (limpar datas, período padrão) atualiza a caixa.
  Object.defineProperty(orig, 'value', {
    configurable: true,
    get() { return valorNativo.get.call(orig); },
    set(v) { valorNativo.set.call(orig, v); txt.value = isoParaBr(valorNativo.get.call(orig)); txt.classList.remove('invalida'); },
  });
  txt.value = isoParaBr(orig.value);

  const gravar = (iso) => {
    txt.classList.remove('invalida');
    if (iso === valorNativo.get.call(orig)) { txt.value = isoParaBr(iso); return; }
    valorNativo.set.call(orig, iso);
    txt.value = isoParaBr(iso);
    orig.dispatchEvent(new Event('input', { bubbles: true }));
    orig.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const confirmar = () => {
    const t = txt.value.trim();
    if (!t) return gravar('');
    const iso = brParaIso(t);
    if (!iso) { txt.classList.add('invalida'); txt.title = 'Data inválida: use dd/mm/aaaa'; return; }
    txt.title = '';
    gravar(iso);
  };
  txt.addEventListener('input', () => {
    // Só números; as barras entram sozinhas: 01092026 → 01/09/2026.
    const n = txt.value.replace(/\D/g, '').slice(0, 8);
    txt.value = n.length > 4 ? `${n.slice(0, 2)}/${n.slice(2, 4)}/${n.slice(4)}` : n.length > 2 ? `${n.slice(0, 2)}/${n.slice(2)}` : n;
    txt.classList.remove('invalida');
    if (n.length === 8) confirmar();
  });
  txt.addEventListener('blur', confirmar);
  txt.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') confirmar(); });

  btn.addEventListener('click', () => {
    if (calAberto && calAberto.dataset.dono === orig.id) return fecharCalendario();
    fecharCalendario();
    const atual = valorNativo.get.call(orig);
    const base = atual ? new Date(atual + 'T12:00:00') : new Date();
    let ano = base.getFullYear(), mes = base.getMonth();
    const pop = document.createElement('div');
    pop.className = 'cal-pop';
    pop.dataset.dono = orig.id;
    const desenhar = () => {
      const hoje = isoLocalData(new Date());
      const sel = valorNativo.get.call(orig);
      const min = orig.min || '';
      const max = orig.max || '';
      const primeiro = new Date(ano, mes, 1).getDay();
      const dias = new Date(ano, mes + 1, 0).getDate();
      let h = `<div class="cal-topo"><button type="button" data-cal="-1" aria-label="Mês anterior">‹</button>
        <b>${MESES_BR[mes][0].toUpperCase() + MESES_BR[mes].slice(1)} de ${ano}</b><button type="button" data-cal="1" aria-label="Próximo mês">›</button></div>
        <div class="cal-grade">${DIAS_BR.map((d) => `<span class="cal-dia-sem">${d}</span>`).join('')}`;
      for (let i = 0; i < primeiro; i++) h += '<span></span>';
      for (let d = 1; d <= dias; d++) {
        const iso = `${ano}-${String(mes + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        const fora = (min && iso < min) || (max && iso > max);
        h += `<button type="button" data-dia="${iso}" class="${iso === sel ? 'sel' : ''}${iso === hoje ? ' hoje' : ''}"${fora ? ' disabled' : ''}>${d}</button>`;
      }
      h += '</div><div class="cal-rodape"><button type="button" data-cal="hoje">Hoje</button><button type="button" data-cal="limpar">Limpar</button></div>';
      pop.innerHTML = h;
    };
    pop.addEventListener('click', (ev) => {
      const b = ev.target.closest('button');
      if (!b || b.disabled) return;
      if (b.dataset.dia) { gravar(b.dataset.dia); fecharCalendario(); txt.focus(); return; }
      if (b.dataset.cal === 'hoje') { gravar(isoLocalData(new Date())); fecharCalendario(); return; }
      if (b.dataset.cal === 'limpar') { gravar(''); fecharCalendario(); return; }
      mes += Number(b.dataset.cal);
      if (mes < 0) { mes = 11; ano--; }
      if (mes > 11) { mes = 0; ano++; }
      desenhar();
    });
    desenhar();
    document.body.appendChild(pop);
    const r = txt.getBoundingClientRect();
    const largura = pop.offsetWidth;
    pop.style.top = `${r.bottom + window.scrollY + 4}px`;
    pop.style.left = `${Math.max(8, Math.min(r.left + window.scrollX, window.scrollX + document.documentElement.clientWidth - largura - 8))}px`;
    calAberto = pop;
  });
}

function isoLocalData(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

document.querySelectorAll('input[type="date"]').forEach(campoDataBr);


/* ---- Antecipação e DIFAL (09/10, combinado na reunião de 25/09) ----
   O sistema separa as notas candidatas do mês; ela abre o PDF ao lado, marca se fica
   ou não fica, e tira o relatório para o cliente (resumo + PDF de cada nota que fica).
   Sem cálculo de guia por enquanto. */
const ap = { tipo: 'antecipacao', competencia: '', ultimo: null, notaAberta: null, itc: {}, calculando: false };

async function abrirApuracao() {
  if (!estado.empresaId) return;
  if (!estado.competencias.length) await carregarCompetencias();
  const comps = estado.competencias.map((c) => c.competencia);
  // O mês que se fecha é o anterior: é ele que vem primeiro, se tiver nota - a não ser que
  // lá em cima esteja escolhido um mês (05/11): aí vale o de cima.
  const h = new Date();
  const anterior = `${new Date(h.getFullYear(), h.getMonth() - 1, 1).getFullYear()}-${String(new Date(h.getFullYear(), h.getMonth() - 1, 1).getMonth() + 1).padStart(2, '0')}`;
  ap.competencia = mesDoTopo(comps, ap.competencia, comps.includes(anterior) ? anterior : (comps[0] ?? ''));
  $('#ap-competencia').innerHTML = comps.length
    ? comps.map((c) => `<option value="${c}">${MESES[Number(c.slice(5)) - 1] ?? c.slice(5)} de ${c.slice(0, 4)}</option>`).join('')
    : '<option value="">nenhuma nota importada</option>';
  $('#ap-competencia').value = ap.competencia;
  ap.notaAberta = null;
  mostrarPdfApuracao(null);
  await carregarApuracao();
}

async function carregarApuracao() {
  const corpo = $('#tbl-apuracao tbody');
  const [cab, pe] = [$('#tbl-apuracao thead'), $('#tbl-apuracao tfoot')];
  if (!estado.empresaId || !ap.competencia) {
    cab.innerHTML = pe.innerHTML = '';
    corpo.innerHTML = '<tr><td class="vazio">Importe notas desta empresa para usar esta tela.</td></tr>';
    return;
  }
  corpo.innerHTML = '<tr><td class="vazio">procurando as notas…</td></tr>';
  const pedido = `${estado.empresaId}|${ap.tipo}|${ap.competencia}`;
  if (ap.pedido !== pedido) ap.itc = {};
  ap.pedido = pedido;
  try {
    const r = await api(`/api/empresas/${estado.empresaId}/apuracao/${ap.tipo}?competencia=${ap.competencia}`);
    if (ap.pedido !== pedido) return;
    ap.ultimo = r;
    desenharApuracao();
  } catch (e) {
    corpo.innerHTML = `<tr><td class="vazio">Não consegui montar a lista (${esc(e.message)}).</td></tr>`;
  }
}

function desenharApuracao() {
  const r = ap.ultimo;
  if (!r) return;
  const [cab, corpo, pe] = [$('#tbl-apuracao thead'), $('#tbl-apuracao tbody'), $('#tbl-apuracao tfoot')];
  // DIFAL no ITC (09/11), e na antecipação também (16/12, Taís), para quem pode marcar as notas.
  const comItc = pode('notas.editar_escrituracao');
  const nomeItc = ap.tipo === 'difal' ? 'DIFAL' : 'Antecipação';
  $$('.ap-itc').forEach((e) => e.classList.toggle('hidden', !comItc));
  $('#tbl-apuracao').classList.toggle('com-itc', comItc);
  $('#ap-criterio').innerHTML = `<b>Quais notas aparecem:</b> ${esc(r.criterio.descricao)}. Conta o CFOP de entrada que você deu ao item.`;
  $('#ap-aviso').classList.toggle('hidden', !r.aviso);
  $('#ap-aviso').textContent = r.aviso ? `⚠ ${r.aviso}` : '';
  const t = r.totais;
  const chip = (texto, ruim) => `<span class="${ruim ? 'ruim' : 'ok'}">${texto}</span>`;
  $('#ap-placar').innerHTML = t.notas ? [
    `<span>${t.notas} nota(s) candidata(s)</span>`,
    chip(`✓ ${t.fica} ficam`, false), `<span>✗ ${t.sai} não ficam</span>`, chip(`${t.conferir} a conferir`, t.conferir > 0),
    `<span>Das que ficam: valor contábil <b>R$ ${moeda(t.valorContabilFica)}</b> · ICMS da nota <b>R$ ${moeda(t.icmsFica)}</b></span>`,
    ...(comItc ? [itcPlacar()] : []),
  ].join('') : '';
  if (!r.notas.length) {
    cab.innerHTML = pe.innerHTML = '';
    corpo.innerHTML = `<tr><td class="vazio">${r.aviso && r.totais.notas === 0 && /não é do Simples/.test(r.aviso) ? 'Sem antecipação para esta empresa.' : 'Nenhuma nota do mês se enquadra.'}</td></tr>`;
    return;
  }
  const podeMarcar = pode('notas.editar_escrituracao');
  cab.innerHTML = `<tr><th>Nota</th><th>Fornecedor</th><th class="num">Alíq.</th><th class="num">Valor contábil</th><th class="num">ICMS da nota</th>${comItc ? `<th class="num">${nomeItc} (ITC)</th>` : ''}<th>Fica?</th></tr>`;
  corpo.innerHTML = r.notas.map((n) => `<tr data-ap-nota="${esc(n.notaId)}" class="${n.situacao === 'fica' ? 'ap-fica' : n.situacao === 'sai' ? 'ap-sai' : ''}${ap.notaAberta === n.notaId ? ' ap-aberta' : ''}">
      <td class="mono">${esc(n.numero)}<span class="porque">${esc(dataCurta(n.emissao))}</span></td>
      <td class="ap-forn">${esc(n.fornecedor ?? '')}<span class="porque">${esc(n.uf ?? '')} · CFOP ${esc(n.cfops.join(', '))} · ${n.itens.length} item(ns) entram${n.semIcmsNaNota ? ` · sem ICMS na nota (Simples), considerado 12%` : ''}${n.foraPelaAliquota ? ` · ${n.foraPelaAliquota} com outra alíquota ficam de fora` : ''}</span></td>
      <td class="num">${esc(n.aliquotas.map((a) => a + '%').join(', '))}</td>
      <td class="num">${moeda(n.valorContabil)}</td>
      <td class="num">${moeda(n.icms)}</td>
      ${comItc ? `<td class="num">${itcCelula(n.notaId)}</td>` : ''}
      <td class="ap-acoes">
        <button type="button" class="btn sm${n.situacao === 'fica' ? ' on' : ''}" data-ap-marcar="fica" ${podeMarcar ? '' : 'disabled'} title="Esta nota entra">✓ Fica</button>
        <button type="button" class="btn sm${n.situacao === 'sai' ? ' on nao' : ''}" data-ap-marcar="sai" ${podeMarcar ? '' : 'disabled'} title="Esta nota não entra">✗ Não</button>
        ${n.marcadoPor ? `<span class="porque">${esc(n.marcadoPor)}</span>` : ''}
      </td></tr>`).join('');
  const totItc = Object.values(ap.itc).filter((x) => x.total).reduce((s, x) => s + x.total.total, 0);
  pe.innerHTML = `<tr><th colspan="3">Total · ${t.notas} nota(s)</th><th class="num">${moeda(t.valorContabil)}</th><th class="num">${moeda(t.icms)}</th>${comItc ? `<th class="num">${totItc ? moeda(Math.round(totItc * 100) / 100) : ''}</th>` : ''}<th></th></tr>`;
}

/* DIFAL no ITC (09/11): o resultado de cada nota fica só na tela (ap.itc), não é gravado. */
function itcCelula(notaId) {
  const x = ap.itc[notaId];
  if (!x) return '';
  if (x.calculando) return '<span class="porque">calculando…</span>';
  if (x.erro) return `<span class="porque" title="${esc(x.erro)}">⚠ não calculou</span>`;
  // Sem ICMS na nota (Simples, considerado 12%) o ITC deduz o ICMS de 12%: não é diferença.
  const icmsDiferente = !x.itens?.some((i) => i.semIcms) && Math.abs(x.total.icmsItc - x.total.icmsNota) >= 0.01;
  return `<b>${moeda(x.total.total)}</b>${icmsDiferente
    ? `<span class="porque" title="O ITC deduziu ICMS de ${moeda(x.total.icmsItc)} (a nota tem ${moeda(x.total.icmsNota)}): o simulador põe o IPI na base do ICMS próprio">ICMS ${moeda(x.total.icmsItc)}</span>` : ''}`;
}
function itcPlacar() {
  const feitas = Object.values(ap.itc).filter((x) => x.total);
  if (ap.calculando) return `<span>Calculando no ITC: nota ${ap.calculando}</span>`;
  if (!feitas.length) return '';
  const total = Math.round(feitas.reduce((s, x) => s + x.total.total, 0) * 100) / 100;
  return `<span>${ap.tipo === 'difal' ? 'DIFAL' : 'Antecipação'} no ITC (${feitas.length} nota(s), interna ${esc(String(feitas[0].aliquotaInterna).replace('.', ','))}%): <b>R$ ${moeda(total)}</b></span>`;
}

$('#ap-itc')?.addEventListener('click', async () => {
  const r = ap.ultimo;
  if (!r || ap.calculando) return;
  const fica = r.notas.filter((n) => n.situacao === 'fica');
  if (!fica.length) return alerta('Marque com “✓ Fica” as notas que entram e depois calcule no ITC.');
  const interna = Number(String($('#ap-interna').value).replace(',', '.'));
  if (!(interna >= 1 && interna <= 40)) return alerta('Alíquota interna inválida.');
  const pedido = ap.pedido;
  $('#ap-itc').disabled = true;
  let erros = 0, parou = false;
  for (const [i, n] of fica.entries()) {
    if (ap.pedido !== pedido) break;
    ap.calculando = `${i + 1} de ${fica.length}`;
    ap.itc[n.notaId] = { calculando: true };
    desenharApuracao();
    try {
      ap.itc[n.notaId] = await api(`/api/empresas/${estado.empresaId}/apuracao/${ap.tipo}/itc`, {
        method: 'POST', body: JSON.stringify({ competencia: ap.competencia, notaId: n.notaId, aliquotaInterna: interna }),
      });
    } catch (e) {
      ap.itc[n.notaId] = { erro: e.message };
      erros++;
      // Falta de configuração ou login recusado vale para todas: para na primeira.
      if (/configurad|usuário ou a senha|segundo fator/.test(e.message)) { parou = true; alerta(e.message); break; }
    }
  }
  ap.calculando = false;
  $('#ap-itc').disabled = false;
  desenharApuracao();
  if (erros && !parou) alerta(`${erros} nota(s) não calcularam no ITC. Passe o mouse no aviso da linha para ver o motivo.`);
});

/*
 * Tabela do ITC (02/12, Taís: "o valor do imposto fechou, mas eu precisaria da tabelinha
 * também" para mandar ao cliente). Abre uma folha com o cálculo de cada item das notas
 * calculadas, para imprimir ou salvar em PDF. Nada é gravado.
 */
$('#ap-itc-tabela')?.addEventListener('click', () => {
  const r = ap.ultimo;
  const feitas = (r?.notas ?? []).filter((n) => ap.itc[n.notaId]?.total);
  if (!feitas.length) return alerta('Calcule no ITC antes: marque as notas que ficam e clique em "Calcular no ITC".');
  const empresa = estado.empresas?.find?.((e) => e.id === estado.empresaId)?.razao_social ?? '';
  const mes = ap.competencia ? `${MESES[Number(ap.competencia.slice(5)) - 1] ?? ap.competencia.slice(5)} de ${ap.competencia.slice(0, 4)}` : '';
  const pct = (v) => `${String(v).replace('.', ',')}%`;
  const blocos = feitas.map((n) => {
    const x = ap.itc[n.notaId];
    // 04/12 (Taís): o total da nota também nas colunas de base, ICMS próprio, IPI e base do DIFAL.
    const somaItc = (k) => Math.round(x.itens.reduce((s, i) => s + Number(i[k] ?? 0), 0) * 100) / 100;
    return `<h2>NF ${esc(n.numero)} · ${esc(dataCurta(n.emissao))} · ${esc(n.fornecedor ?? '')}${n.uf ? ` (${esc(n.uf)})` : ''}</h2>
      <table><thead><tr><th>Item</th><th>Descrição</th><th>Alíq. inter.</th><th>Base ICMS</th><th>ICMS próprio</th><th>IPI</th><th>Base DIFAL</th><th>DIFAL</th><th>FCP</th><th>Total</th></tr></thead>
      <tbody>${x.itens.map((i) => `<tr><td>${i.nItem}</td><td>${esc(i.descricao)}</td><td class="n">${pct(i.aliquota)}${i.semIcms ? ' *' : ''}</td><td class="n">${moeda(i.baseIcms)}</td><td class="n">${moeda(i.icmsProprio)}</td><td class="n">${moeda(i.ipi)}</td><td class="n">${moeda(i.baseDifal)}</td><td class="n">${moeda(i.difal)}</td><td class="n">${moeda(i.fcp)}</td><td class="n"><b>${moeda(i.total)}</b></td></tr>`).join('')}</tbody>
      <tfoot><tr><th colspan="3">Total da nota</th><th class="n">${moeda(somaItc('baseIcms'))}</th><th class="n">${moeda(somaItc('icmsProprio'))}</th><th class="n">${moeda(somaItc('ipi'))}</th><th class="n">${moeda(somaItc('baseDifal'))}</th><th class="n">${moeda(x.total.difal)}</th><th class="n">${moeda(x.total.fcp)}</th><th class="n">${moeda(x.total.total)}</th></tr></tfoot></table>${x.itens.some((i) => i.semIcms) ? '<div class="sub">* Nota sem ICMS destacado (fornecedor do Simples de fora do estado): calculado com a alíquota interestadual de 12%.</div>' : ''}`;
  }).join('');
  const total = Math.round(feitas.reduce((s, n) => s + ap.itc[n.notaId].total.total, 0) * 100) / 100;
  const w = window.open('', '_blank');
  if (!w) return alerta('O navegador bloqueou a janela. Libere as janelas deste site e clique de novo.');
  w.document.write(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>${ap.tipo === 'difal' ? 'DIFAL' : 'Antecipação'} ${esc(empresa)} ${esc(mes)}</title>
    <style>body{font:12px/1.4 Arial,sans-serif;color:#111;margin:24px}h1{font-size:16px;margin:0 0 4px}h2{font-size:13px;margin:18px 0 6px}
    .sub{color:#555;margin-bottom:10px}table{border-collapse:collapse;width:100%}th,td{border:1px solid #bbb;padding:4px 6px;text-align:left}
    th{background:#f1f5f9}.n{text-align:right;white-space:nowrap}.tot{margin-top:18px;font-size:14px}@media print{button{display:none}}</style></head><body>
    <button onclick="print()" style="float:right">Imprimir / salvar PDF</button>
    <h1>Cálculo ${ap.tipo === 'difal' ? 'do DIFAL' : 'da antecipação do ICMS'} — ${esc(empresa)}</h1>
    <div class="sub">${esc(mes)} · alíquota interna ${pct(ap.itc[feitas[0].notaId].aliquotaInterna)} · calculado no simulador do ITC</div>
    ${blocos}
    <div class="tot">Total ${ap.tipo === 'difal' ? 'do DIFAL' : 'da antecipação'} a recolher (${feitas.length} nota${feitas.length === 1 ? '' : 's'}): <b>R$ ${moeda(total)}</b></div>
    </body></html>`);
  w.document.close();
});

function mostrarPdfApuracao(notaId) {
  const fr = $('#ap-iframe');
  $('#ap-pdf-vazio').classList.toggle('hidden', !!notaId);
  fr.classList.toggle('hidden', !notaId);
  $('#ap-zoom').classList.toggle('hidden', !notaId);
  if (notaId) {
    const url = `/api/notas/${encodeURIComponent(notaId)}/danfe?imprimir=0`;
    fr.src = url;
    $('#ap-zoom-aba').href = url;
  } else fr.removeAttribute('src');
}

/*
 * Zoom na nota do DIFAL (05/11, Taís: "não dá para ver os valores direito"). A nota é uma
 * página do próprio sistema, então dá para aumentar o texto dela; "Nota maior" dá mais
 * espaço para ela e menos para a lista. O zoom escolhido vale para as próximas notas.
 */
let zoomApuracao = 1;
try { zoomApuracao = Number(localStorage.getItem('alfa-zoom-difal')) || 1; } catch { zoomApuracao = 1; }
function aplicarZoomApuracao() {
  $('#ap-zoom-valor').textContent = `${Math.round(zoomApuracao * 100)}%`;
  try {
    const doc = $('#ap-iframe').contentDocument;
    if (doc?.documentElement) doc.documentElement.style.zoom = String(zoomApuracao);
  } catch { /* outra origem: sem zoom */ }
}
$('#ap-iframe')?.addEventListener('load', aplicarZoomApuracao);
$('#ap-zoom')?.addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-ap-zoom]');
  if (!b) return;
  const acao = b.dataset.apZoom;
  if (acao === 'larga') {
    const larga = $('#ap-corpo').classList.toggle('larga');
    b.textContent = larga ? '⇔ Lista maior' : '⇔ Nota maior';
    return;
  }
  zoomApuracao = Math.min(2.5, Math.max(0.6, Math.round((zoomApuracao + (acao === '+' ? 0.15 : -0.15)) * 100) / 100));
  try { localStorage.setItem('alfa-zoom-difal', String(zoomApuracao)); } catch { /* sem problema */ }
  aplicarZoomApuracao();
});

$('#tbl-apuracao')?.addEventListener('click', async (ev) => {
  const tr = ev.target.closest('tr[data-ap-nota]');
  if (!tr) return;
  const id = tr.dataset.apNota;
  const b = ev.target.closest('[data-ap-marcar]');
  if (b) {
    const n = ap.ultimo.notas.find((x) => x.notaId === id);
    // Clicar de novo no que já está marcado volta para "a conferir".
    const situacao = n.situacao === b.dataset.apMarcar ? null : b.dataset.apMarcar;
    try {
      await api(`/api/empresas/${estado.empresaId}/apuracao/${ap.tipo}/${id}`, { method: 'PUT', body: JSON.stringify({ situacao }) });
    } catch (e) {
      return alerta(`Não consegui marcar: ${e.message}`);
    }
    n.situacao = situacao ?? 'conferir';
    n.marcadoPor = situacao ? (estado.eu?.nome ?? null) : null;
    const t = ap.ultimo.totais;
    const fica = ap.ultimo.notas.filter((x) => x.situacao === 'fica');
    t.fica = fica.length;
    t.sai = ap.ultimo.notas.filter((x) => x.situacao === 'sai').length;
    t.conferir = ap.ultimo.notas.filter((x) => x.situacao === 'conferir').length;
    t.valorContabilFica = Math.round(fica.reduce((s, x) => s + x.valorContabil, 0) * 100) / 100;
    t.icmsFica = Math.round(fica.reduce((s, x) => s + x.icms, 0) * 100) / 100;
    // Marcou: abre a próxima a conferir, para seguir o fluxo sem procurar.
    if (situacao) {
      const prox = ap.ultimo.notas.find((x) => x.situacao === 'conferir');
      if (prox) { ap.notaAberta = prox.notaId; mostrarPdfApuracao(prox.notaId); }
    }
    desenharApuracao();
    return;
  }
  ap.notaAberta = id;
  mostrarPdfApuracao(id);
  desenharApuracao();
});

$$('#ap-tipo button').forEach((b) => b.addEventListener('click', () => {
  ap.tipo = b.dataset.ap;
  $$('#ap-tipo button').forEach((x) => x.classList.toggle('on', x === b));
  ap.notaAberta = null;
  mostrarPdfApuracao(null);
  carregarApuracao();
}));

$('#ap-competencia')?.addEventListener('change', (ev) => {
  ap.competencia = ev.target.value;
  ap.notaAberta = null;
  mostrarPdfApuracao(null);
  carregarApuracao();
});

$('#ap-relatorio')?.addEventListener('click', async () => {
  const r = ap.ultimo;
  if (!estado.empresaId || !ap.competencia || !r) return alerta('Escolha a empresa e o mês.');
  if (!r.totais.fica) return alerta('Nenhuma nota marcada com “✓ Fica” neste mês. Marque as notas que entram e tire o relatório.');
  if (r.totais.conferir) {
    const ok = await confirmar({
      titulo: 'Ainda tem nota a conferir',
      corpo: `<p class="dialogo-texto">${r.totais.conferir} nota(s) ainda não foram marcadas. O relatório sai só com as ${r.totais.fica} que ficam.</p>`,
      ok: 'Tirar o relatório assim mesmo',
    });
    if (!ok) return;
  }
  window.open(`/api/empresas/${estado.empresaId}/apuracao/${ap.tipo}/relatorio?competencia=${ap.competencia}`, '_blank', 'noopener');
});


/* ---- Assistente (16/10, pedido da Taís no áudio de 15/10) ----
   "se tu colocar a inteligência artificial para eu conversar... eu consigo ir colocando
   os produtos que eu quero que fique como precisa atenção e que eu consiga escrever que
   alguns não têm que mudar porque eles já são automáticos".
   A conversa vai para o servidor, que pergunta à IA. A IA só procura e PROPÕE; cada
   proposta vira marca só no "Confirmar" dela (POST /marcas-produto, com permissão e
   trilha). A conversa fica nesta aba, por empresa, e fica gravada no servidor (19/10)
   para o Mateus revisar: o que ela escreveu, o que a IA procurou e propôs, o que ela
   confirmou ou deixou de lado. O "Ajustar" embaixo de cada resposta grava o que ela
   achou errado, preso àquela resposta. */
const ass = { porEmpresa: new Map(), conversaId: new Map(), ocupado: false };
const ASS_OI = 'Oi! Me diz quais produtos já são automáticos (não precisa olhar) e quais você quer sempre conferir. Pode falar do seu jeito: o produto, o fornecedor ou o código. Eu procuro e te mostro para confirmar.';

function conversaAtual() {
  if (!ass.porEmpresa.has(estado.empresaId)) ass.porEmpresa.set(estado.empresaId, [{ papel: 'assistente', texto: ASS_OI }]);
  return ass.porEmpresa.get(estado.empresaId);
}

function abrirAssistente() {
  if (!estado.empresaId) return alerta('Escolha a empresa primeiro.');
  $('#assistente').classList.remove('hidden');
  $('#ass-empresa').textContent = nomeEmpresaAtual() ?? '';
  desenharAssistente();
  $('#ass-texto').focus();
}

function textoProposta(p) {
  const prod = `<b>${esc(p.produto)}</b> · ${esc(p.fornecedor)} · cód. ${esc(p.codigo)}`;
  const obs = p.observacao ? `<div class="tiny">“${esc(p.observacao)}”</div>` : '';
  if (p.tipo === 'automatico') {
    return `<div><b>Automático</b>: ${prod}</div><div class="tiny">veio ${esc(p.cfopVeio ?? '—')} → fica sempre <b>${esc(p.cfop)}</b> · ${p.itens} ${p.itens === 1 ? 'item' : 'itens'} até hoje</div>${obs}`;
  }
  if (p.tipo === 'atencao') return `<div><b>Sempre conferir</b>: ${prod}</div>${obs}`;
  return `<div><b>Parar de pedir atenção</b>: ${prod}</div>`;
}

function desenharAssistente() {
  const caixa = $('#ass-msgs');
  const conversa = conversaAtual();
  caixa.innerHTML = conversa.map((m, i) => {
    // Classe própria para o balão da IA: "assistente" já é o painel inteiro (position: fixed).
    const balao = `<div class="ass-msg ${m.erro ? 'erro' : m.papel === 'ela' ? 'ela' : 'ia'}">${esc(m.texto)}</div>` + ajusteDaResposta(m, i);
    if (!m.propostas?.length) return balao;
    const pendentes = m.propostas.filter((p) => !p.estado).length;
    return balao + `<div class="ass-propostas">${m.propostas.map((p, j) => `
      <div class="ass-prop ${esc(p.tipo)}">${textoProposta(p)}
        <div class="acoes">${p.estado === 'feito' ? '<span class="feito">✓ Feito</span>'
          : p.estado === 'igual' ? '<span class="feito">✓ Já estava assim</span>'
          : p.estado === 'nao' ? '<span class="tiny">Deixado de lado</span>'
          : p.estado === 'erro' ? `<span class="falhou">${esc(p.erro ?? 'Não deu certo')}</span>${p.semPermissao ? '' : ` <button type="button" class="btn sm" data-ass-ok="${i}:${j}">Tentar de novo</button>`}`
          : `<button type="button" class="btn sm primary" data-ass-ok="${i}:${j}">Confirmar</button>
             <button type="button" class="btn sm" data-ass-nao="${i}:${j}">Agora não</button>`}</div>
      </div>`).join('')}
      ${pendentes > 1 ? `<button type="button" class="btn sm primary" data-ass-todas="${i}">Confirmar as ${pendentes}</button>` : ''}</div>`;
  }).join('') + (ass.ocupado ? '<div class="ass-msg pensando">procurando…</div>' : '');
  caixa.scrollTop = caixa.scrollHeight;
  $('#ass-enviar').disabled = ass.ocupado;
}

/* "Ajustar" (19/10): ela diz o que a IA errou naquela resposta. Fica gravado preso a ela. */
function ajusteDaResposta(m, i) {
  if (m.papel !== 'assistente' || !m.mensagemId) return '';
  const feitos = (m.ajustes ?? []).map((t) => `<div class="ass-ajuste-feito">Ajuste anotado: “${esc(t)}”</div>`).join('');
  if (m.ajustando) {
    return `${feitos}<form class="ass-ajuste" data-ass-ajuste-form="${i}">
      <textarea rows="2" maxlength="1000" placeholder="O que estava errado ou como devia ser?"></textarea>
      <div class="acoes"><button class="btn sm primary">Enviar ajuste</button>
        <button type="button" class="btn sm" data-ass-ajuste-cancela="${i}">Cancelar</button></div>
      ${m.erroAjuste ? `<div class="falhou tiny">${esc(m.erroAjuste)}</div>` : ''}</form>`;
  }
  return `${feitos}<button type="button" class="ass-ajustar" data-ass-ajustar="${i}" title="Dizer o que estava errado nesta resposta">Ajustar</button>`;
}

async function enviarAoAssistente(texto) {
  const empresaId = estado.empresaId;
  const conversa = conversaAtual();
  conversa.push({ papel: 'ela', texto });
  ass.ocupado = true;
  desenharAssistente();
  try {
    // Só o fim da conversa vai para a IA: um dia inteiro de uso não pode travar o painel.
    const mensagens = conversa.filter((m) => !m.erro).slice(-20).map((m) => ({ papel: m.papel, texto: m.texto }));
    const conversaId = ass.conversaId.get(empresaId) || undefined;
    const r = await api(`/api/empresas/${empresaId}/assistente`, { method: 'POST', body: JSON.stringify({ mensagens, conversaId }) });
    if (r.conversaId) ass.conversaId.set(empresaId, r.conversaId);
    conversa.push({ papel: 'assistente', texto: r.texto, propostas: r.propostas ?? [], mensagemId: r.mensagemId });
  } catch (e) {
    if (e.dados?.conversaId) ass.conversaId.set(empresaId, e.dados.conversaId);
    conversa.push({ papel: 'assistente', texto: e.message, erro: true });
  } finally {
    ass.ocupado = false;
    if (estado.empresaId === empresaId) desenharAssistente();
  }
}

async function confirmarProposta(p, mensagemId) {
  try {
    const r = await api(`/api/empresas/${estado.empresaId}/marcas-produto`, {
      method: 'POST',
      body: JSON.stringify({ tipo: p.tipo, cnpj: p.cnpj, codigo: p.codigo, cfopVeio: p.cfopVeio, cfop: p.cfop, observacao: p.observacao, mensagemId: mensagemId || undefined }),
    });
    p.estado = r.mudou ? 'feito' : 'igual';
  } catch (e) {
    p.estado = 'erro';
    p.semPermissao = e.status === 403;
    p.erro = e.status === 403
      ? (p.tipo === 'automatico' ? 'Seu usuário não pode deixar automático (fixar padrão). Peça para quem pode.' : 'Seu usuário não pode marcar produtos.')
      : e.message;
  }
}

/* A nota aberta atrás do painel acompanha o que ela confirmou (bateria 16/10: o CFOP
   fixado só aparecia depois de reabrir a nota, e parecia que não tinha funcionado). */
async function atualizarNotaAberta() {
  const id = estado.notaAberta?.nota?.id;
  if (!id || $('#v2').classList.contains('hidden')) return;
  try {
    estado.notaAberta = await api(`/api/notas/${id}`);
    renderItens();
  } catch { /* fica a da tela; ela reabre se quiser */ }
}

$('#ass-msgs')?.addEventListener('submit', async (ev) => {
  const form = ev.target.closest('[data-ass-ajuste-form]');
  if (!form) return;
  ev.preventDefault();
  const m = conversaAtual()[Number(form.dataset.assAjusteForm)];
  const texto = form.querySelector('textarea').value.trim();
  if (!m || !texto) return;
  form.querySelector('button').disabled = true;
  try {
    await api(`/api/assistente/mensagens/${m.mensagemId}/eventos`, { method: 'POST', body: JSON.stringify({ tipo: 'ajuste', texto }) });
    (m.ajustes ??= []).push(texto);
    m.ajustando = false;
  } catch (e) {
    m.erroAjuste = `Não consegui gravar: ${e.message}`;
  }
  desenharAssistente();
});
$('#ass-msgs')?.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && !ev.shiftKey && ev.target.closest('[data-ass-ajuste-form] textarea')) {
    ev.preventDefault();
    ev.target.closest('form').requestSubmit();
  }
});

$('#btn-assistente')?.addEventListener('click', abrirAssistente);
$('#ass-fechar')?.addEventListener('click', () => $('#assistente').classList.add('hidden'));
$('#ass-form')?.addEventListener('submit', (ev) => {
  ev.preventDefault();
  const t = $('#ass-texto').value.trim();
  if (!t || ass.ocupado) return;
  $('#ass-texto').value = '';
  enviarAoAssistente(t);
});
$('#ass-texto')?.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); $('#ass-form').requestSubmit(); }
});
$('#ass-msgs')?.addEventListener('click', async (ev) => {
  const conversa = conversaAtual();
  const alvo = (attr) => {
    const [i, j] = ev.target.closest(`[${attr}]`).getAttribute(attr).split(':').map(Number);
    return conversa[i]?.propostas?.[j];
  };
  const resposta = (attr) => conversa[Number(ev.target.closest(`[${attr}]`).getAttribute(attr).split(':')[0])];
  if (ev.target.closest('[data-ass-ajustar]')) {
    const m = resposta('data-ass-ajustar');
    m.ajustando = true;
    m.erroAjuste = '';
    desenharAssistente();
    $(`#ass-msgs [data-ass-ajuste-form] textarea`)?.focus();
    return;
  }
  if (ev.target.closest('[data-ass-ajuste-cancela]')) {
    resposta('data-ass-ajuste-cancela').ajustando = false;
    return desenharAssistente();
  }
  if (ev.target.closest('[data-ass-ok]')) {
    const p = alvo('data-ass-ok');
    ev.target.disabled = true;
    await confirmarProposta(p, resposta('data-ass-ok').mensagemId);
    desenharAssistente();
    if (p.estado === 'feito') await atualizarNotaAberta();
    return;
  }
  if (ev.target.closest('[data-ass-nao]')) {
    const p = alvo('data-ass-nao');
    const m = resposta('data-ass-nao');
    p.estado = 'nao';
    // Só registro, para a revisão: se falhar, não incomoda.
    if (m.mensagemId) {
      const { estado: _e, erro: _x, semPermissao: _s, ...proposta } = p;
      api(`/api/assistente/mensagens/${m.mensagemId}/eventos`, { method: 'POST', body: JSON.stringify({ tipo: 'descartou', proposta }) }).catch(() => {});
    }
    return desenharAssistente();
  }
  const todas = ev.target.closest('[data-ass-todas]');
  if (todas) {
    todas.disabled = true;
    const m = conversa[Number(todas.dataset.assTodas)];
    const lista = m.propostas.filter((x) => !x.estado);
    for (const p of lista) await confirmarProposta(p, m.mensagemId);
    desenharAssistente();
    if (lista.some((p) => p.estado === 'feito')) await atualizarNotaAberta();
    return;
  }
});


/* ---- 22/10: pacote 2 da reunião de 15/10 ----
   Segmento da empresa e regras por segmento; aviso na linha da nota. */
const SEGMENTOS_SUGERIDOS = ['Restaurante', 'Bar', 'Padaria', 'Mercado', 'Imobiliária', 'Indústria', 'Serviço', 'Comércio'];
let segmentosCache = null;

function podeEditarNota() {
  return ['notas.editar_cfop', 'notas.editar_descricao', 'notas.editar_escrituracao'].some(pode);
}

async function preencherListaSegmentos() {
  try { segmentosCache = (await api('/api/segmentos')).segmentos; } catch { /* sem a lista, ficam as sugestões */ }
  const nomes = new Map();
  for (const s of segmentosCache ?? []) nomes.set(s.nome.toLowerCase(), s.nome);
  for (const s of SEGMENTOS_SUGERIDOS) if (!nomes.has(s.toLowerCase())) nomes.set(s.toLowerCase(), s);
  const dl = $('#lista-segmentos');
  if (dl) dl.innerHTML = [...nomes.values()].sort((a, b) => a.localeCompare(b, 'pt-BR')).map((n) => `<option value="${esc(n)}">`).join('');
}

async function carregarSegmentos() {
  const caixa = $('#seg-lista');
  $('#seg-nova').classList.toggle('hidden', !pode('empresas.editar'));
  caixa.innerHTML = '<p class="tiny">carregando…</p>';
  await preencherListaSegmentos();
  if (!segmentosCache) { caixa.innerHTML = '<p class="tiny">Não consegui carregar os segmentos.</p>'; return; }
  const podeMexer = pode('empresas.editar');
  caixa.innerHTML = segmentosCache.length ? segmentosCache.map((s) => `<div class="card">
      <header><h2>${esc(s.nome)}</h2><span class="hint">${s.empresas} ${s.empresas === 1 ? 'empresa' : 'empresas'} com este segmento</span></header>
      <div class="body tight">${s.regras.length ? `<table class="seg-tabela"><thead><tr><th>Não pode</th><th>Por quê</th><th>Quem · quando</th><th></th></tr></thead><tbody>
        ${s.regras.map((r) => `<tr><td class="mono"><b>${esc(r.cfop)}</b></td><td>${esc(r.observacao ?? '—')}</td>
          <td class="tiny">${esc(r.criadoPor ?? '—')} · ${esc(dataCurta(r.criadoEm))}</td>
          <td>${podeMexer ? `<button type="button" class="btn sm sutil" data-seg-tirar="${esc(r.id)}" title="Tira a regra (fica na trilha)">tirar</button>` : ''}</td></tr>`).join('')}
        </tbody></table>` : '<p class="vazio">Nenhuma regra ainda para este segmento.</p>'}</div></div>`).join('')
    : '<p class="vazio">Nenhum segmento ainda. Escolha o segmento no cadastro de cada empresa (Empresas › editar) ou crie uma regra acima.</p>';
}

$('#form-seg')?.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const segmento = $('#seg-nome').value.trim();
  const cfop = $('#seg-cfop').value.replace(/\D/g, '');
  if (segmento.length < 2) return alerta('Escreva o segmento (ex.: Imobiliária).');
  if (!/^[123]\d{3}$/.test(cfop)) return alerta('Use um CFOP de entrada, com 4 números (1xxx, 2xxx ou 3xxx).');
  try {
    await api('/api/segmentos/regras', { method: 'POST', body: JSON.stringify({ segmento, cfop, observacao: $('#seg-obs').value.trim() || null }) });
    $('#seg-cfop').value = ''; $('#seg-obs').value = '';
    avisarSalvo('Regra do segmento gravada');
    await carregarSegmentos();
  } catch (e) { alerta(e.message); }
});

$('#seg-lista')?.addEventListener('click', async (ev) => {
  const b = ev.target.closest('[data-seg-tirar]');
  if (!b) return;
  b.disabled = true;
  try {
    await api(`/api/segmentos/regras/${b.dataset.segTirar}/remover`, { method: 'POST' });
    await carregarSegmentos();
  } catch (e) { b.disabled = false; alerta(e.message); }
});

/* Aviso na linha (reunião de 15/10: "aí tu aperta nele: isso aqui tinha que ser 1910"). */
document.addEventListener('click', (ev) => {
  const b = ev.target.closest?.('[data-avisar]');
  if (!b) return;
  const item = estado.notaAberta?.itens?.find((x) => x.id === b.dataset.avisar);
  if (!item) return;
  abrirModal('Avisar o Mateus sobre esta linha', `
    <p class="tiny" style="margin-top:0"><b>${esc(item.x_prod_original)}</b> · item ${item.n_item} · veio ${esc(item.cfop_original ?? '—')} → está ${esc(item.cfop_novo || '—')}</p>
    <textarea id="aviso-texto" rows="4" maxlength="1000" style="width:100%" placeholder="O que está errado ou como devia ser? Ex.: isso aqui tinha que ser 1910, veio como bonificação"></textarea>
    <p class="tiny">Fica gravado com a nota e o produto. Não muda nada na linha.</p>`, async () => {
    const texto = $('#aviso-texto').value.trim();
    if (!texto) throw new Error('escreva o aviso');
    await api(`/api/itens/${item.id}/avisos`, { method: 'POST', body: JSON.stringify({ texto }) });
    (item.avisos ??= []).push({ texto, por: estado.eu?.nome ?? null, em: new Date().toISOString() });
    renderItens();
    avisarSalvo('Aviso gravado');
  });
  setTimeout(() => $('#aviso-texto')?.focus(), 50);
});

/* Avisos nas notas, na tela de revisão (mesmo período das conversas). */
async function carregarAvisosRevisao() {
  const tb = $('#tbl-avisos tbody');
  if (!tb) return;
  const q = new URLSearchParams({ de: $('#conv-de').value, ate: $('#conv-ate').value });
  tb.innerHTML = '<tr><td colspan="8" class="vazio">carregando…</td></tr>';
  let r;
  try { r = await api(`/api/avisos?${q}`); } catch (e) {
    tb.innerHTML = `<tr><td colspan="8" class="vazio">Não consegui carregar: ${esc(e.message)}</td></tr>`;
    return;
  }
  tb.innerHTML = r.avisos.length ? r.avisos.map((a) => `<tr>
      <td class="tiny">${esc(dataHora(a.criado_em))}</td><td>${esc(a.usuario_nome || '—')}</td><td>${esc(a.razao_social || '—')}</td>
      <td class="mono">${esc(a.numero ?? '—')} · ${esc(a.n_item ?? '—')}<span class="porque">${esc(a.emit_nome ?? '')}</span></td>
      <td>${esc(a.produto ?? '—')}</td>
      <td class="mono tiny">${esc(a.cfop_original ?? '—')} → ${esc(a.cfop_linha || '—')}${a.cfop_agora && a.cfop_agora !== a.cfop_linha ? ` (hoje ${esc(a.cfop_agora)})` : ''}</td>
      <td>${esc(a.texto)}</td>
      <td><button class="btn sm" type="button" data-aviso-abrir="${esc(a.nota_id)}" data-item="${esc(a.item_id)}" data-empresa="${esc(a.empresa_id)}">Abrir →</button></td>
    </tr>`).join('') : '<tr><td colspan="8" class="vazio">Nenhum aviso nesse período.</td></tr>';
}

$('#tbl-avisos')?.addEventListener('click', async (ev) => {
  const b = ev.target.closest('[data-aviso-abrir]');
  if (!b) return;
  // O aviso pode ser de outra empresa: abre a empresa certa antes da nota.
  if (b.dataset.empresa && b.dataset.empresa !== estado.empresaId) {
    $('#sel-empresa').value = b.dataset.empresa;
    await trocarEmpresa(b.dataset.empresa);
  }
  abrirNota(b.dataset.avisoAbrir, b.dataset.item);
});
