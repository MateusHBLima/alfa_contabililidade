import { XMLParser } from 'fast-xml-parser';
import { ErroParserNFe, type EventoNFe, type ItemNFe, type NotaFiscal, type ValoresFiscais } from './tipos';

/**
 * Leitor de NF-e (modelo 55).
 *
 * Aceita tanto o XML de autorizacao (`nfeProc`, com protocolo) quanto a NF-e crua (`NFe`).
 * O parser e usado SOMENTE para leitura. A geracao do XML corrigido nao passa por aqui
 * - ver serializer.ts e o comentario la sobre por que nao reserializamos.
 */

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@',
  parseTagValue: false, // tudo string: evita 0110 virar 110 e 7.50 virar 7.5
  parseAttributeValue: false,
  trimValues: true,
  // A NF-e usa namespace default, mas alguns emissores mandam prefixo (ns0:, nfe:).
  // Removemos o prefixo para que o caminho de acesso seja sempre o mesmo.
  transformTagName: (tag) => (tag.includes(':') ? tag.slice(tag.indexOf(':') + 1) : tag),
});

type No = Record<string, any>;

function comoArray<T>(v: T | T[] | undefined): T[] {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

function texto(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s.length ? s : null;
}

function numero(v: unknown): number | null {
  const s = texto(v);
  if (s === null) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** A tag do ICMS varia com o regime (ICMS00, ICMS60, ICMSSN102...). Achamos qual veio. */
function extrairCstIcms(imposto: No | undefined): string | null {
  const icms = imposto?.['ICMS'];
  if (!icms || typeof icms !== 'object') return null;
  for (const chave of Object.keys(icms)) {
    const grupo = icms[chave];
    if (grupo && typeof grupo === 'object') {
      const cst = texto(grupo['CST']) ?? texto(grupo['CSOSN']);
      if (cst) return cst;
    }
  }
  return null;
}

/**
 * XML de EVENTO da NF-e (`procEventoNFe` ou `evento` cru): cancelamento, carta de
 * correcao, manifestacao. Nao e nota - nao tem item, nao tem CFOP.
 *
 * Devolve null quando o arquivo nao e evento, para o importador seguir o caminho
 * normal. Existe porque, no primeiro lote real (78 arquivos), o evento de
 * cancelamento saiu como "recusada - nao encontrei o elemento NFe": tecnicamente
 * avisado, na pratica invisivel. Cancelamento que passa despercebido e nota
 * cancelada sendo escriturada.
 *
 * Atencao aos dois `nProt`: o de `detEvento` e o protocolo de AUTORIZACAO da nota
 * atingida; o de `retEvento` e o protocolo do proprio evento. Nao sao o mesmo.
 */
const NOME_EVENTO: Record<string, string> = {
  '110111': 'Cancelamento',
  '110112': 'Cancelamento por substituição',
  '110110': 'Carta de correção',
  '210200': 'Confirmação da operação',
  '210210': 'Ciência da operação',
  '210220': 'Desconhecimento da operação',
  '210240': 'Operação não realizada',
};

export function lerEventoNFe(xml: string): EventoNFe | null {
  // Barato antes de caro: a esmagadora maioria dos arquivos e nota.
  if (!/<(\w+:)?(procEventoNFe|evento|envEvento)[\s>]/.test(xml)) return null;
  let raiz: No;
  try {
    raiz = parser.parse(xml) as No;
  } catch {
    return null;
  }
  const proc = raiz['procEventoNFe'];
  const evento = proc?.['evento'] ?? raiz['evento'] ?? raiz['envEvento']?.['evento'];
  const inf = (Array.isArray(evento) ? evento[0] : evento)?.['infEvento'];
  if (!inf) return null;

  const chNFe = texto(inf['chNFe']);
  const tpEvento = texto(inf['tpEvento']);
  if (!chNFe || !/^\d{44}$/.test(chNFe) || !tpEvento) return null;

  const det = inf['detEvento'] ?? {};
  const ret = proc?.['retEvento']?.['infEvento'] ?? {};
  return {
    chNFe,
    tpEvento,
    descricao: NOME_EVENTO[tpEvento] ?? texto(det['descEvento']) ?? `Evento ${tpEvento}`,
    nSeqEvento: texto(inf['nSeqEvento']),
    dhEvento: texto(inf['dhEvento']),
    justificativa: texto(det['xJust']) ?? texto(det['xCorrecao']),
    protocoloNota: texto(det['nProt']),
    protocoloEvento: texto(ret['nProt']),
    cStat: texto(ret['cStat']),
    numeroNota: String(Number(chNFe.slice(25, 34))),
    serieNota: String(Number(chNFe.slice(22, 25))),
    emitCnpj: chNFe.slice(6, 20),
    cancela: tpEvento === '110111' || tpEvento === '110112',
  };
}

/** Soma um campo dentro do grupo de imposto, qualquer que seja a variante (ICMS00, ICMSSN900, IPITrib...). */
function doGrupo(grupo: No | undefined, campo: string): number {
  if (!grupo || typeof grupo !== 'object') return 0;
  for (const k of Object.keys(grupo)) {
    const g = grupo[k];
    if (g && typeof g === 'object') {
      const v = numero(g[campo]);
      if (v !== null) return v;
    }
  }
  return 0;
}

const centavos = (v: number) => Math.round(v * 100) / 100;

/**
 * Valores fiscais do item, como o livro de entradas os soma por CFOP.
 * Retorno da Tais, 22/09: o relatorio somava so o valor dos produtos, e o dela
 * soma o valor contabil - a Sailor ficou R$ 42,43 diferente (frete e outras
 * despesas de duas notas), e so um CFOP fechou.
 */
export function valoresFiscaisDoItem(prod: No, imposto: No | undefined): ValoresFiscais {
  const n = (v: unknown) => numero(v) ?? 0;
  const icms = imposto?.['ICMS'];
  const v = {
    vDesc: n(prod['vDesc']),
    vFrete: n(prod['vFrete']),
    vSeg: n(prod['vSeg']),
    vOutro: n(prod['vOutro']),
    vBC: doGrupo(icms, 'vBC'),
    vICMS: doGrupo(icms, 'vICMS'),
    vBCST: doGrupo(icms, 'vBCST'),
    vST: doGrupo(icms, 'vICMSST'),
    vFCPST: doGrupo(icms, 'vFCPST'),
    vIPI: doGrupo(imposto?.['IPI'], 'vIPI'),
  };
  const vProd = n(prod['vProd']);
  return {
    ...v,
    valorContabil: centavos(vProd - v.vDesc + v.vFrete + v.vSeg + v.vOutro + v.vST + v.vFCPST + v.vIPI),
    vICMSDeson: doGrupo(icms, 'vICMSDeson'),
  };
}

/**
 * ICMS desonerado (03/12, Taís: "não sai 83.172, sai 83.178"). Quando o fornecedor tira
 * o desonerado do total da nota (vNF = produtos - desonerado), o item também tem que
 * tirar, senão a soma por CFOP fica maior que as notas. Só desconta quando é isso que
 * fecha com o vNF: há nota que traz o desonerado só como informação, sem descontar.
 */
export function descontarDesonerado<T extends { fiscal?: ValoresFiscais }>(itens: T[], vNF: number | null): T[] {
  const deson = centavos(itens.reduce((s, i) => s + (i.fiscal?.vICMSDeson ?? 0), 0));
  if (!deson || vNF === null) return itens;
  const soma = centavos(itens.reduce((s, i) => s + (i.fiscal?.valorContabil ?? 0), 0));
  if (Math.abs(soma - vNF) < 0.01 || Math.abs(soma - deson - vNF) >= 0.01) return itens;
  return itens.map((i) => (i.fiscal?.vICMSDeson
    ? { ...i, fiscal: { ...i.fiscal, valorContabil: centavos(i.fiscal.valorContabil - i.fiscal.vICMSDeson) } }
    : i));
}

export function parseNFe(xml: string): NotaFiscal {
  let raiz: No;
  try {
    raiz = parser.parse(xml) as No;
  } catch (e) {
    throw new ErroParserNFe(`XML invalido: ${(e as Error).message}`);
  }

  const proc = raiz['nfeProc'];
  const nfe = proc?.['NFe'] ?? raiz['NFe'];
  if (!nfe) {
    throw new ErroParserNFe(
      'Nao encontrei o elemento NFe. O arquivo e uma NF-e modelo 55? (CT-e, NFS-e e NF3-e estao fora do escopo)',
    );
  }

  const infNFe = nfe['infNFe'];
  if (!infNFe) throw new ErroParserNFe('NFe sem infNFe.');

  // O Id vem como "NFe" + 44 digitos.
  const id = texto(infNFe['@Id']) ?? '';
  const chave = id.replace(/^NFe/i, '').replace(/\D/g, '');
  if (chave.length !== 44) {
    throw new ErroParserNFe(`Chave de acesso invalida (esperava 44 digitos, veio "${id}").`);
  }

  const ide = infNFe['ide'] ?? {};
  const modelo = texto(ide['mod']);
  if (modelo && modelo !== '55') {
    throw new ErroParserNFe(
      `Modelo ${modelo} fora do escopo. A plataforma trata NF-e modelo 55 (cláusula 1.2.3 do contrato).`,
    );
  }

  const dhEmi = texto(ide['dhEmi']) ?? texto(ide['dEmi']);
  const competencia = dhEmi ? dhEmi.slice(0, 7) : null;

  const emit = infNFe['emit'] ?? {};
  const emitCnpj = (texto(emit['CNPJ']) ?? texto(emit['CPF']) ?? '').replace(/\D/g, '');
  if (!emitCnpj) throw new ErroParserNFe('Nota sem CNPJ/CPF do emitente.');

  const dest = infNFe['dest'] ?? {};
  const total = infNFe['total']?.['ICMSTot'] ?? {};

  const dets = comoArray<No>(infNFe['det']);
  if (dets.length === 0) throw new ErroParserNFe('Nota sem itens (det).');

  const lidos: ItemNFe[] = dets.map((det, i) => {
    const prod = det['prod'] ?? {};
    const nItem = Number(texto(det['@nItem']) ?? String(i + 1));
    const cfop = texto(prod['CFOP']);
    const xProd = texto(prod['xProd']);
    if (!cfop) throw new ErroParserNFe(`Item ${nItem} sem CFOP.`);
    if (!xProd) throw new ErroParserNFe(`Item ${nItem} sem xProd.`);

    // cEAN vem como "SEM GTIN" quando o produto nao tem codigo de barras.
    const ean = texto(prod['cEAN']);
    const eanValido = ean && /^\d{8,14}$/.test(ean) ? ean : null;

    return {
      nItem,
      cProd: texto(prod['cProd']),
      cEAN: eanValido,
      xProd,
      NCM: texto(prod['NCM']),
      CEST: texto(prod['CEST']),
      CFOP: cfop,
      uCom: texto(prod['uCom']),
      qCom: numero(prod['qCom']),
      vUnCom: numero(prod['vUnCom']),
      vProd: numero(prod['vProd']),
      cstIcms: extrairCstIcms(det['imposto']),
      temIbsCbs: det['imposto']?.['IBSCBS'] !== undefined,
      fiscal: valoresFiscaisDoItem(prod, det['imposto']),
    };
  });
  const itens = descontarDesonerado(lidos, numero(total['vNF']));

  return {
    chave,
    numero: texto(ide['nNF']),
    serie: texto(ide['serie']),
    modelo,
    dhEmi,
    tpNF: texto(ide['tpNF']),
    finNFe: texto(ide['finNFe']),
    tpNFDebito: texto(ide['tpNFDebito']),
    competencia,
    emit: {
      cnpj: emitCnpj,
      nome: texto(emit['xNome']),
      uf: texto(emit['enderEmit']?.['UF']),
    },
    dest: {
      cnpj: (texto(dest['CNPJ']) ?? texto(dest['CPF']) ?? '').replace(/\D/g, '') || null,
      nome: texto(dest['xNome']),
      uf: texto(dest['enderDest']?.['UF']),
    },
    vNF: numero(total['vNF']),
    protocolo: texto(proc?.['protNFe']?.['infProt']?.['nProt']),
    itens,
  };
}

/** SHA-256 do XML original, em hex. Prova de que o arquivo guardado e o que chegou. */
export async function hashXml(xml: string): Promise<string> {
  const bytes = new TextEncoder().encode(xml);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
