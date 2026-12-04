/**
 * Relatório por natureza (03/12, Taís: "como é que a gente vai fazer para saber onde é que
 * tá a minha diferença?"). O mesmo do "por CFOP", mas com a natureza inteira do Questor
 * (CFOP + extensão: 1.556.008), que é como sai o "Totais ICMS por Natureza" do Questor.
 * Ela põe os dois lado a lado; a natureza que não bate mostra onde está a diferença, e a
 * linha abre as notas dela.
 *
 * A extensão de cada item é a mesma que vai no arquivo do Questor: a escolhida na linha,
 * a lembrada do produto ou o padrão do CFOP na empresa.
 */
import { naturezaDoItem } from '../questor/entrada';
import { comExtensoesAprendidas } from '../questor/extensao-produto';
import type { Forma } from '../questor/forma-pagamento';
import { montarRelatorioCfop, naturezaDoCfop, type LinhaCfop, type RegraIcms, type TotaisCfop } from './relatorios';

type Natureza = { cfop: string; complemento: string; descricao: string | null; padrao: boolean };

export type NotaDaNatureza = { notaId: string; numero: string | null; emissao: string | null; fornecedor: string | null; valorContabil: number };

const centavos = (v: number) => Math.round(v * 100) / 100;

/** 1556008 → 1.556.008; 1917 → 1.917. */
export const naturezaFormatada = (n: string) =>
  /^\d{7}$/.test(n) ? `${n[0]}.${n.slice(1, 4)}.${n.slice(4)}` : /^\d{4}$/.test(n) ? `${n[0]}.${n.slice(1)}` : n;

type Aprendidas = Map<string, Map<string, { complemento: string; desde: string }>>;

/**
 * A natureza de cada linha do analítico, a mesma que vai no arquivo do Questor: a extensão
 * escolhida na linha, a lembrada do produto (do mês em que foi escolhida em diante) ou o
 * padrão do CFOP. `1556008`, `1917`, `1556 (sem extensão)` ou `(sem CFOP)`.
 */
export function naturezasDasLinhas(linhas: any[], lista: Natureza[], aprendidasPorFornecedor: Aprendidas, forma: Forma | null | undefined): string[] {
  const cache = new Map<string, Map<string, string>>();
  const lembradas = (cnpj: string, competencia: string) => {
    const k = `${cnpj}|${competencia}`;
    let m = cache.get(k);
    if (!m) {
      m = new Map([...(aprendidasPorFornecedor.get(cnpj) ?? new Map()).entries()]
        .filter(([, v]) => !competencia || !v.desde || v.desde <= competencia)
        .map(([chave, v]) => [chave, v.complemento]));
      cache.set(k, m);
    }
    return m;
  };
  return linhas.map((l) => {
    const cfop = String(l.cfop_novo ?? '').trim();
    const [item] = comExtensoesAprendidas([l], lembradas(String(l.emit_cnpj ?? ''), String(l.competencia ?? '')), lista, forma);
    return !cfop ? '(sem CFOP)' : naturezaDoItem(cfop, item!.complemento, lista) ?? `${cfop} (sem extensão)`;
  });
}

export function montarRelatorioNaturezas(
  linhas: any[],
  lista: Natureza[],
  aprendidasPorFornecedor: Aprendidas,
  forma: Forma | null | undefined,
  regras: Map<string, RegraIcms>,
): { linhas: (LinhaCfop & { naturezaCodigo: string; notasLista: NotaDaNatureza[]; opcoes: { complemento: string; descricao: string | null }[] })[]; totais: TotaisCfop } {
  const notasPorNatureza = new Map<string, Map<string, NotaDaNatureza>>();
  const naturezas = naturezasDasLinhas(linhas, lista, aprendidasPorFornecedor, forma);
  const cfopDaNatureza = new Map<string, string>();
  const brutas = linhas.map((l, i) => {
    const cfop = String(l.cfop_novo ?? '').trim();
    const natureza = naturezas[i]!;
    cfopDaNatureza.set(natureza, cfop);
    const vc = Number(l.valor_contabil ?? l.valor_total ?? 0);
    const porNota = notasPorNatureza.get(natureza) ?? new Map<string, NotaDaNatureza>();
    const n = porNota.get(l.nota_id) ?? { notaId: l.nota_id, numero: l.numero ?? null, emissao: l.dh_emi ?? null, fornecedor: l.emit_nome ?? l.emit_cnpj ?? null, valorContabil: 0 };
    n.valorContabil = centavos(n.valorContabil + vc);
    porNota.set(l.nota_id, n);
    notasPorNatureza.set(natureza, porNota);
    return {
      cfop_novo: natureza, cfop_original: l.cfop_original, itens: 1, conferidos: Number(l.revisado) === 1 ? 1 : 0,
      valor: l.valor_total, valor_contabil: vc, v_bc: l.v_bc, v_icms: l.v_icms, v_st: l.v_st, v_ipi: l.v_ipi, notas: l.nota_id,
    };
  });
  const base = montarRelatorioCfop(brutas as any);
  const descricao = (codigo: string) => {
    const cfop = cfopDaNatureza.get(codigo) ?? '';
    const n = lista.find((x) => `${x.cfop}${x.complemento}` === codigo);
    return n?.descricao ?? naturezaDoCfop(cfop);
  };
  const linhasN = base.linhas.map((l) => {
    const regra = regras.get(cfopDaNatureza.get(l.cfop) ?? '') ?? null;
    const comRegra = regra === 'outras'
      ? { ...l, regra, outras: l.valorContabil, baseIcmsXml: l.baseIcms, icmsXml: l.icms, baseIcms: 0, icms: 0 }
      : { ...l, regra, outras: 0 };
    const notasLista = [...(notasPorNatureza.get(l.cfop)?.values() ?? [])]
      .sort((a, b) => String(a.emissao ?? '').localeCompare(String(b.emissao ?? '')) || String(a.numero ?? '').localeCompare(String(b.numero ?? ''), undefined, { numeric: true }));
    // 04/12: as outras extensões do mesmo CFOP, para trocar a natureza no mês inteiro.
    const opcoes = lista.filter((n) => n.cfop === cfopDaNatureza.get(l.cfop)).map((n) => ({ complemento: n.complemento, descricao: n.descricao }));
    return { ...comRegra, naturezaCodigo: l.cfop, cfop: naturezaFormatada(l.cfop), natureza: descricao(l.cfop), notasLista, opcoes };
  });
  const soma = (k: 'baseIcms' | 'icms' | 'outras') => centavos(linhasN.reduce((t, l) => t + Number(l[k] ?? 0), 0));
  return { linhas: linhasN, totais: { ...base.totais, baseIcms: soma('baseIcms'), icms: soma('icms'), outras: soma('outras') } };
}
