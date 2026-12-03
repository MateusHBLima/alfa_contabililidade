import type { ItemNFe } from '../nfe/tipos';
import type { Confianca } from './engine';

/**
 * Alertas de divergência.
 *
 * Nasceu do pedido: "quando não bater as informações, que apareça com cor que chame
 * a atenção". Mas "não bater" é duas coisas diferentes, e tratá-las igual é o erro:
 *
 *   1. NÃO SEI  - item nunca visto. É ausência de conhecimento. Normal na primeira
 *                 competência, e vai sumindo sozinho conforme o sistema aprende.
 *
 *   2. DIVERGIU - o sistema sabia uma coisa e a nota trouxe outra. Isso é CONFLITO,
 *                 é raro, e quase sempre significa que alguma coisa mudou de verdade
 *                 no mundo: o fornecedor reclassificou o produto, o item entrou em
 *                 substituição tributária, o preço saiu da curva.
 *
 * O caso 1 é a maior parte do volume e merece um marcador discreto.
 * O caso 2 é raro e merece grito.
 *
 * REGRA DE OURO DESTE ARQUIVO: se tudo é colorido, nada é. Um alerta que dispara em
 * 80% das linhas é ruído, e em duas semanas o operador aprende a ignorar - inclusive
 * nas 3 linhas em que ele estava certo. Todo detector aqui só dispara quando existe
 * histórico para comparar, e a severidade "crítica" está reservada ao que tem
 * consequência fiscal direta.
 */

export type Severidade = 'critico' | 'atencao' | 'info';

export type Alerta = {
  codigo: string;
  severidade: Severidade;
  /** frase curta para a linha da tabela */
  titulo: string;
  /** explicação para o tooltip / painel lateral */
  detalhe: string;
  /** true = a exportação da nota fica bloqueada até alguém resolver */
  bloqueia: boolean;
};

/** O que já sabíamos sobre este produto, deste fornecedor, nesta empresa. */
export type HistoricoProduto = {
  vezesVisto: number;
  ncm: string | null;
  cstOrigem: string | null;
  cfopOrigem: string | null;
  unidade: string | null;
  cEAN: string | null;
  xProdFornecedor: string | null;
  precoMedio: number | null;
  ultimaVezEm: string | null;
  /** a mesma ficha, por CFOP de saida (so no historico carregado do banco) */
  porOperacao?: Record<string, HistoricoProduto>;
};

/**
 * O historico que vale para comparar ESTE item: o da mesma operacao (CFOP de
 * saida). Ajuste 5949 compara com ajuste, compra 5102 com compra - a nota de ajuste
 * vem com valor simbolico e nao pode entrar na media de preco da compra (22/09).
 *
 * Produto ja visto, mas nunca nesta operacao: devolve so o aviso de operacao nova
 * (`operacaoNova`), sem comparar NCM ou preco com outra operacao.
 */
export function historicoDaOperacao(
  h: HistoricoProduto | null | undefined,
  cfopSaida: string | null | undefined,
): { historico: HistoricoProduto | null; operacaoNova: { antes: string[] } | null } {
  if (!h) return { historico: null, operacaoNova: null };
  if (!h.porOperacao) return { historico: h, operacaoNova: null };
  const cfop = String(cfopSaida ?? '').trim();
  const mesma = h.porOperacao[cfop];
  if (mesma) return { historico: mesma, operacaoNova: null };
  const antes = Object.keys(h.porOperacao).filter(Boolean).sort();
  return { historico: null, operacaoNova: antes.length ? { antes } : null };
}

export type ContextoAlerta = {
  /** null = produto nunca visto (nesta operacao, quando `operacaoNova` vem preenchido) */
  historico: HistoricoProduto | null;
  /** produto ja visto deste fornecedor, mas nunca neste CFOP de saida */
  operacaoNova?: { antes: string[] } | null;
  /** o item já tem CFOP de entrada definido? */
  cfopEntrada: string | null;
  /** confiança do preenchimento vindo do motor de regras */
  confianca: Confianca;
  /** a regra que preencheu está marcada como suspeita? */
  regraSuspeita: boolean;
  /**
   * A descrição padronizada ainda é a que veio do fornecedor?
   *
   * Não impede a linha de ficar pronta — quem decide isso é o CFOP, que é a
   * decisão fiscal. Mas some da tela seria mentir sobre o que falta, então vira
   * informação: a linha carrega o aviso sem pedir ação.
   */
  descricaoDoFornecedor?: boolean;
  /** desvio de preço aceito antes de alertar (padrão 30%) */
  toleranciaPreco?: number;
};

const CST_ST = new Set(['10', '30', '60', '70', '201', '202', '203', '500']);

function ehSubstituicao(cst: string | null): boolean {
  return cst !== null && CST_ST.has(cst);
}

export function detectarAlertas(item: ItemNFe, ctx: ContextoAlerta): Alerta[] {
  const alertas: Alerta[] = [];
  const h = ctx.historico;

  // ---------------------------------------------------------- bloqueadores

  if (!ctx.cfopEntrada || ctx.cfopEntrada.trim() === '') {
    alertas.push({
      codigo: 'cfop_ausente',
      severidade: 'critico',
      titulo: 'Sem CFOP de entrada',
      detalhe: 'A nota não pode ser exportada com item sem CFOP de entrada definido.',
      bloqueia: true,
    });
  }

  if (ctx.regraSuspeita) {
    alertas.push({
      codigo: 'regra_suspeita',
      severidade: 'critico',
      titulo: 'Regra já errou várias vezes',
      detalhe:
        'O padrão que preencheria este item foi corrigido três vezes seguidas. ' +
        'Confira o valor e, se estiver certo, fixe o padrão para parar de perguntar.',
      bloqueia: false,
    });
  }

  // ---------------------------------------------------------- operacao nova
  // Produto conhecido, primeira vez NESTA operacao do fornecedor (ex.: sempre veio
  // 5102 e agora veio 5405, com ST). Avisa uma vez; da proxima ja ha historico.

  if (ctx.operacaoNova) {
    alertas.push({
      codigo: 'cfop_origem_mudou',
      severidade: 'atencao',
      titulo: `Primeira vez em ${item.CFOP ?? '—'} (antes: ${ctx.operacaoNova.antes.join(', ')})`,
      detalhe: 'O fornecedor mandou este produto numa operação em que ele nunca tinha vindo. Verifique se a entrada acompanha.',
      bloqueia: false,
    });
    return alertas;
  }

  // ---------------------------------------------------------- item novo

  if (h === null || h.vezesVisto === 0) {
    alertas.push({
      codigo: 'item_novo',
      severidade: 'atencao',
      titulo: 'Produto novo',
      detalhe: 'Primeira vez que este produto aparece deste fornecedor. Preencha uma vez e o sistema guarda.',
      bloqueia: false,
    });

    if (!item.NCM) {
      alertas.push({
        codigo: 'sem_ncm',
        severidade: 'atencao',
        titulo: 'Item sem NCM',
        detalhe: 'Sem NCM o sistema não consegue nem palpitar por natureza da mercadoria.',
        bloqueia: false,
      });
    }
    // Sem histórico não há divergência possível: para por aqui.
    return alertas;
  }

  // ---------------------------------------------------------- divergências reais
  // Daqui para baixo, tudo só dispara porque JÁ VIMOS este produto antes
  // e alguma coisa mudou.

  if (h.ncm && item.NCM && h.ncm !== item.NCM) {
    alertas.push({
      codigo: 'ncm_mudou',
      severidade: 'critico',
      titulo: `NCM mudou: ${h.ncm} → ${item.NCM}`,
      detalhe:
        'O fornecedor reclassificou o produto. NCM define tributação — ' +
        'o CFOP e o crédito que valiam antes podem não valer mais.',
      bloqueia: false,
    });
  }

  const entrouEmST = !ehSubstituicao(h.cstOrigem) && ehSubstituicao(item.cstIcms);
  const saiuDeST = ehSubstituicao(h.cstOrigem) && !ehSubstituicao(item.cstIcms);

  if (entrouEmST || saiuDeST) {
    alertas.push({
      codigo: 'st_mudou',
      severidade: 'critico',
      titulo: entrouEmST ? 'Produto entrou em substituição tributária' : 'Produto saiu de substituição tributária',
      detalhe:
        `CST do fornecedor mudou de ${h.cstOrigem ?? '—'} para ${item.cstIcms ?? '—'}. ` +
        'Isso muda o direito ao crédito e normalmente muda o CFOP de entrada.',
      bloqueia: false,
    });
  } else if (h.cstOrigem && item.cstIcms && h.cstOrigem !== item.cstIcms) {
    alertas.push({
      codigo: 'cst_mudou',
      severidade: 'atencao',
      titulo: `CST do fornecedor mudou: ${h.cstOrigem} → ${item.cstIcms}`,
      detalhe: 'Mudança de situação tributária na origem. Confira se o tratamento de entrada continua o mesmo.',
      bloqueia: false,
    });
  }

  // Historico de OUTRA operacao (so quando quem chamou nao separou por operacao).
  if (h.cfopOrigem && item.CFOP && h.cfopOrigem !== item.CFOP) {
    alertas.push({
      codigo: 'cfop_origem_mudou',
      severidade: 'atencao',
      titulo: `CFOP do fornecedor mudou: ${h.cfopOrigem} → ${item.CFOP}`,
      detalhe: 'A natureza da operação na saída mudou. Verifique se a entrada acompanha.',
      bloqueia: false,
    });
  }

  if (h.unidade && item.uCom && h.unidade !== item.uCom) {
    alertas.push({
      codigo: 'unidade_mudou',
      severidade: 'atencao',
      titulo: `Unidade mudou: ${h.unidade} → ${item.uCom}`,
      detalhe: 'Mudança de embalagem ou de critério do fornecedor. O preço unitário deixa de ser comparável.',
      bloqueia: false,
    });
  }

  if (h.cEAN && item.cEAN && h.cEAN !== item.cEAN) {
    alertas.push({
      codigo: 'ean_mudou',
      severidade: 'atencao',
      titulo: 'Código de barras diferente do histórico',
      detalhe: 'Mesmo código de produto com GTIN diferente — pode ser troca de embalagem ou item trocado no cadastro do fornecedor.',
      bloqueia: false,
    });
  }

  // Preço: só alerta se a unidade continua a mesma, senão a comparação não vale nada.
  const mesmaUnidade = !h.unidade || !item.uCom || h.unidade === item.uCom;
  if (mesmaUnidade && h.precoMedio && h.precoMedio > 0 && item.vUnCom && item.vUnCom > 0) {
    const tol = ctx.toleranciaPreco ?? 0.3;
    const variacao = (item.vUnCom - h.precoMedio) / h.precoMedio;
    if (Math.abs(variacao) > tol) {
      const pct = Math.round(variacao * 100);
      alertas.push({
        codigo: 'preco_fora_faixa',
        severidade: Math.abs(variacao) > 1 ? 'critico' : 'atencao',
        titulo: `Preço ${pct > 0 ? '+' : ''}${pct}% do histórico`,
        detalhe:
          `Média das compras anteriores: R$ ${h.precoMedio.toFixed(2)}. Nesta nota: R$ ${item.vUnCom.toFixed(2)}. ` +
          'Variação grande costuma ser reajuste real — mas também é onde aparece erro de digitação do fornecedor.',
        bloqueia: false,
      });
    }
  }

  if (h.xProdFornecedor && h.xProdFornecedor !== item.xProd) {
    alertas.push({
      codigo: 'descricao_fornecedor_mudou',
      severidade: 'info',
      titulo: 'Fornecedor mudou a descrição',
      detalhe: `Antes: "${h.xProdFornecedor}". Agora: "${item.xProd}". Sua descrição padronizada continua valendo.`,
      bloqueia: false,
    });
  }

  return alertas;
}

// ------------------------------------------------------------------ agregação

export type ResumoNota = {
  totalItens: number;
  criticos: number;
  atencao: number;
  info: number;
  /** itens que já vieram prontos e não têm nenhum alerta acima de info */
  tranquilos: number;
  /** itens preenchidos por conhecimento que a contabilidade ensinou */
  ensinados: number;
  /**
   * Itens cuja descrição ainda é a que o fornecedor escreveu.
   *
   * Não trava nada — quem decide se a linha está pronta é o CFOP, que é a
   * decisão fiscal. Mas some da tela seria mentir sobre o que falta.
   *
   * Vive no resumo e não na linha de propósito: medido nas notas reais da ALFA,
   * 38 de 38 itens estavam nesta situação. Um aviso que aparece em 100% das
   * linhas não informa, só ensina a pessoa a ignorar aviso — e aí ele deixa de
   * funcionar nas três linhas em que importava.
   */
  semDescricaoPadrao: number;
  bloqueiaExportacao: boolean;
  /** frase única para o topo da tela */
  chamada: string;
  /**
   * Quanto desta nota veio do que a contabilidade já ensinou.
   *
   * É o indicador que mede o produto (§2 da constituição: percentual de itens que
   * chegam prontos, competência contra competência) e, do lado de quem usa, é a
   * única prova visível de que ensinar o sistema serviu para alguma coisa.
   *
   * `null` na primeira nota de um fornecedor: ali ainda não há nada ensinado, e
   * anunciar "0 de 12" seria dar má notícia de uma situação normal.
   */
  aprendizado: string | null;
};

export function resumirNota(
  porItem: {
    confianca: Confianca;
    alertas: Alerta[];
    procedencia?: Procedencia;
    revisado?: boolean;
    /** a descrição ainda é a do fornecedor? */
    descricaoDoFornecedor?: boolean;
  }[],
): ResumoNota {
  let criticos = 0;
  let atencao = 0;
  let info = 0;
  let tranquilos = 0;
  let bloqueia = false;

  let ensinados = 0;
  let semDescricaoPadrao = 0;

  for (const it of porItem) {
    const pior = severidadeMaxima(it.alertas);
    const fonte = it.procedencia?.fonte ?? 'nenhuma';
    // Só conta como ensinado o que a contabilidade pôs ali, de propósito ou por
    // correção anterior. Chute do perfil nunca entra nesta conta - senão o número
    // que mede o produto mediria o palpite do sistema sobre si mesmo.
    if (fonte === 'fixada' || fonte === 'aprendida' || fonte === 'manual') ensinados += 1;
    if (it.descricaoDoFornecedor) semDescricaoPadrao += 1;
    // Item sem alerta mas sem conhecimento por tras tambem pede olho: o valor ali
    // e chute do perfil, nao decisao. Contar como tranquilo mentiria no numero que
    // a tela usa para dizer quanto ja veio pronto.
    //
    // Quem conferiu manda, pelo MESMO criterio de estiloDaLinha: divergencia
    // critica continua contando, o resto nao. Sem isto o topo da nota contradiz as
    // proprias linhas - em producao havia uma nota com as 7 linhas dizendo
    // "Conferido" e a faixa dizendo "7 itens para conferir - 0 de 7 ja prontos".
    // E a mesma queixa do primeiro uso real, agora vinda do resumo em vez do banco:
    // a pessoa termina o trabalho e a tela diz que ela nao fez nada.
    const conferido = conferidoResolve(it.revisado, it.alertas);
    const precisaOlho = !conferido && it.confianca !== 'alta';

    if (it.alertas.some((a) => a.bloqueia)) bloqueia = true;

    if (pior === 'info') info += 1;

    // `info` e etiqueta, nao gaveta. Um aviso informativo nao pede acao
    // (`bloqueia: false`, severidade `info`), entao o item continua contando
    // como pronto. Antes ele saia da conta, e com o aviso de descricao pendente
    // - que vale para quase todo item ainda nao padronizado - isso passaria a
    // dizer "2 itens para conferir - 0 de 5 ja prontos" numa nota com 3 itens
    // resolvidos. E a mesma contradicao entre o topo e as linhas que ja foi
    // corrigida uma vez hoje.
    if (conferido) tranquilos += 1;
    else if (pior === 'critico') criticos += 1;
    else if (pior === 'atencao' || precisaOlho) atencao += 1;
    else tranquilos += 1;
  }

  const total = porItem.length;
  let chamada: string;
  if (criticos > 0) {
    chamada = `${criticos} ${criticos === 1 ? 'item precisa' : 'itens precisam'} de atenção antes de exportar`;
  } else if (atencao > 0) {
    chamada = `${atencao} ${atencao === 1 ? 'item para conferir' : 'itens para conferir'} · ${tranquilos} de ${total} já prontos`;
  } else {
    chamada = `Tudo conferido · ${total} ${total === 1 ? 'item' : 'itens'}`;
  }

  // Sem "X precisam de voce" aqui. A primeira versao juntava as duas contas e o
  // resultado nao fechava aos olhos de quem le: numa nota de 3 itens saia
  // "2 itens vieram do que voces ensinaram - 3 precisam de voce", porque um item
  // pode ter vindo do aprendizado E ainda estar pendente de confirmacao. Numero
  // que nao fecha destroi a confianca no painel inteiro. Quanto falta ja e o
  // trabalho da faixa logo acima; aqui so se conta o aprendizado.
  const aprendizado =
    ensinados === 0
      ? null
      : `${ensinados} de ${total} ${total === 1 ? 'item veio' : 'itens vieram'} do que vocês já ensinaram`;

  return {
    totalItens: total, criticos, atencao, info, tranquilos, ensinados,
    semDescricaoPadrao, bloqueiaExportacao: bloqueia, chamada, aprendizado,
  };
}

/** Conferir resolve a linha, menos quando falta a propria decisao (alerta que bloqueia). */
export function conferidoResolve(revisado: boolean | undefined, alertas: Alerta[]): boolean {
  return revisado === true && !alertas.some((a) => a.bloqueia);
}

export function severidadeMaxima(alertas: Alerta[]): Severidade | null {
  if (alertas.some((a) => a.severidade === 'critico')) return 'critico';
  if (alertas.some((a) => a.severidade === 'atencao')) return 'atencao';
  if (alertas.some((a) => a.severidade === 'info')) return 'info';
  return null;
}

/**
 * Como a linha deve aparecer na tela.
 *
 * `icone` e `rotulo` existem porque cor sozinha nao e acessivel: cerca de 8% dos
 * homens tem alguma deficiencia de visao de cores, e vermelho/verde e justamente
 * a confusao mais comum - as duas cores que aqui significam o oposto uma da outra.
 * Quem nao distingue a cor tem que conseguir ler o estado.
 *
 * `destacar: false` no caso tranquilo e proposital: linha certa nao ganha cor.
 * O olho tem que ser puxado so para o que precisa de acao.
 */
export type EstiloLinha = {
  estado: 'bloqueado' | 'conferir' | 'novo' | 'pronto' | 'conferido' | 'padrao' | 'aprendido';
  icone: string;
  rotulo: string;
  destacar: boolean;
};

/**
 * De onde veio o valor que esta na linha.
 *
 *   'fixada'    - a contabilidade mandou que fosse assim, de proposito
 *   'aprendida' - o sistema guardou de uma correcao anterior dela
 *   'manual'    - alguem digitou ali, nesta nota, e o sistema ainda nao
 *                 transformou isso em regra que casasse com este item
 *   'perfil'    - chute pelo perfil fiscal da empresa; ninguem ensinou nada
 *   'saida'     - palpite pelo CFOP que veio (5910 -> 1910, 5949 -> 1949; 22/10)
 *   'nenhuma'   - veio do XML do fornecedor, ou esta vazio
 *
 * Isto nao MUDA o que e grave - muda o que a linha CONTA. Foi pedido da contadora
 * no primeiro uso real: "se tivesse um jeito de ele ir aparecendo de outra cor o
 * que eu ja fiz". Sem isto, o padrao que ela fixou e o chute do perfil chegam na
 * tela com a mesma cara, e o produto inteiro - que e aprender com ela - fica
 * invisivel para quem usa.
 */
export type Procedencia = {
  /**
   * 'parecido' (15/10, caso da Sprite): regra aprendida de OUTRO produto com o mesmo NCM
   * (niveis 4 e 6). Antes tinha o mesmo selo "VOCES ENSINARAM" do proprio produto e entrava
   * no "Conferir os que vieram certos" - a Sprite foi conferida 1102 por causa de outro
   * refrigerante, e ela achou que tinha ensinado errado.
   */
  fonte: 'fixada' | 'aprendida' | 'parecido' | 'dividido' | 'manual' | 'perfil' | 'saida' | 'juros' | 'nenhuma';
  /** quantas vezes a regra ja foi usada; so faz sentido em 'aprendida' e 'parecido' */
  usos?: number;
  /**
   * 'dividido' (27/10, açúcar da Italiana Garden Gastronomia): produto novo cujo NCM já foi
   * conferido com CFOPs diferentes. O sistema não empresta nenhum; `opcoes` = os que já entraram.
   */
  opcoes?: string[];
  /** o que a regra diz hoje, quando difere do valor da linha (a regra mudou depois) */
  regraAgora?: string;
};

export function estiloDaLinha(
  confianca: Confianca,
  alertas: Alerta[],
  revisado = false,
  procedencia: Procedencia = { fonte: 'nenhuma' },
): EstiloLinha {
  const pior = severidadeMaxima(alertas);

  // Quem conferiu manda - a pessoa e a autoridade, nao a origem do dado. Isso vale
  // tambem para divergencia critica (NCM reclassificado, ST, preco): antes ela
  // continuava "Resolver" depois de conferida e nao havia como responder - beco sem
  // saida visto em 23/09 (maracuja da Italiana, detergente da OESA). O aviso fica
  // escrito na linha como registro; o estado passa a ser dela. So o que BLOQUEIA
  // (sem CFOP de entrada) continua: ai falta a decisao, nao a leitura.
  if (conferidoResolve(revisado, alertas)) {
    return { estado: 'conferido', icone: '✓', rotulo: 'Conferido', destacar: false };
  }

  if (pior === 'critico') {
    return { estado: 'bloqueado', icone: '▲', rotulo: 'Resolver', destacar: true };
  }
  if (alertas.some((a) => a.codigo === 'item_novo')) {
    return { estado: 'novo', icone: '＋', rotulo: 'Produto novo', destacar: true };
  }
  // `nenhuma` tambem entra aqui, e isso e o ponto: item que o sistema NAO conhece
  // jamais pode aparecer como pronto. Foi assim que o bug apareceu no primeiro teste
  // com o sistema rodando - dois itens preenchidos por chute do perfil vinham como
  // "Pronto", que e exatamente o rotulo que faz o operador passar batido.
  if (pior === 'atencao' || confianca !== 'alta') {
    return { estado: 'conferir', icone: '●', rotulo: 'Conferir', destacar: true };
  }

  // Daqui para baixo a linha esta tranquila. A unica coisa que muda e QUEM
  // respondeu por ela - e isso e informacao, nao alarme: `destacar` continua
  // false nos tres. Se o que ela ensinou ganhasse cor forte, em duas competencias
  // a tela inteira estaria colorida, porque o objetivo do produto e justamente
  // que a maioria das linhas passe a vir daqui. Ai a cor nao diria mais nada -
  // inclusive nas tres linhas em que ela esta certa.
  if (procedencia.fonte === 'fixada') {
    return { estado: 'padrao', icone: '📌', rotulo: 'Padrão seu', destacar: false };
  }
  if (procedencia.fonte === 'aprendida') {
    const vezes = procedencia.usos ?? 0;
    return {
      estado: 'aprendido',
      icone: '✓',
      rotulo: vezes > 1 ? `Aprendido · ${vezes}x` : 'Aprendido',
      destacar: false,
    };
  }
  return { estado: 'pronto', icone: '✓', rotulo: 'Pronto', destacar: false };
}


// ---------------------------------------------------------------- marcas da linha

/**
 * O terceiro eixo (invariante 9c): o quanto a NOTA foge do normal.
 *
 * `estilo` diz se a linha precisa de acao e `procedencia` diz quem pos o valor
 * ali - os dois falam do que NOS sabemos. As marcas falam do que o FORNECEDOR
 * declarou. Pedido literal da contadora (16/09), repetido em dois audios:
 *
 *   "o CFOP original, o 5102, ele e o padrao, entao deixasse nessa corzinha
 *    branca (...) quando vier um produto com um CFOP original que nao seja 5102,
 *    que ele venha colorido (...) e que quando o produto for novo tambem puxe
 *    outra cor."
 *
 * Medido em producao antes de implementar (Italiana Garden, 426 itens, 09/2026):
 * 80% sao 5102 e NENHUM item e de fora do estado; os outros 20% sao 5949, 5101,
 * 5104, 5405, 5656 e 5910 - exatamente o que ela quer enxergar. A regra literal
 * funciona. Se um cliente comprar muito de fora do estado, 6102 entra na lista -
 * mas isso e decisao da contabilidade, nao de programador.
 *
 * As marcas NAO mudam `estilo`, nao entram no resumo e nao bloqueiam nada: sao
 * para o olho dela achar a linha na lista "Todos", que e onde ela trabalha.
 */
export const CFOPS_DE_SAIDA_NORMAIS: ReadonlySet<string> = new Set(['5102']);

export type MarcasDaLinha = {
  /** CFOP de saida do fornecedor fora do normal (brinde, ST, remessa, combustivel...). */
  cfopForaDoNormal: boolean;
  /** Primeira vez que este produto aparece deste fornecedor. */
  produtoNovo: boolean;
};

export function marcasDaLinha(cfopOriginal: string | null | undefined, alertas: Alerta[]): MarcasDaLinha {
  const cfop = String(cfopOriginal ?? '').trim();
  return {
    cfopForaDoNormal: cfop !== '' && !CFOPS_DE_SAIDA_NORMAIS.has(cfop),
    produtoNovo: alertas.some((a) => a.codigo === 'item_novo'),
  };
}
