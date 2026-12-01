import { describe, it, expect } from 'vitest';
import { formaDaNatureza, parDaForma, padroesParaForma } from '../src/questor/forma-pagamento';

/** À vista ou a prazo pela descrição da natureza (01/12). Descrições da lista da Alfa. */
const lista = [
  { cfop: '1102', complemento: '001', descricao: 'Compra para comerc - a vista', padrao: false },
  { cfop: '1102', complemento: '002', descricao: 'Compra para comerc - a prazo', padrao: true },
  { cfop: '1102', complemento: '003', descricao: 'Compra para comerc - prod agrop - a vista', padrao: false },
  { cfop: '1118', complemento: '001', descricao: 'COMPRAS PARA COMERCIALIZACAO A VISTA', padrao: false },
  { cfop: '1118', complemento: '002', descricao: 'COMPRAS PARA COMERCIALIZACAO A PRAZO', padrao: true },
  { cfop: '1105', complemento: '002', descricao: 'Compra para comerc - a prazo', padrao: true },
  { cfop: '1910', complemento: '001', descricao: 'Entrada de bonificação, doação ou brinde', padrao: true },
];

describe('à vista ou a prazo pela descrição', () => {
  it('lê a forma, com ou sem acento e em maiúsculas', () => {
    expect(formaDaNatureza('Compra para comerc - a vista')).toBe('vista');
    expect(formaDaNatureza('DESP. ADM. à Vista')).toBe('vista');
    expect(formaDaNatureza('COMPRAS PARA COMERCIALIZACAO A PRAZO')).toBe('prazo');
    expect(formaDaNatureza('Entrada de bonificação')).toBeNull();
    expect(formaDaNatureza(null)).toBeNull();
  });

  it('acha o par pela descrição, não pelo número', () => {
    expect(parDaForma(lista, '1102', '002', 'vista')).toBe('001'); // não o 003 (prod agrop)
    expect(parDaForma(lista, '1102', '001', 'vista')).toBe('001');
    expect(parDaForma(lista, '1118', '001', 'prazo')).toBe('002');
    expect(parDaForma(lista, '1105', '002', 'vista')).toBeNull(); // sem par na lista
    expect(parDaForma(lista, '1910', '001', 'prazo')).toBeNull(); // sem forma
    expect(parDaForma(lista, '1102', '999', 'vista')).toBeNull();
  });

  it('troca só o padrão de quem tem par', () => {
    const r = padroesParaForma(lista, 'vista');
    expect(r.trocados).toBe(2);
    expect(r.lista.filter((n) => n.padrao).map((n) => `${n.cfop}.${n.complemento}`).sort())
      .toEqual(['1102.001', '1105.002', '1118.001', '1910.001']);
    expect(padroesParaForma(lista, 'prazo').trocados).toBe(0);
  });
});
