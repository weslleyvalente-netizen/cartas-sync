# cartas-sync

Robô que copia cotas de consórcio contempladas de dois parceiros
("Parceiro Principal" e "Jorge Consórcios") para a planilha Google
Sheets que alimenta https://cartascontempladasmt.manus.space (ou seu
domínio próprio, depois da migração).

Substitui a automação que antes rodava numa Cloud Computer paga do Manus.

## Setup (uma vez só)

1. Nas configurações deste repositório no GitHub, vá em
   **Settings → Secrets and variables → Actions → New repository secret**.
2. Nome: `SUPABASE_SERVICE_ROLE_KEY`. Valor: a chave `service_role` do
   painel Supabase → Project Settings → API (mesmo projeto Supabase usado
   por `catalogo-motos-site`; não commitar esse valor em nenhum arquivo).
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
SUPABASE_SERVICE_ROLE_KEY=xxxxx node sync_direto_site_para_supabase.js --force
```

Ou, sem enviar nada de verdade: `npm run dry-run`.

## Minutos do GitHub Actions (repositório privado)

Se este repositório for **privado**, os minutos do GitHub Actions são
contabilizados contra a franquia mensal gratuita (2.000 min/mês no plano
Free). O agendamento deste workflow roda ~65 vezes por semana (Seg-Sex de
hora em hora, 8h-19h, mais Sáb 8h-12h), e mesmo consumindo poucos minutos
por execução, isso soma uma fração considerável dessa franquia ao longo do
mês. Depois do primeiro mês de uso, vale checar
**Settings → Billing** do repositório/conta para confirmar que o consumo
está dentro do esperado.

Alternativamente, um repositório **público** tem minutos de Actions
ilimitados e gratuitos — mas isso expõe publicamente as URLs dos parceiros
e o ID da planilha configurados em `config.json`. É uma troca que vale
decidir conscientemente, não deixar por padrão.

## Desativação automática por inatividade

O GitHub desativa automaticamente workflows disparados por `schedule`
depois de **60 dias sem nenhum commit** no repositório (e envia um e-mail
ao dono do repositório avisando disso). Como a ideia aqui é "configurar e
esquecer", vale de vez em quando checar a aba **Actions** para confirmar
que o workflow ainda está ativo, fazer algum commit trivial de tempos em
tempos, ou simplesmente reativar o workflow pela aba Actions caso receba
esse e-mail — do contrário, a sincronização para silenciosamente.
