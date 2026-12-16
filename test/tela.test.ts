import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

/**
 * A tela não tem teste de unidade — ela é verificada no navegador. Mas um erro
 * específico já escapou duas vezes e não dá sinal nenhum: helper declarado
 * DENTRO de uma função e usado FORA dela.
 *
 * Foi o que aconteceu com `pode`: era `const pode` dentro de `entrar()`, e as
 * listas de notas e empresas passaram a usá-lo. O template literal lançava
 * `ReferenceError` no meio da montagem do HTML, a tabela aparecia VAZIA, e
 * nenhuma mensagem de erro chegava ao usuário — parecia banco sem dados.
 *
 * Este teste é barato e pega exatamente essa classe: os helpers usados por mais
 * de uma tela precisam morar no escopo do módulo.
 */

const APP = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

const COMPARTILHADOS = ['pode', 'esc', 'moeda', 'dataCurta', 'selinhoProcedencia', 'podeFixar'];

describe('tela: helpers compartilhados', () => {
  for (const nome of COMPARTILHADOS) {
    it(`${nome} está no escopo do módulo, não dentro de uma função`, () => {
      const noModulo = new RegExp(`^(function ${nome}\\b|const ${nome}\\s*=)`, 'm');
      expect(APP).toMatch(noModulo);
    });
  }

  it('nenhum helper compartilhado é redeclarado indentado (dentro de função)', () => {
    for (const nome of COMPARTILHADOS) {
      // `\s` engole quebra de linha, e com a flag `m` isso faz o padrao casar
      // uma declaracao NAO indentada duas linhas abaixo. Espaco e tab, nada mais.
      const indentado = new RegExp(`^[ \\t]+(const|let|function) ${nome}\\b`, 'm');
      expect(APP, `${nome} redeclarado dentro de uma função`).not.toMatch(indentado);
    }
  });
});

/**
 * Permissão sem rota que a exija é decoração.
 *
 * O administrador marca "pode apagar regra" num papel, entrega para alguém, e
 * nada acontece — nem para liberar, nem para impedir. A caixinha parece um
 * controle e não controla. Foi assim que `regras.fixar` ficou: qualquer pessoa
 * que pudesse editar o CFOP de um item podia, de quebra, fixar o padrão do
 * fornecedor inteiro.
 *
 * Este teste não exige que tudo esteja pronto — exige que a dívida seja
 * declarada. Permissão nova sem rota quebra a suíte; permissão que já se sabe
 * pendente entra na lista abaixo, com motivo.
 */
describe('catálogo de permissões x rotas', () => {
  const SERVIDOR = ['../src/index.ts', '../src/db/repo.ts', '../src/rules/campos.ts']
    .map((f) => readFileSync(new URL(f, import.meta.url), 'utf8'))
    .join('\n');

  const CATALOGO = readFileSync(new URL('../src/auth/permissoes.ts', import.meta.url), 'utf8');

  /** Ainda sem rota, de propósito e com data para resolver. */
  const PENDENTES = new Set([
    // Precisa de endpoint novo. `regras.aprovar` saiu daqui em 27/10: corrigir os padrões
    // que não batem com a última conferência.
    'regras.apagar',
    // Desativar cliente ainda não tem rota própria (só apagar, que é outra coisa).
    'empresas.desativar',
    // `auditoria.visualizar` saiu daqui em 16/09: GET /api/itens/:id/trilha.
    // Foi este teste que avisou que a dívida tinha sido paga.
  ]);

  it('toda permissão do catálogo é exigida por alguma rota', () => {
    const chaves = [...CATALOGO.matchAll(/^ {2}'([a-z_]+\.[a-z_]+)':/gm)].map((m) => m[1]!);
    expect(chaves.length).toBeGreaterThan(20);

    const orfas = chaves.filter((k) => !SERVIDOR.includes(`'${k}'`) && !PENDENTES.has(k));
    expect(orfas, `permissão sem rota que a exija: ${orfas.join(', ')}`).toEqual([]);
  });

  it('a lista de pendentes não cresce sem alguém reparar', () => {
    // Se uma pendente foi resolvida, tire-a da lista — o teste avisa.
    const resolvidas = [...PENDENTES].filter((k) => SERVIDOR.includes(`'${k}'`));
    expect(resolvidas, `já tem rota, tire de PENDENTES: ${resolvidas.join(', ')}`).toEqual([]);
  });
});


/**
 * Estado ou procedência que o servidor emite e a tela não desenha vira linha muda.
 *
 * O caso que motivou: `estiloDaLinha` ganhou os estados 'padrao' e 'aprendido',
 * e o filtro "Prontos" — que comparava com 'pronto' — passaria a ESCONDER
 * justamente as linhas que o sistema acertou sozinho. Some sem erro, sem log,
 * sem nada: a pessoa conclui que o sistema não aprendeu.
 */
describe('a tela desenha tudo que o servidor manda', () => {
  const ALERTAS = readFileSync(new URL('../src/rules/alertas.ts', import.meta.url), 'utf8');
  const CSS = readFileSync(new URL('../public/estilo.css', import.meta.url), 'utf8');

  const entreAspas = (trecho: string) =>
    [...trecho.matchAll(/'([a-z]+)'/g)].map((m) => m[1]!);

  it('todo estado de linha tem estilo próprio no CSS', () => {
    const linha = ALERTAS.match(/estado: ([^;]+);/)!;
    const estados = entreAspas(linha[1]!);
    expect(estados.length).toBeGreaterThanOrEqual(7);

    const semEstilo = estados.filter((e) => !CSS.includes(`.selo-${e}`));
    expect(semEstilo, `estado sem selo no CSS: ${semEstilo.join(', ')}`).toEqual([]);
  });

  it('toda fonte de procedência é desenhada pela tela e tem cor', () => {
    const bloco = ALERTAS.match(/fonte: ([^;]+);/)!;
    const fontes = entreAspas(bloco[1]!).filter((f) => f !== 'nenhuma');
    expect(fontes.sort()).toEqual(['aprendida', 'dividido', 'fixada', 'juros', 'manual', 'parecido', 'perfil', 'saida']); // + juros (03/12, nota de débito de juros e multa) // + parecido (15/10, Sprite), + saida (22/10, 5910 → 1910), + dividido (27/10, açúcar)

    for (const f of fontes) {
      expect(APP, `a tela não trata procedência "${f}"`).toContain(`'${f}'`);
      expect(CSS, `procedência "${f}" sem cor`).toContain(`.proc-${f}`);
    }
  });

  it('toda marca da linha (9c) é desenhada: classe na linha, etiqueta em texto e cor no CSS', () => {
    const bloco = ALERTAS.match(/export type MarcasDaLinha = \{([\s\S]*?)\};/)!;
    const marcas = [...bloco[1]!.matchAll(/^\s*(\w+): boolean;/gm)].map((m) => m[1]!);
    expect(marcas.sort()).toEqual(['cfopForaDoNormal', 'produtoNovo']);
    for (const m of marcas) expect(APP, `a tela ignora a marca "${m}"`).toContain(`m.${m}`);
    for (const c of ['marca-cfop', 'marca-novo', 'etiqueta-cfop', 'etiqueta-novo']) {
      expect(CSS, `sem estilo para .${c}`).toContain(`.${c}`);
      expect(APP, `a tela não usa .${c}`).toContain(c);
    }
    // Cor nunca e a unica pista: as etiquetas carregam texto.
    expect(APP).toContain('＋ NOVO');
    // Conferiu, a cor sai.
    expect(CSS).toContain(':not(.marca-apagada)');
  });

  it('a nota original abre dentro do site, de dois jeitos: como nota e como XML do fornecedor', () => {
    const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
    for (const id of ['btn-ver-original', 'vOriginal', 'orig-corpo', 'orig-xml-pre', 'orig-baixar']) {
      expect(HTML, `falta #${id} na tela`).toContain(`id="${id}"`);
    }
    expect(HTML).toContain('data-modo="nota"');
    expect(HTML).toContain('data-modo="xml"');
    // O XML mostrado e o ARQUIVO guardado (mesma rota do download), nunca remontado do banco.
    expect(APP).toContain('/original?formato=xml');
    // irPara precisa conhecer a tela, senao ela abre por cima das outras.
    expect(APP).toMatch(/const TELAS = \[[^\]]*'vOriginal'[^\]]*\]/);
    expect(APP).toMatch(/TELAS\.forEach/);
  });

  it('XML corrigido não é mais beco: abre preenchida pelo MENU, tem lista, prévia real e zip', () => {
    const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
    // O defeito original: o menu chamava irPara('v3') e ninguem desenhava a pagina.
    expect(APP).toMatch(/if \(view === 'v3'\) abrirXmlCorrigido\(\)/);
    for (const id of ['tbl-xc', 'xc-competencia', 'xc-baixar-zip', 'previa-xml', 'tbl-xc-mudancas']) {
      expect(HTML, `falta #${id}`).toContain(`id="${id}"`);
    }
    expect(HTML).not.toContain('Selecione uma nota no ambiente 2');
    expect(APP).toContain('/xml-corrigido/previa');
    expect(APP).toContain('/xml-corrigidos.zip?competencia=');
  });

  it('a lista de notas agrupa por fornecedor e filtra por importação', () => {
    const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
    expect(HTML).toContain('id="sel-importacao"');
    expect(HTML).toContain('id="btn-agrupar"');
    expect(HTML).toContain('id="detalhe-importacao"');
    expect(APP).toContain('/importacoes');
    expect(APP).toContain("form.append('envio', envioId)");
    expect(APP).toContain('grupo-fornecedor');
    expect(CSS).toContain('tr.grupo-fornecedor');
  });

  it('botões da lista de notas funcionam agrupada OU não: ouvinte na tabela, nunca por botão', () => {
    // Bug de 18-22/09: o caminho nao agrupado saia antes de ligar os botoes.
    expect(APP).toMatch(/\$\('#tbl-notas'\)\.addEventListener\('click'/);
    expect(APP).not.toMatch(/\$\$\('#tbl-notas button\[data-nota\]'\)/);
    expect(APP).not.toMatch(/\$\$\('#tbl-notas button\[data-apagar-nota\]'\)/);
  });

  it('"aplicar CFOP" oferece 1949 e 2949 (pedido da ALFA em 22/09)', () => {
    const lista = APP.match(/const CFOPS = \[([\s\S]*?)\];/)![1]!;
    const cfops = [...lista.matchAll(/\['(\d{4})'/g)].map((m) => m[1]);
    expect(cfops).toContain('1949');
    expect(cfops).toContain('2949');
    expect(new Set(cfops).size).toBe(cfops.length);
  });

  it('filtro que não casa nada diz o porquê e oferece a volta', () => {
    // Visto em produção: nota com 7 itens conferidos, filtro "Prontos", tela em
    // branco. Sem erro, sem mensagem — a mesma forma do bug do `pode()`: a tela
    // não quebra, ela mente calada, e quem usa conclui que perdeu o trabalho.
    expect(APP).toContain('lista.length === 0');
    expect(APP).toContain('limpar-filtro-itens');
    for (const f of ['atencao', 'novo', 'pronto', 'conferido']) {
      expect(APP, `filtro "${f}" sem mensagem de vazio`).toMatch(
        new RegExp(`${f}:\\s*'`),
      );
    }
  });

  it('o seletor de mês não se alimenta das notas já filtradas', () => {
    // Bug real: as opções saíam de `estado.notas`, que é o RESULTADO da busca.
    // Escolher setembro apagava agosto da lista, e quem não descobrisse o
    // caminho de volta concluía que as notas de agosto tinham sumido. Opção de
    // filtro vem do universo inteiro — aqui, de /competencias.
    expect(APP).toContain('/competencias');
    expect(APP).not.toContain('estado.notas.map((n) => n.competencia)');
  });

  it('mês sem ano não filtra nada — "setembro" de qual exercício?', () => {
    expect(APP).toContain('ano && mes ?');
  });

  it('o filtro "Prontos" não esconde o que o sistema acertou sozinho', () => {
    const filtro = APP.match(/estado\.filtro === 'pronto'\) return ([^;]+);/)!;
    for (const e of ['pronto', 'padrao', 'aprendido']) {
      expect(filtro[1]!, `filtro Prontos ignora "${e}"`).toContain(`'${e}'`);
    }
  });
});


/**
 * "É sempre assim" é um botão que cria regra verde na hora. O escopo dele é a
 * única coisa que separa "esse produto é assim" de "carimbei o fornecedor
 * inteiro sem querer" — que é literalmente um bug que já aconteceu neste
 * projeto (ver §9 da constituição).
 */
describe('tela: o botão de fixar padrão do produto', () => {
  it('só aparece para quem tem a permissão', () => {
    expect(APP).toContain("pode('regras.fixar')");
  });

  it('não aparece sem CFOP preenchido, nem no que já é padrão fixado', () => {
    const fn = APP.slice(APP.indexOf('function podeFixar'), APP.indexOf('function podeFixar') + 700);
    expect(fn).toContain('cfop_novo');
    expect(fn).toContain("'fixada'");
  });

  it('pede confirmação antes, e diz que não toca nos outros itens', () => {
    const fn = APP.slice(APP.indexOf('async function fixarProduto'), APP.indexOf('async function fixarProduto') + 1800);
    expect(fn).toContain('await confirmar(');
    expect(fn).toMatch(/Não altera nenhum outro item/);
  });

  it('manda escopo de item, nunca de fornecedor', () => {
    const fn = APP.slice(APP.indexOf('async function fixarProduto'), APP.indexOf('async function fixarProduto') + 1800);
    expect(fn).toContain('fixar: true');
    expect(fn, 'fixarProduto não pode mandar escopo de fornecedor').not.toContain("escopo: 'fornecedor'");
  });
});


describe('tela: salvar o padrão de todos de uma vez', () => {
  const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

  it('o botão existe', () => {
    expect(HTML).toContain('btn-fixar-visiveis');
  });

  it('é UMA requisição, não um laço de requisições no navegador', () => {
    // A versão óbvia seria um PATCH por item. Numa nota de 990 isso é minutos,
    // e uma falha no meio deixa metade feito sem ninguém saber.
    const i = APP.indexOf("$('#btn-fixar-visiveis')");
    const fn = APP.slice(i, i + 3000);
    expect(fn).toContain('/fixar-padrao');
    expect(fn, 'não pode haver laço de requisições aqui').not.toMatch(/for\s*\([^)]*\)\s*\{[^}]*await api/);
  });

  it('avisa quantos, e que nenhum valor muda', () => {
    const i = APP.indexOf("$('#btn-fixar-visiveis')");
    const fn = APP.slice(i, i + 3000);
    expect(fn).toContain('await confirmar(');
    expect(fn).toMatch(/nenhum valor é alterado/);
  });

  it('não some em silêncio quando não há o que salvar', () => {
    const i = APP.indexOf("$('#btn-fixar-visiveis')");
    const fn = APP.slice(i, i + 3000);
    expect(fn).toMatch(/Não há item para salvar/);
  });
});


/**
 * As caixas do navegador voltaram a aparecer depois de trocadas? Este teste
 * avisa. `confirm()` nativo tem um defeito que não é estético: o Chrome oferece
 * "impedir esta página de criar mais caixas", e se a pessoa marcar isso sem ler,
 * o confirm passa a devolver false calado e a ação simplesmente não acontece.
 * Confirmação que some em silêncio é pior que nenhuma.
 */
describe('tela: nenhuma caixa de diálogo do navegador', () => {
  const semComentarios = APP.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  for (const nativo of ['window.alert', 'window.confirm', 'window.prompt']) {
    it(`não usa ${nativo}`, () => {
      expect(semComentarios).not.toContain(nativo);
    });
  }

  it('não chama confirm() nem alert() soltos', () => {
    expect(semComentarios, 'confirm() nativo voltou').not.toMatch(/(^|[^a-zA-Z.])confirm\s*\(/);
    expect(semComentarios, 'alert() nativo voltou').not.toMatch(/(^|[^a-zA-Z.])alert\s*\(/);
  });

  it('o diálogo próprio existe e devolve promessa', () => {
    expect(APP).toContain('function confirmar(');
    expect(APP).toContain('function avisar(');
    expect(APP).toContain('new Promise');
  });

  it('dá saída pelo Esc — senão a pessoa fica presa', () => {
    expect(APP).toContain("ev.key === 'Escape'");
  });

  it('respeita quem pediu menos movimento no sistema', () => {
    const CSS = readFileSync(new URL('../public/estilo.css', import.meta.url), 'utf8');
    expect(CSS).toContain('prefers-reduced-motion');
  });
});


describe('tela: "como estava" — a trilha na linha do item', () => {
  it('o link existe, e só para quem pode consultar a trilha', () => {
    expect(APP).toContain("pode('auditoria.visualizar')");
    expect(APP).toContain('data-trilha');
  });

  it('lê a rota da trilha, não inventa o histórico da tela', () => {
    expect(APP).toContain('/trilha');
  });

  it('voltar atrás é uma alteração como outra qualquer — e fica registrada', () => {
    // Nada de apagar ou reescrever evento: a trilha é append-only (invariante 8).
    const i = APP.indexOf('async function verTrilha');
    const fn = APP.slice(i, i + 3000);
    expect(fn).toContain("method: 'PATCH'");
    expect(fn, 'a trilha não pode ser apagada').not.toMatch(/method:\s*'DELETE'/);
    expect(fn).toMatch(/nunca é apagada/);
  });
});

describe('tela: colunas da tabela de itens', () => {
  const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const cabecalho = HTML.slice(HTML.indexOf('id="tbl-itens"'), HTML.indexOf('</thead>', HTML.indexOf('id="tbl-itens"')));
  const nTh = (cabecalho.match(/<th\b/g) ?? []).length;
  const corpoLinha = APP.slice(APP.indexOf('function linhaItem('), APP.indexOf('function podeFixar('));
  const retorno = corpoLinha.slice(corpoLinha.lastIndexOf('return `<tr'));

  it('o cabeçalho tem "Valor" e, ao lado, "Valor contábil"', () => {
    expect(cabecalho).toMatch(/>Valor<\/th>\s*<th[^>]*>Valor contábil<\/th>/);
  });

  // A coluna do complemento (16/11) só existe para quem tem a permissão e na empresa com a lista.
  const nFixas = nTh - 1;

  it('cada linha tem uma célula por coluna do cabeçalho — senão os valores andam de coluna', () => {
    expect(cabecalho).toContain('id="th-compl" class="hidden"');
    expect((retorno.match(/<td\b/g) ?? []).length).toBe(nFixas);
    expect(retorno).toContain('${comComplemento(estado.notaAberta) ? celulaComplemento(i) : \'\'}');
  });

  it('a mensagem de "nenhum item" ocupa a largura toda', () => {
    expect(APP).toContain(`colspan="\${comComplemento(n) ? ${nTh} : ${nFixas}}" class="vazio"`);
  });

  it('o rodapé com o total por CFOP da nota existe e vem do servidor', () => {
    expect(HTML).toContain('id="totais-cfop"');
    expect(APP).toMatch(/function renderTotaisCfop\(n\)/);
    expect(APP).toContain('n?.totaisCfop');
  });
});

describe('tela: 23/09 — aplicar em lote, aguarde e endereço', () => {
  const corpo = APP.slice(APP.indexOf('async function aplicarEmLote('), APP.indexOf('function mostrarEspera('));
  it('"Aplicar na nota toda" não é mais uma requisição por item', () => {
    expect(corpo).toContain('/aplicar-cfop');
    expect(corpo).not.toContain('/api/itens/${i.id}');
  });
  it('mostra o aguarde e sempre o tira, mesmo com erro', () => {
    expect(corpo).toContain('mostrarEspera(');
    expect(corpo).toMatch(/finally \{\s*esconderEspera\(\)/);
  });
  it('atualizar a página volta para a mesma nota', () => {
    expect(APP).toMatch(/await restaurarEndereco\(\)/);
    expect(APP).toMatch(/function gravarEndereco/);
  });
  it('o aguarde respeita quem pediu menos movimento', () => {
    const CSS = readFileSync(new URL('../public/estilo.css', import.meta.url), 'utf8');
    expect(CSS).toMatch(/prefers-reduced-motion[^}]*\.espera-roda\{animation:none/);
  });
});

describe('tela: 23/09 — achar o que foi tratado errado', () => {
  const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  it('a busca e as últimas alterações estão em Notas recebidas', () => {
    expect(HTML).toContain('id="form-busca-itens"');
    expect(HTML).toContain('id="btn-ultimas"');
    expect(APP).toContain('/busca-itens?q=');
    expect(APP).toContain('/ultimas-alteracoes');
  });
  it('"Abrir" leva à linha do produto, sem filtro escondendo ela', () => {
    expect(APP).toMatch(/async function abrirNota\(id, itemId = null, voltar = null\)/);
    expect(APP).toContain('data-linha="${esc(i.id)}"');
    expect(APP).toContain("estado.filtro = 'todos'");
  });
  it('o relatório por produto abre as notas do produto', () => {
    expect(APP).toContain('data-rel-produto=');
    expect(APP).toMatch(/function abrirNotasDoProduto/);
  });
});

describe('tela: reunião 25/09', () => {
  const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  it('menu: Empresas primeiro, Relatórios dentro da Escrituração, Administração por último', () => {
    const ordem = [...HTML.matchAll(/data-view="(\w+)"/g)].map((m) => m[1]);
    expect(ordem.slice(0, 5)).toEqual(['vEmpresas', 'v1', 'v2', 'v3', 'vRelatorios']);
    expect(ordem.slice(-5)).toEqual(['vUsuarios', 'vPapeis', 'vCertificados', 'vCaptura', 'vConversas']); // + Conversas do assistente (19/10)
    expect(HTML.match(/class="nav-grupo/g)).toHaveLength(5); // + Regras de impostos (28/09)
  });
  it('trocar de empresa pede OK e a empresa aberta aparece grande', () => {
    expect(HTML).toContain('id="btn-empresa-ok"');
    expect(HTML).toContain('id="empresa-atual"');
    expect(APP).not.toContain("$('#sel-empresa').addEventListener('change', (e) => trocarEmpresa(");
    expect(APP).toContain("$('#sel-empresa').addEventListener('change', marcarTrocaPendente)");
  });
  it('nota aberta pelo relatório volta para o relatório', () => {
    expect(APP).toMatch(/function voltarAoRelatorio/);
    expect(APP).toContain('if (estado.voltar) return voltarAoRelatorio();');
    expect(APP).toContain("if (view === 'vRelatorios') return abrirRelatorios();");
  });
  it('PDF da nota e CFOPs de fora do estado', () => {
    expect(HTML).toContain('id="orig-pdf"');
    expect(HTML).toContain('id="btn-pdf-nota"');
    expect(APP).toContain('/danfe`');
    for (const c of ['2407', '2202', '2551']) expect(APP).toContain(`['${c}',`);
  });
  it('empresa tem regime e responsáveis', () => {
    expect(APP).toContain('id="e-regime"');
    expect(APP).toContain('/responsaveis`');
  });
});


describe('tela: busca dentro do relatório (27/09)', () => {
  const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  it('tem o campo e filtra sem ir ao banco', () => {
    expect(HTML).toContain('id="rel-busca"');
    expect(APP).toMatch(/function desenharRelatorio\(\)/);
    expect(APP).toMatch(/function linhaPassaNoFiltro\(l, filtro, qual\)/);
    // Filtrar redesenha o que já veio; não chama o relatório de novo.
    const handler = APP.slice(APP.indexOf("$('#rel-busca').addEventListener"), APP.indexOf("$('#rel-busca').addEventListener") + 300);
    expect(handler).toContain('desenharRelatorio()');
    expect(handler).not.toContain('carregarRelatorio');
  });
});

describe('tela: produto que não fechou (28/09)', () => {
  const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  it('marca na linha, filtra só eles e a planilha acompanha', () => {
    expect(HTML).toContain('id="rel-so-nf"');
    expect(APP).toContain('data-marcar-produto');
    expect(APP).toMatch(/async function alternarNaoFechou/);
    expect(APP).toContain("'&soNaoFechou=1'");
    // O clique no ✗ vem antes do clique que abre as notas do produto.
    const i = APP.indexOf("closest('[data-marcar-produto]')");
    const j = APP.indexOf("const linhaProduto = ev.target.closest('tr[data-rel-produto]')");
    expect(i).toBeGreaterThan(0);
    expect(i).toBeLessThan(j);
  });
});

describe('tela: regras de ICMS e os CFOPs da planilha (28/09)', () => {
  const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  it('os 30 CFOPs da planilha estão na lista, mais o 1128 e o 2128 (17/11, pedido da Taís)', () => {
    const lista = APP.slice(APP.indexOf('const CFOPS = ['), APP.indexOf('];', APP.indexOf('const CFOPS = [')));
    const cfops = [...lista.matchAll(/\['(\d{4})',/g)].map((m) => m[1]);
    expect(cfops).toHaveLength(32);
    expect(new Set(cfops).size).toBe(32);
    for (const c of ['1411', '2411', '1652', '1653', '1910', '2910', '1117', '2117', '1922', '2922', '1916', '2916', '1912', '2912', '1128', '2128']) {
      expect(cfops).toContain(c);
    }
  });
  it('tela de regras e coluna Outras no relatório por CFOP', () => {
    expect(HTML).toContain('id="vRegrasIcms"');
    expect(HTML).toContain('data-view="vRegrasIcms"');
    expect(APP).toContain("'vRegrasIcms'");
    expect(APP).toContain('<th class="num">Outras</th>');
    expect(APP).toMatch(/function seloRegra/);
  });
});


describe('tela: aviso de regime não informado (28/09)', () => {
  it('a faixa avisa e abre o cadastro; recarregar a lista não troca a empresa aberta', () => {
    expect(APP).toContain('Regime tributário não informado');
    expect(APP).toContain('data-informar-regime');
    expect(APP).not.toContain('estado.empresaId = estado.empresas[0].id;\n  marcarEscopo();');
    expect(APP).toContain('if (!estado.empresas.some((e) => e.id === estado.empresaId)) estado.empresaId = estado.empresas[0].id;');
  });
});

describe('tela: nota com ICMS no total por CFOP e impressão (28/09)', () => {
  const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  it('total por CFOP da nota mostra base e ICMS, e a nota imprime limpa', () => {
    expect(APP).toMatch(/function tabelaTotaisCfop\(t\)/);
    expect(APP).toContain('<th class="num">Base ICMS</th><th class="num">ICMS</th>');
    expect(HTML).toContain('id="btn-imprimir-nota"');
    expect(HTML).toContain('id="impressao-nota"');
    expect(APP).toMatch(/function imprimirNota\(\)/);
  });
});

describe('tela: relatório por nota, item a item, e impressão do relatório (28/09)', () => {
  const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  it('terceiro relatório "Por nota" usa o analítico e aplica a regra de ICMS no item', () => {
    expect(HTML).toContain('<button data-rel="nota"');
    expect(APP).toContain("const rota = pedido === 'nota' ? 'analitico' : pedido;");
    expect(APP).toMatch(/function desenharPorNota\(r, linhas, filtro, rotuloFiltro\)/);
    expect(APP).toMatch(/function aplicarRegraNoItem\(l, regra\)/);
    expect(APP).toContain('<tbody class="nota-grupo"');
    // a planilha do "Por nota" é o analítico
    expect(APP).toContain("const rota = rel.qual === 'nota' ? 'analitico' : rel.qual;");
  });
  it('qualquer relatório imprime limpo, com a busca aplicada', () => {
    expect(HTML).toContain('id="rel-imprimir"');
    expect(APP).toMatch(/function imprimirRelatorio\(\)/);
    expect(APP).toContain("copia.querySelectorAll('button, .seta, .tag-vista, .marca-nf').forEach((x) => x.remove());");
  });
});

describe('tela: Simples dividido em integral, híbrido e por fora (29/09)', () => {
  it('cadastro oferece as três classificações do Simples', () => {
    expect(APP).toContain("['simples_integral', 'Simples Integral'");
    expect(APP).toContain("['simples_hibrido', 'Simples Híbrido'");
    expect(APP).toContain("['simples_fora', 'Simples por Fora'");
    expect(APP).toContain('<optgroup label="Simples Nacional">');
    expect(APP).toContain('${opcoesRegime(empresa?.regime)}');
  });
});

describe('tela: período de emissão nas notas carregadas (29/09)', () => {
  const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  it('tem "Emissão de ... até" e o placar soma só o período', () => {
    expect(HTML).toContain('id="notas-de"');
    expect(HTML).toContain('id="notas-ate"');
    expect(HTML).toContain('id="periodo-notas"');
    expect(APP).toContain('const noPeriodo = estado.notas.filter(');
    expect(APP).toContain('const valor = noPeriodo.reduce((s, n) => s + valorQueConta(n), 0);');
    expect(APP).toContain('const visiveis = noPeriodo.filter(');
  });
});

describe('tela: conferir de uma vez o que veio certo e período nos relatórios (29/09)', () => {
  const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  it('botão grande para os itens que vieram certos; Conferido de um item não trava a tela', () => {
    expect(APP).toMatch(/function itensQueVieramCertos\(n\)/);
    expect(APP).toContain("['aprendida', 'fixada'].includes(i.procedencia?.fonte)");
    expect(APP).toContain('id="btn-conferir-certos"');
    expect(APP).toMatch(/async function conferirUm\(itemId, botao\)/);
    expect(APP).toContain('if (c) return conferirUm(c.dataset.conferir, c);');
  });
  it('relatórios com Emissão de/até, no print e na planilha', () => {
    expect(HTML).toContain('id="rel-de"');
    expect(HTML).toContain('id="rel-ate"');
    expect(HTML).toContain('id="rel-periodo"');
    expect(APP).toMatch(/function qsPeriodo\(\)/);
    expect((APP.match(/\$\{qsPeriodo\(\)\}/g) ?? []).length).toBe(6);
    expect(APP).toContain("${periodo ? ` · <b>${esc(periodo)}</b>` : ''}");
  });
});

describe('tela: estorno em destaque e relatório que só aceita a última resposta (29/09)', () => {
  const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  it('estorno: faixa nas notas e nos relatórios, etiqueta na lista, fora da soma', () => {
    expect(HTML).toContain('id="estornos-notas"');
    expect(HTML).toContain('id="rel-estornos"');
    expect(APP).toMatch(/function faixaEstornos\(lista, onde\)/);
    expect(APP).toContain("return n?.cancelada_em || Number(n?.estorno) === 1 ? 0 : (n?.valor_total ?? 0);");
    expect(APP).toContain('↩ ESTORNO · lançar na saída');
  });
  it('relatório: só a resposta do último pedido vai para a tela, com "Tentar de novo"', () => {
    expect(APP).toContain('if (meu !== seqRelatorio || pedido !== rel.qual) return;');
    expect(APP).toContain('id="rel-tentar"');
    // A espera de 400 ms enquanto ela digitava a data saiu em 13/10: agora o período só
    // vale no OK ou no Enter (test/periodo.test.ts).
    expect(APP).toContain("ligarPeriodo('rel', (de, ate) => { rel.de = de; rel.ate = ate; carregarRelatorio(); });");
  });
});

describe('tela: certificados A1 (29/09)', () => {
  const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  it('tela própria em Administração, só para quem pode, com senha de quem age e sem guardar nada na tela', () => {
    expect(HTML).toContain('<section id="vCertificados"');
    expect(HTML).toContain('id="cert-minha-senha"');
    expect(APP).toContain("['vCertificados', 'certificados.gerenciar']");
    expect(APP).toMatch(/async function carregarCertificados\(\)/);
    expect(APP).toContain("$('#cert-senha').value = '';");
  });
});

describe('tela: busca na SEF (30/09)', () => {
  const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  it('buscar fica em Notas recebidas, por período, e só importa depois de confirmar', () => {
    expect(HTML).toContain('id="btn-sef"');
    expect(HTML).toContain('id="sef-de"');
    expect(HTML).toContain('id="sef-ate"');
    expect(APP).toContain('/sef/consultar');
    expect(APP).toContain("id=\"sef-importar\"");
    expect(APP).toContain('/sef/importar');
  });
  it('consultar e importar mostram a roda girando, o tempo e a contagem', () => {
    expect(APP).toContain('Consultando a SEF… ${tempo}');
    expect(APP).toMatch(/while \(r\.download\.temMais && !r\.download\.erro && rodadas < SEF_RODADAS_MAX && !parou\)/);
    expect(APP).toContain("rotuloParar: 'Parar e ver o que já veio'");
    expect(APP).toContain('Importando da SEF…');
  });
  it('a tela do administrador só testa e mostra o histórico, sem ligar busca automática', () => {
    expect(HTML).toContain('<section id="vCaptura"');
    expect(HTML).toContain('id="cap-testar"');
    expect(APP).toContain("['vCaptura', 'captura.gerenciar']");
    expect(HTML + APP).not.toMatch(/data-cap-ligar|busca automática das notas/);
  });
});

describe('tela: datas no formato brasileiro (01/10)', () => {
  it('todo campo de data vira dd/mm/aaaa com calendário em português', () => {
    expect(APP).toContain("document.querySelectorAll('input[type=\"date\"]').forEach(campoDataBr);");
    expect(APP).toContain("txt.placeholder = 'dd/mm/aaaa';");
    expect(APP).toContain("const MESES_BR = ['janeiro'");
    expect(APP).toContain("const DIAS_BR = ['Dom', 'Seg'");
  });
  it('a busca na SEF já vem do dia 1º do mês anterior e descobre o certificado sozinha', () => {
    expect(APP).toContain('new Date(hoje.getFullYear(), hoje.getMonth() - 1, 1)');
    expect(APP).toContain('certificado: descobrir sozinho');
  });
});

describe('tela: notas de outra empresa (01/10)', () => {
  it('a importação avisa numa janela que nada entrou e de quem são as notas', () => {
    expect(APP).toContain('avisarNotasDeOutraEmpresa(linhas, empresaDoEnvio);');
    expect(APP).toContain("'Nenhuma nota foi importada.'");
    expect(APP).toContain('NOTAS DE OUTRA EMPRESA — NÃO FORAM IMPORTADAS');
  });
});

/**
 * 27/10, queijo coalho da L'Italiana Garden Cucina: ela digitou 1101 e clicou logo em
 * "☆ é sempre assim". O botão leu a linha antes de a gravação terminar e fixou 1102.
 * Toda ação que decide pela linha espera o que ainda está sendo gravado.
 */
describe('tela: ação na linha espera o que está sendo gravado', () => {
  const corpoDe = (inicio: string) => {
    const i = APP.indexOf(inicio);
    expect(i, inicio).toBeGreaterThan(-1);
    return APP.slice(i, i + 900);
  };

  it('salvarCampo registra o salvamento', () => {
    expect(corpoDe('async function salvarCampo(')).toContain('registrarSalvamento(');
  });

  for (const inicio of [
    'async function fixarProduto(', "$('#btn-fixar-visiveis').addEventListener('click'", 'async function aplicarEmLote(',
    'async function conferirUm(', "$('#btn-conferir-visiveis').addEventListener('click'", 'async function conferirNotaPronta(',
  ]) {
    it(`${inicio.slice(0, 40)}… espera os salvamentos antes de ler a linha`, () => {
      const corpo = corpoDe(inicio);
      const espera = corpo.indexOf('await esperarSalvamentos()');
      expect(espera, 'sem esperarSalvamentos').toBeGreaterThan(-1);
      for (const leitura of ['estado.notaAberta', 'api(']) {
        const k = corpo.indexOf(leitura);
        if (k > -1) expect(espera, `${leitura} antes de esperar`).toBeLessThan(k);
      }
    });
  }

  it('o "é sempre assim" usa o valor que está no campo', () => {
    expect(corpoDe('async function fixarProduto(')).toContain('input.cfop[data-item=');
  });
});

/** 27/10, auditoria (pacote 2): o que a tela manda junto para não decidir pelo que ela não viu. */
describe('tela: auditoria 27/10 — padrão fixado, CFOP visto ao conferir, fixar só o conferido', () => {
  const corpoDe = (inicio: string, n = 1600) => {
    const i = APP.indexOf(inicio);
    expect(i, inicio).toBeGreaterThan(-1);
    return APP.slice(i, i + n);
  };
  it('corrigir a linha de produto com padrão fixado pergunta se troca o padrão (nota e lista)', () => {
    expect(corpoDe('async function salvarCampo(')).toContain('perguntarTrocaDoPadrao(itemId, r, valor)');
    expect(corpoDe("const el = ev.target.closest?.('[data-mini-cfop]')")).toContain('perguntarTrocaDoPadrao(');
    const f = corpoDe('async function perguntarTrocaDoPadrao(');
    expect(f).toContain('padraoFixado');
    expect(f).toContain("cancelar: 'Só nesta nota'");
    expect(f).toContain('fixar: true');
  });
  it('conferir manda o CFOP que a tela mostrou e avisa o que não foi conferido', () => {
    for (const inicio of ['async function conferirUm(', 'async function conferirItens(', 'async function conferirNotaPronta(']) {
      expect(corpoDe(inicio), inicio).toMatch(/esperado/);
      expect(corpoDe(inicio), inicio).toMatch(/avisarDivergentes|divergentes/);
    }
  });
  it('"salvar o padrão de todos" deixa de fora o que ninguém conferiu', () => {
    const c = corpoDe("$('#btn-fixar-visiveis').addEventListener('click'");
    expect(c).toContain("startsWith('manual')");
    expect(c).toContain('naoDecididos');
  });
  it('a tela de padrões mostra os que não batem com a última conferência', () => {
    expect(APP).toContain('/regras/desencontradas');
    expect(APP).toContain('/regras/desencontradas/corrigir');
    expect(corpoDe('async function carregarRegras(', 200)).toContain('carregarDesencontradas()');
  });
});

/** 30/10, Taís: "só não troca o que vier no 5949 e 5910". O "é sempre assim" não aparece nessas linhas. */
describe('tela: 5910/5949 não oferece "é sempre assim"', () => {
  it('podeFixar recusa a linha que veio 5910, 6910, 5949 ou 6949', () => {
    const i = APP.indexOf('function podeFixar(');
    const corpo = APP.slice(i, i + 700);
    expect(corpo).toContain('CFOP_QUE_VEIO_DECIDE.has(');
    expect(APP).toContain("const CFOP_QUE_VEIO_DECIDE = new Set(['5910', '6910', '5949', '6949']);");
  });
});

/** 05/11, pedidos da Taís depois da visita do Mateus. */
describe('tela: pedidos de 05/11', () => {
  const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const corpoDe = (inicio: string, n = 2400) => {
    const i = APP.indexOf(inicio);
    expect(i, inicio).toBeGreaterThan(-1);
    return APP.slice(i, i + n);
  };
  it('relatórios, DIFAL e XML corrigido abrem no mês escolhido lá em cima', () => {
    expect(corpoDe('function mesDoTopo(', 600)).toContain('estado.competencia');
    for (const f of ['async function abrirRelatorios(', 'async function abrirApuracao(', 'async function abrirXmlCorrigido(']) {
      expect(corpoDe(f, 900), f).toContain('mesDoTopo(');
    }
    expect(corpoDe('async function aplicarCompetencia(', 700)).toContain('abrirRelatorios()');
  });
  it('a nota do DIFAL tem zoom e "abrir em outra aba"', () => {
    expect(HTML).toContain('id="ap-zoom"');
    expect(HTML).toContain('data-ap-zoom="+"');
    expect(HTML).toContain('id="ap-zoom-aba"');
    expect(APP).toContain('documentElement.style.zoom');
  });
  it('conferir as prontas confere o que veio certo e diz o item que ficou e por quê', () => {
    const f = corpoDe('async function conferirNotaPronta(', 2600);
    expect(f).toContain('motivoDeFicar(');
    expect(f).toContain('notasComAviso.add(');
    expect(corpoDe('function notaVeioPronta(', 400)).toContain('notasComAviso.has(');
  });
  it('o campo da busca automática começa no dia 01 do mês', () => {
    expect(APP).toContain("`${isoLocal(new Date()).slice(0, 8)}01`");
  });
  it('ITC (09/11, antecipação desde 16/12): botão e alíquota interna, uma chamada por nota que fica', () => {
    expect(HTML).toContain('id="ap-itc"');
    expect(HTML).toContain('id="ap-interna"');
    const f = corpoDe("$('#ap-itc')?.addEventListener('click'", 2200);
    expect(f).toContain("n.situacao === 'fica'");
    expect(f).toContain('/apuracao/${ap.tipo}/itc');
    expect(corpoDe('function desenharApuracao(', 600)).toContain("const comItc = pode('notas.editar_escrituracao');");
    expect(corpoDe('function desenharApuracao(', 1200)).toContain("ap.tipo === 'difal'");
  });
  it('apagar empresa tira ela da tabela na hora, sem precisar de F5', () => {
    expect(corpoDe('async function carregarEmpresas(', 400)).toContain('renderEmpresas()');
    const apagar = corpoDe('function apagarEmpresa(', 1400);
    expect(apagar).toContain('await carregarEmpresas()');
    expect(apagar).toContain('atualizarPendencias()');
  });
});

/** 16/11, Mateus: coluna do complemento da natureza ao lado do CFOP, lista que abre, da empresa. */
describe('tela: complemento da natureza (16/11)', () => {
  const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const corpoDe = (inicio: string, n = 2400) => {
    const i = APP.indexOf(inicio);
    expect(i, inicio).toBeGreaterThan(-1);
    return APP.slice(i, i + n);
  };
  it('a coluna fica logo depois do CFOP de entrada e escondida até ter permissão e lista', () => {
    expect(HTML).toMatch(/CFOP entrada<\/th>\s*<th id="th-compl" class="hidden"/);
    expect(corpoDe('function comComplemento(', 200)).toContain("pode('notas.complemento')");
    expect(corpoDe('function renderItens(', 6000)).toContain("$('#th-compl')?.classList.toggle('hidden', !comComplemento(n))");
  });
  it('a lista que abre tem só os complementos da empresa para o CFOP da linha, com o padrão em cinza', () => {
    const f = corpoDe('function celulaComplemento(', 2000);
    expect(f).toContain('o.cfop === cfop');
    expect(f).toContain('compl-padrao');
    expect(f).toContain("atributo = 'data-compl'");
    expect(corpoDe('async function salvarComplemento(', 500)).toContain('/complemento`');
    // A célula entra entre o CFOP e o valor.
    const linha = corpoDe('function linhaItem(', 6000);
    expect(linha.indexOf('celulaComplemento(i)')).toBeGreaterThan(linha.indexOf('data-campo="cfop"'));
    expect(linha.indexOf('celulaComplemento(i)')).toBeLessThan(linha.indexOf('moeda(i.valor_total)'));
  });
});

/** 16/11, Taís: "a gente não vai ficar abrindo uma por uma" — o complemento também nas que vieram prontas. */
describe('tela: complemento na lista das que vieram prontas (16/11)', () => {
  const corpoDe = (inicio: string, n = 2400) => {
    const i = APP.indexOf(inicio);
    expect(i, inicio).toBeGreaterThan(-1);
    return APP.slice(i, i + n);
  };
  it('os itens abertos na lista mostram o complemento com o padrão e gravam ali mesmo', () => {
    expect(corpoDe('function desenharItensDaNota(', 2400)).toContain("comComplemento(n) ? celulaComplemento(i, n, 'data-mini-compl')");
    expect(APP).toContain("ev.target.closest?.('[data-mini-compl]')");
    expect(corpoDe("ev.target.closest?.('[data-mini-compl]')", 600)).toContain('/complemento`');
  });
});

/**
 * 17/11: um produto, um CFOP (Mateus: "isso não pode acontecer de forma alguma").
 *
 * A trava mora nas rotas. Se alguém criar uma rota nova que grave ou confira CFOP sem
 * chamar `travaOutroCfop`, o mesmo produto volta a poder ficar com dois CFOPs sem
 * ninguém decidir - e nenhum outro teste perceberia. Este quebra.
 */
describe('17/11: toda escrita de CFOP passa pela trava', () => {
  const INDEX = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const REPO = readFileSync(new URL('../src/db/repo.ts', import.meta.url), 'utf8');
  const ESCRITORES = ['repo.alterarItem(', 'repo.aplicarCfopEmLote(', 'repo.conferirItens('];

  it('cada chamada que decide CFOP vem depois de travaOutroCfop, na mesma rota', () => {
    for (const chamada of ESCRITORES) {
      let pos = INDEX.indexOf(chamada);
      expect(pos, `${chamada} sumiu do index`).toBeGreaterThan(-1);
      while (pos !== -1) {
        const inicioDaRota = INDEX.lastIndexOf('\napp.', pos);
        expect(INDEX.slice(inicioDaRota, pos), `${chamada} sem a trava antes`).toContain('await travaOutroCfop(');
        pos = INDEX.indexOf(chamada, pos + 1);
      }
    }
  });

  it('fora do index ninguém chama os métodos que decidem CFOP', () => {
    const outros = ['../src/nfe/importador.ts', '../src/captura/captura.ts', '../src/assistente/assistente.ts', '../src/rules/conferencia.ts']
      .map((f) => readFileSync(new URL(f, import.meta.url), 'utf8')).join('\n');
    for (const metodo of ['.alterarItem(', '.aplicarCfopEmLote(', '.conferirItens(', '.resolverOutroCfop(']) {
      expect(outros, `${metodo} chamado fora do index`).not.toContain(metodo);
    }
  });

  it('no repositório, só os métodos conhecidos gravam CFOP ou marcam conferido', () => {
    // acertarFinalidade (03/12): nota de débito de juros e multa vai para x949 por regra, e
    // essas notas ficam fora da trava dos dois lados (ver `outroCfopNasAnteriores`).
    const CONHECIDOS = new Set(['aplicarCfopEmLote', 'resolverOutroCfop', 'alterarItem', 'conferirItens', 'corrigirNomesDeOutroProduto', 'acertarFinalidade']);
    const achados = new Set<string>();
    for (const m of REPO.matchAll(/UPDATE itens SET/g)) {
      const comando = REPO.slice(m.index!, m.index! + 400).split('WHERE')[0]!;
      if (!/cfop_novo|revisado = 1|\$\{sets/.test(comando)) continue;
      const metodo = [...REPO.slice(0, m.index!).matchAll(/\n  async (\w+)\(/g)].at(-1)?.[1] ?? '?';
      achados.add(metodo);
    }
    expect([...achados].filter((x) => !CONHECIDOS.has(x)), 'método novo gravando CFOP: passe pela trava e ponha aqui').toEqual([]);
    for (const x of ['aplicarCfopEmLote', 'alterarItem', 'conferirItens']) expect(achados.has(x)).toBe(true);
  });
});

describe('17/11: a pergunta do outro CFOP, o aviso em português simples e o filtro de segmento', () => {
  const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const CSS_TELA = readFileSync(new URL('../public/estilo.css', import.meta.url), 'utf8');
  it('a pergunta mora no api(), para valer em todo caminho que grava CFOP', () => {
    const api = APP.slice(APP.indexOf('async function api('), APP.indexOf('function perguntarOutroCfop('));
    expect(api).toContain("corpo?.codigo === 'outro-cfop'");
    expect(api).toContain('await perguntarOutroCfop(');
    expect(api).toContain('outroCfopSemDecisao: true');
    // Reenvia o MESMO pedido com a escolha, e só então grava.
    expect(api).toContain('...JSON.parse(opcoes.body), ...escolha');
  });
  it('as três escolhas da janela viram o que o servidor entende, e fechar não grava', () => {
    expect(APP).toContain("{ anteriores: 'igualar', desde: mes }");
    expect(APP).toContain("{ anteriores: 'igualar' }");
    expect(APP).toContain("{ anteriores: 'manter' }");
    expect(APP).toContain('Cancelar, não gravar');
    // Abre por cima do modal comum e da janela de espera.
    expect(CSS_TELA).toContain('.modal-fundo.outro-cfop{z-index:70}');
  });
  it('o aviso do produto novo não fala mais "NCM COM CFOPS DIFERENTES" e mostra os parecidos', () => {
    expect(APP).not.toContain('? NCM COM ');
    expect(APP).toContain('? PRODUTO NOVO · parecidos nesta empresa:');
    expect(APP).toContain('data-parecidos=');
    expect(APP).toMatch(/^async function verParecidos\(/m);
  });
  it('Empresas mostra o segmento e filtra as que estão sem', () => {
    expect(HTML).toContain('id="emp-sem-segmento"');
    expect(HTML).toContain('<th>Segmento</th>');
    expect(APP).toContain('⚠ sem segmento');
    const ths = HTML.slice(HTML.indexOf('<table id="tbl-empresas">'), HTML.indexOf('</thead>', HTML.indexOf('<table id="tbl-empresas">'))).split('<th>').length - 1;
    expect(ths).toBe(8);
    expect(APP).toContain('colspan="8" class="vazio">Nenhuma empresa cadastrada.');
  });
});

describe('tela: 03/12 — escolher quais notas vão ao Questor', () => {
  const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const CSS_X = readFileSync(new URL('../public/estilo.css', import.meta.url), 'utf8');
  const corpo = APP.slice(APP.indexOf('function renderListaXc('), APP.indexOf("$('#xc-baixar-zip').addEventListener"));
  it('cada nota pronta tem a caixinha, e a do cabeçalho marca todas', () => {
    expect(HTML).toContain('id="xc-marcar-todas"');
    expect(corpo).toContain('data-xc-marca=');
    expect(corpo).toContain("ev.target.id === 'xc-marcar-todas'");
    // A tabela ganhou a coluna: as linhas vazias ocupam as 7.
    const ths = HTML.slice(HTML.indexOf('<table id="tbl-xc">'), HTML.indexOf('</thead>', HTML.indexOf('<table id="tbl-xc">'))).match(/<th[ >]/g)?.length;
    expect(ths).toBe(7);
    const lista = APP.slice(APP.indexOf('async function carregarListaXc('), APP.indexOf('function definirFiltroXc('));
    expect(lista).not.toContain('colspan="6"');
  });
  it('com marca, manda só as marcadas, mesmo as que já foram, e avisa quais vão de novo', () => {
    expect(corpo).toContain('const alvo = marcadas.length ? marcadas : paraOQuestor();');
    expect(corpo).toContain('já foram e vão de novo');
    expect(corpo).toMatch(/Enviar \$\{marcadas\.length\} marcada\(s\) ao Questor/);
    // Trocar de mês ou mandar zera as marcas.
    expect(APP).toMatch(/xc\.marcadas = new Set\(\);\n  xc\.fila = new Set\(\);/);
  });
  it('reenvio: a nota fica "na fila" e fica verde quando vai, com a vez e a hora', () => {
    expect(APP).toContain('◌ na fila');
    expect(APP).toContain('ª vez');
    expect(corpo).toContain('xc.fila = new Set(alvo.map((n) => n.id));');
    expect(corpo).toContain('xc.fila.delete(n.id);');
    expect(corpo).toContain('vezes: antes + 1');
    expect(CSS_X).toContain('.selo-fila{');
  });
  it('relatório por natureza: botão, cabeçalho e as notas ao clicar', () => {
    expect(HTML).toContain('data-rel="naturezas"');
    expect(APP).toContain("<th>Natureza (Questor)</th>");
    expect(APP).toMatch(/^function abrirNotasDaNatureza\(/m);
    expect(APP).toContain("closest('tr[data-rel-natureza]')");
  });
});

describe('tela: 04/12 — tabela do ITC com o total de todas as colunas', () => {
  it('o rodapé soma base ICMS, ICMS próprio, IPI e base do DIFAL, além do DIFAL', () => {
    const corpo = APP.slice(APP.indexOf("$('#ap-itc-tabela')"), APP.indexOf('function mostrarPdfApuracao('));
    expect(corpo).toContain("<th colspan=\"3\">Total da nota</th>");
    for (const k of ['baseIcms', 'icmsProprio', 'ipi', 'baseDifal']) expect(corpo).toContain(`somaItc('${k}')`);
  });
});

describe('tela: 04/12 — trocar a extensão de todas as notas do mês numa natureza', () => {
  it('a caixa aparece nas notas da natureza, só com a permissão, e o botão chama a rota', () => {
    const caixa = APP.slice(APP.indexOf('function caixaTrocaExtensao('), APP.indexOf('async function trocarExtensaoDoMes('));
    expect(APP).toContain('${caixaTrocaExtensao(l)}');
    expect(caixa).toContain("pode('notas.complemento')");
    expect(caixa).toContain('data-troca-para');
    expect(caixa).toContain('data-trocar-ext=');
    expect(caixa).toContain('tire o filtro de emissão');
    expect(APP).toContain('/trocar-extensao`');
    expect(APP).toContain("closest('button[data-trocar-ext]')");
    // Escolher no select não fecha a lista.
    expect(APP).toContain("if (ev.target.closest('.rel-troca')) return;");
    expect(readFileSync(new URL('../public/estilo.css', import.meta.url), 'utf8')).toContain('.rel-troca{');
  });
});

describe('tela: 09/12 — DIFAL de Simples de fora do estado considerado 12%', () => {
  it('a linha diz que foi considerado 12% e a tabela do ITC marca o item', () => {
    expect(APP).toContain('sem ICMS na nota (Simples), considerado 12%');
    expect(APP).toContain("${i.semIcms ? ' *' : ''}");
    expect(APP).toContain('calculado com a alíquota interestadual de 12%');
    expect(APP).toContain('!x.itens?.some((i) => i.semIcms)');
  });
});
