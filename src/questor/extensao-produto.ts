/**
 * Extensão lembrada por produto (03/12, Deysi: "se for produto de limpeza tem que ir na
 * 010"; Mateus: "extensão já é pra ir automático").
 *
 * Quando alguém escolhe a extensão num item, ela fica guardada para aquele produto do
 * fornecedor (código do fornecedor) e aquele CFOP, na empresa. Daí em diante, todo item
 * desse produto que não tem extensão escolhida na linha vai com ela, em vez do padrão do
 * CFOP: nas notas novas, nas que já estão no sistema e quando o CFOP muda depois.
 *
 * A escolha feita na linha continua mandando. Se a empresa é sempre à vista ou sempre a
 * prazo, a extensão lembrada vai para o par da forma da empresa (1556.010 → 1556.009).
 */
import { parDaForma, type Forma } from './forma-pagamento';

type Natureza = { cfop: string; complemento: string; descricao: string | null; padrao: boolean };

/** Igual ao UPPER(TRIM()) do SQLite, que só sobe as letras sem acento. */
export const codProduto = (v: unknown) => String(v ?? '').trim().replace(/[a-z]/g, (c) => c.toUpperCase());

export const chaveExtensao = (cProd: unknown, cfop: unknown) => `${codProduto(cProd)}|${String(cfop ?? '').trim()}`;

/**
 * Os itens com a extensão lembrada onde a linha não tem uma escolhida para o CFOP dela.
 * Item que recebe a lembrada sai com `complemento_origem: 'produto'`.
 */
export function comExtensoesAprendidas<T extends Record<string, any>>(
  itens: T[], aprendidas: Map<string, string>, lista: Natureza[], forma: Forma | null | undefined,
): T[] {
  if (!aprendidas.size || !lista.length) return itens;
  return itens.map((i) => {
    const cfop = String(i.cfop_novo ?? '').trim();
    const doCfop = lista.filter((n) => n.cfop === cfop);
    if (!doCfop.length) return i;
    if (doCfop.some((n) => n.complemento === String(i.complemento ?? '').trim())) return i;
    const lembrada = aprendidas.get(chaveExtensao(i.c_prod, cfop));
    if (!lembrada || !doCfop.some((n) => n.complemento === lembrada)) return i;
    const final = forma ? (parDaForma(lista, cfop, lembrada, forma) ?? lembrada) : lembrada;
    return { ...i, complemento: final, complemento_origem: 'produto' };
  });
}
