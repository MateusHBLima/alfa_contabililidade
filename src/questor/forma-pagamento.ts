/**
 * À vista ou a prazo (01/12, Taís e Mateus).
 *
 * Na lista de naturezas da Alfa a forma de pagamento está escrita na descrição: a
 * mesma compra aparece duas vezes, "Compra para comerc - a vista" (1102.001) e
 * "Compra para comerc - a prazo" (1102.002). O número da extensão não diz isso sozinho
 * (no 1556 o par é 007/008), então o par é achado pela descrição: mesma descrição, só
 * trocando "a vista" por "a prazo".
 *
 * Natureza sem forma na descrição (bonificação, transferência, outras entradas) não tem
 * par e fica como está.
 */

export type Forma = 'vista' | 'prazo';

type Natureza = { cfop: string; complemento: string; descricao: string | null; padrao: boolean };

const normal = (s: string | null | undefined) =>
  String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

/** "a vista" / "a prazo" na descrição; null quando a natureza não fala de forma. */
export function formaDaNatureza(descricao: string | null | undefined): Forma | null {
  const d = normal(descricao);
  if (/\ba\s*vista\b/.test(d)) return 'vista';
  if (/\ba\s*prazo\b/.test(d)) return 'prazo';
  return null;
}

/** A descrição sem a forma: é o que as duas metades do par têm em comum. */
const semForma = (descricao: string | null | undefined) =>
  normal(descricao).replace(/\ba\s*(vista|prazo)\b/g, '').replace(/[^a-z0-9]+/g, '');

/**
 * A extensão do mesmo CFOP com a outra forma. Devolve a própria extensão se ela já é da
 * forma pedida, e null se não há par (ou há mais de um, e não dá para escolher sozinho).
 */
export function parDaForma(lista: Natureza[], cfop: string, complemento: string, alvo: Forma): string | null {
  const atual = lista.find((n) => n.cfop === cfop && n.complemento === complemento);
  if (!atual) return null;
  const forma = formaDaNatureza(atual.descricao);
  if (!forma) return null;
  if (forma === alvo) return complemento;
  const base = semForma(atual.descricao);
  const pares = lista.filter((n) => n.cfop === cfop && formaDaNatureza(n.descricao) === alvo && semForma(n.descricao) === base);
  return pares.length === 1 ? pares[0]!.complemento : null;
}

/**
 * A lista com o padrão de cada CFOP trocado para a forma da empresa. CFOP sem forma ou
 * sem par fica com o padrão que tinha.
 */
export function padroesParaForma(lista: Natureza[], alvo: Forma): { lista: Natureza[]; trocados: number } {
  const novoPadrao = new Map<string, string>();
  for (const n of lista) {
    if (!n.padrao) continue;
    const par = parDaForma(lista, n.cfop, n.complemento, alvo);
    if (par && par !== n.complemento) novoPadrao.set(n.cfop, par);
  }
  return {
    trocados: novoPadrao.size,
    lista: lista.map((n) => (novoPadrao.has(n.cfop) ? { ...n, padrao: novoPadrao.get(n.cfop) === n.complemento } : n)),
  };
}
