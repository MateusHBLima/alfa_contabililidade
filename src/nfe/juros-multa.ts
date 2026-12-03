/**
 * Nota de DÉBITO de juros e multa (03/12, Taís; LC 214/2025): finNFe 6 com tpNFDebito 04.
 * Os itens vêm como compra (tomate, arroz), mas é cobrança de atraso: em qualquer empresa
 * cai em outras entradas (x949) com a extensão 050, se a empresa tiver.
 */

/** Nota de débito de multa e juros (NF-e finNFe 6, tpNFDebito 04). */
export function notaDeJurosEMulta(nota: { finNFe?: string | null; tpNFDebito?: string | null }): boolean {
  return String(nota.finNFe ?? '').trim() === '6' && String(nota.tpNFDebito ?? '').trim() === '04';
}

/** Outras entradas do mesmo destino do CFOP de saída: 5xxx -> 1949, 6xxx -> 2949, 7xxx -> 3949. */
export function cfopOutrasEntradas(cfopSaida: string | null | undefined): string {
  const d = String(cfopSaida ?? '').trim()[0];
  return `${d === '6' ? '2' : d === '7' ? '3' : '1'}949`;
}

/** finNFe e tpNFDebito do XML original (só leitura), para notas importadas antes da 0040. */
export function finalidadeDoXml(xml: string): { finNFe: string | null; tpNFDebito: string | null } {
  const tag = (t: string) => xml.match(new RegExp(`<${t}>\\s*([^<\\s]+)\\s*</${t}>`))?.[1] ?? null;
  return { finNFe: tag('finNFe'), tpNFDebito: tag('tpNFDebito') };
}
