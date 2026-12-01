-- À vista ou a prazo por empresa (01/12, pedido da Taís).
--
-- "às vezes eu tô fazendo uma empresa que é tudo à vista, às vezes uma que é tudo a
-- prazo": a forma fica na empresa, aparece na tela da nota e decide a extensão padrão
-- de cada CFOP (1102.001 à vista, 1102.002 a prazo). Vazio = sem forma fixa.
ALTER TABLE empresas ADD COLUMN forma_pagamento TEXT;
