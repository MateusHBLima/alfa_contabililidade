-- Extensão lembrada por produto (03/12, Deysi e Mateus: "extensão já é pra ir automático").
--
-- Escolheu a extensão de um item, ela fica para aquele produto do fornecedor (código do
-- fornecedor, em maiúsculas) e aquele CFOP, na empresa. Os itens desse produto sem
-- extensão escolhida na linha passam a ir com ela, em vez do padrão do CFOP.
CREATE TABLE IF NOT EXISTS extensoes_produto (
  tenant_id    TEXT NOT NULL,
  empresa_id   TEXT NOT NULL,
  emit_cnpj    TEXT NOT NULL,
  c_prod       TEXT NOT NULL,   -- UPPER(TRIM(código do produto no fornecedor))
  cfop         TEXT NOT NULL,   -- 4 dígitos: 1556
  complemento  TEXT NOT NULL,   -- 3 dígitos: 010
  x_prod       TEXT,
  definido_por TEXT,
  definido_em  TEXT NOT NULL,
  PRIMARY KEY (tenant_id, empresa_id, emit_cnpj, c_prod, cfop)
);

-- O que já foi escolhido à mão até hoje vale como lembrança (a nota mais nova ganha).
INSERT OR REPLACE INTO extensoes_produto
  (tenant_id, empresa_id, emit_cnpj, c_prod, cfop, complemento, x_prod, definido_por, definido_em)
SELECT n.tenant_id, n.empresa_id, n.emit_cnpj, UPPER(TRIM(i.c_prod)), TRIM(i.cfop_novo), i.complemento,
       i.x_prod_original, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM itens i JOIN notas n ON n.id = i.nota_id
 WHERE i.complemento_origem = 'manual' AND COALESCE(i.complemento, '') <> ''
   AND TRIM(COALESCE(i.c_prod, '')) <> '' AND COALESCE(n.emit_cnpj, '') <> ''
   AND TRIM(COALESCE(i.cfop_novo, '')) <> ''
 ORDER BY n.dh_emi, n.id, i.n_item;
