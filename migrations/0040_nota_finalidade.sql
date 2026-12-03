-- Finalidade da nota (03/12, Taís): nota de DÉBITO de juros e multa (finNFe 6,
-- tpNFDebito 04) vem com os itens normais (tomate, arroz), mas é cobrança de atraso:
-- em qualquer empresa cai no 1949.050 (outras entradas - juros e multa). Guardar a
-- finalidade deixa a tela avisar e o importador decidir.
ALTER TABLE notas ADD COLUMN fin_nfe TEXT;
ALTER TABLE notas ADD COLUMN tp_nf_debito TEXT;
