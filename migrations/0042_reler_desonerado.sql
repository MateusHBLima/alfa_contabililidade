-- ICMS desonerado (03/12, Taís: relatório por CFOP com R$ 5,33 a mais que as notas).
--
-- O valor contábil do item passou a descontar o desonerado quando o vNF da nota desconta.
-- As notas que já entraram com a soma dos itens diferente do vNF voltam a ser lidas do XML
-- original (só os valores fiscais; CFOP, extensão e conferência ficam como estão) na
-- próxima vez que a nota, o relatório ou o arquivo do Questor forem abertos.
UPDATE itens SET valores_lidos = 0
 WHERE nota_id IN (
   SELECT n.id FROM notas n JOIN itens i ON i.nota_id = n.id
    WHERE n.valor_total IS NOT NULL
    GROUP BY n.id
   HAVING ABS(SUM(COALESCE(i.valor_contabil, 0)) - n.valor_total) >= 0.01
 );
