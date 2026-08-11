# cartas-sync

Robô que copia cotas de consórcio contempladas de dois parceiros
("Parceiro Principal" e "Jorge Consórcios") para a planilha Google
Sheets que alimenta https://cartascontempladasmt.manus.space (ou seu
domínio próprio, depois da migração).

Substitui a automação que antes rodava numa Cloud Computer paga do Manus.

## Setup (uma vez só)

1. Nas configurações deste repositório no GitHub, vá em
   **Settings → Secrets and variables → Actions → New repository secret**.
2. Nome: `CARTAS_SYNC_SECRET`. Valor: o mesmo segredo já configurado no
   Google Apps Script que grava na planilha (não commitar esse valor em
   nenhum arquivo).
3. Pronto — o workflow em `.github/workflows/sync-cartas.yml` já roda
   sozinho, de hora em hora, Seg-Sex 8h-19h e Sáb 8h-12h (horário de
   Brasília).

## Rodar manualmente

Na aba **Actions** do repositório, escolha o workflow "Sincronizar Cartas
Contempladas" e clique em **Run workflow**.

## Rodar localmente (teste)

```bash
npm install
npx playwright install --with-deps chromium
CARTAS_SYNC_SECRET=xxxxx node sync_direto_site_para_planilha.js --force
```

Ou, sem enviar nada de verdade: `npm run dry-run`.
