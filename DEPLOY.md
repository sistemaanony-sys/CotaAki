# Deploy — passo a passo

Ordem: **banco → backend → site → admin → teste**. Cada etapa depende da anterior.
Nunca cole senhas ou chaves no código nem no chat: só nos painéis dos serviços.

## 0. Resumo — tudo que vai em cada painel

### 0.1. Antes de ir ao ar (pendências de segurança)

- [ ] **Trocar a senha do usuário do banco** no Atlas (*Database Access → Edit → Edit Password*):
      a atual apareceu num print. Atualize o `MONGO_URI` no Render **e** no `backend/.env` local.
- [ ] **Usuário do banco só com o necessário**: papel *Read and write to any database* (ou só o banco
      `rifas`), não *Atlas Admin*.
- [ ] **Regenerar a chave secreta da AlphaHub** (`sk_live_...`): ela foi colada num chat. Use a nova só
      no Render e no `.env` local.
- [ ] **Plano do Render**: `starter` (pago) para vender. O `free` dorme após 15 min e o aviso de PIX pago atrasa.
- [ ] **Primeiro acesso ao painel**: ative a verificação em duas etapas (obrigatória em produção).

### 0.2. Render (backend) — *Environment*

**Obrigatórias — sem elas o servidor não sobe em produção:**

| Variável | Valor | Onde pegar |
|---|---|---|
| `NODE_ENV` | `production` | já vem no `render.yaml` |
| `MONGO_URI` | `mongodb+srv://USUARIO:SENHA@...mongodb.net/rifas?retryWrites=true&w=majority` | Atlas → *Connect → Drivers* (passo 1) |
| `JWT_SECRET` | gerado pelo Render (mín. 32 caracteres) | automático (`generateValue`) |
| `PUBLIC_URL` | `https://<seu-backend>.onrender.com` | endereço que o Render deu ao serviço |
| `CORS_ORIGINS` | `https://<seu-site>` (sem `/` no fim; vários separados por vírgula) | endereço do site (passo 3) |
| `TURNSTILE_SECRET_KEY` | Secret Key do Turnstile | Cloudflare → Turnstile (passo 3.5) |
| `ALPHAHUB_WEBHOOK_SECRET` | `whsec_...` | AlphaHub → webhook (passo 4) — obrigatória quando há `ALPHAHUB_SECRET_KEY` |
| `PUSHINPAY_TOKEN` e `PUSHINPAY_WEBHOOK_TOKEN` | token da API e segredo do webhook | obrigatórias quando `PAYMENT_GATEWAY=pushinpay` (passo 4.1) |

**Para vender e para os e-mails:**

| Variável | Valor | Observação |
|---|---|---|
| `ALPHAHUB_SECRET_KEY` | `sk_live_...` (a **nova**, regenerada) | AlphaHub → Integrações → API Keys |
| `SITE_NAME` | `Cota Aki` | nome nas mensagens |
| `SMTP_HOST` | `smtp.gmail.com` | |
| `SMTP_PORT` | `465` | já vem no `render.yaml` |
| `SMTP_USER` | e-mail remetente (Gmail) | os valores SMTP já funcionam no seu `backend/.env` local: copie de lá |
| `SMTP_PASS` | **senha de app** do Gmail (16 letras) | não é a senha normal da conta |
| `SMTP_FROM` | `Cota Aki <seu@gmail.com>` | vazio = usa `SMTP_USER` |
| `SECURITY_ALERT_EMAIL` | e-mail que recebe os alarmes críticos | vazio = e-mail dos admins |

**Já preenchidas pelo `render.yaml` (não precisa mexer):**
`NODE_VERSION=22`, `TOTP_ENCRYPTION_KEY` (gerada), `TRUST_PROXY=1`, `JWT_EXPIRES_IN=2d`,
`ADMIN_JWT_EXPIRES_IN=12h`, `RESERVATION_MINUTES=30`, `MAX_ORDER_PERCENT=20`,
`MAX_QUOTAS_PER_ORDER=5000`, `MAX_UNPAID_ORDERS_PER_HOUR=5`, `PASSWORD_CHANGES_PER_DAY=3`,
`ADMIN_PASSWORD_CHANGES_PER_DAY=2`.

**Deixe vazias / não crie:**
- `ALPHAHUB_API_URL` — só para o simulador local; em produção o padrão já é a API real.
- `WHATSAPP_PROVIDER`, `ZAPI_*`, `EVOLUTION_*` — recuperação de conta é só por e-mail por enquanto.
- `REQUIRE_ADMIN_2FA` — o padrão em produção já é ligado. **Não** coloque `false`.
- `ALLOW_NO_CAPTCHA` — desligaria o CAPTCHA do cadastro. Não use.
- Opcionais: `ALPHAHUB_WEBHOOK_IPS` (IPs do webhook, se a AlphaHub publicar), `TOTP_ISSUER` (padrão `Cota Aki`).

### 0.3. Netlify ou Vercel (site) — *Environment variables*

| Variável | Valor |
|---|---|
| `VITE_API_URL` | `https://<seu-backend>.onrender.com/api` |
| `VITE_TURNSTILE_SITE_KEY` | Site Key (pública) do Turnstile |

Antes de publicar o site, rode no computador `node scripts/set-backend-url.mjs https://<seu-backend>.onrender.com`
e envie ao GitHub: libera o endereço do backend na proteção (CSP) do site. Sem isso o build falha.

### 0.4. Colocar a versão nova no ar

O código novo está no branch `auditoria-seguranca-troca`. O Render publica o `main`.
1. **Primeiro** cadastre as variáveis acima no Render (as obrigatórias novas, como
   `ALPHAHUB_WEBHOOK_SECRET`, derrubariam o servidor se faltassem).
2. Depois, no GitHub, abra o pull request do branch para o `main` e faça o merge:
   o Render publica sozinho (`autoDeploy`).
3. Confira `https://<seu-backend>.onrender.com/api/health` → `"status":"ok"` e siga o teste final (passo 5).

## 1. Banco (MongoDB Atlas) — cloud.mongodb.com

1. Crie um cluster (o M0 gratuito serve para começar).
2. **Database Access** → crie um usuário com senha longa e aleatória (botão "Autogenerate").
3. **Network Access** → libere só o necessário. O Render (plano free) não tem IP fixo,
   então será preciso `0.0.0.0/0` — por isso a senha do usuário do banco precisa ser forte.
4. **Connect → Drivers** → copie a string `mongodb+srv://...` (é o `MONGO_URI`).

> ⚠️ Se for usar um banco **antigo** com clientes reais: antes de ligar o backend novo,
> verifique as cotas com status `reserved`. O backend novo libera automaticamente reservas
> com mais de 40 min — se algum cliente pagou e a cota ficou "reservada", ele perderia o número.

## 2. Backend (Render) — dashboard.render.com

1. **New → Blueprint** → escolha este repositório (ele lê o `render.yaml`).
2. Preencha as variáveis pedidas:
   - `MONGO_URI` = string do passo 1
   - `PUBLIC_URL` = endereço que o Render deu ao serviço (ex.: `https://rafflehub-api.onrender.com`).
     **Obrigatório**: sem ele o backend não sobe.
   - `CORS_ORIGINS` = endereço do site (ex.: `https://rafflehub.netlify.app`). **Obrigatório**: sem ele
     o backend não sobe. Se o site ainda não existe, escolha agora o nome dele (Netlify e Vercel
     deixam escolher o subdomínio) e use esse endereço. Só `https://`, sem `/` no final.
     Quando um site for apagado, **tire o endereço dele daqui** (outra pessoa pode registrar o nome).
   - `ALPHAHUB_SECRET_KEY` e `ALPHAHUB_WEBHOOK_SECRET` = gateway PIX (sem elas o site funciona,
     mas não vende). Veja o passo 4.
   - `TURNSTILE_SECRET_KEY` = "Secret Key" do CAPTCHA (veja o passo 3.5)
3. Espere o deploy e abra `https://<backend>/api/health` → deve mostrar `"status":"ok"`.
4. Crie o administrador. A senha é **pedida na tela** e não aparece enquanto você digita
   (mínimo 12 caracteres, com maiúscula, minúscula e número). Nunca coloque a senha no comando:
   ela ficaria salva no histórico do terminal.
   - Plano pago: no Render, aba **Shell**:
     ```bash
     npm run create-admin -- seu@email.com "Seu Nome"
     ```
   - Plano gratuito (sem Shell): no seu computador, na pasta `backend`, apontando para o Atlas
     (PowerShell):
     ```powershell
     $env:MONGO_URI="mongodb+srv://..."; npm run create-admin -- seu@email.com "Seu Nome"
     ```
     Feche o terminal depois, para a string do banco não ficar na memória da sessão.

## 3. Site (Netlify ou Vercel)

1. No seu computador, aponte o site para o backend novo e salve no repositório:
   ```bash
   node scripts/set-backend-url.mjs https://<backend>.onrender.com
   ```
2. **Netlify**: Add new site → Import from Git → este repositório (lê o `netlify.toml`).
   **Vercel**: Add New → Project → este repositório (lê o `vercel.json`).
3. Variável de ambiente: `VITE_API_URL` = `https://<backend>.onrender.com/api` (obrigatória: o build
   falha sem ela, ou se ela não bater com o endereço do passo 1)
4. Variável de ambiente: `VITE_TURNSTILE_SITE_KEY` = "Site Key" do CAPTCHA (passo 3.5)
5. Se o endereço final do site for diferente do que você pôs em `CORS_ORIGINS`, corrija lá no Render.

## 3.5. CAPTCHA do cadastro (Cloudflare Turnstile, gratuito)

Impede robôs de criarem contas em massa para reservar cotas sem pagar.

1. Crie uma conta grátis em dash.cloudflare.com → menu **Turnstile** → **Add widget**.
2. Hostname: o endereço do site (ex.: `rafflehub.netlify.app`). Modo: **Managed**.
3. A Cloudflare mostra duas chaves:
   - **Site Key** (pública) → no Netlify/Vercel, variável `VITE_TURNSTILE_SITE_KEY`; publique o site de novo.
   - **Secret Key** (secreta) → no Render, variável `TURNSTILE_SECRET_KEY`.
4. Configure as **duas** — são obrigatórias: sem a secreta o backend não sobe, e sem a pública
   o build do site falha.

## 4. Gateway de pagamento (AlphaHub)

Documentação: https://alphahub-sub.online/docs

1. **Chave da API**: no painel da AlphaHub, *Integrações → API Keys*, copie a chave **secreta**
   (`sk_live_...`) para `ALPHAHUB_SECRET_KEY` no Render. A pública (`pk_live_...`) é só leitura e
   não é usada. A chave secreta fica **só** no Render: nunca no código, no chat ou no git.
2. **Webhook**: cadastre um webhook com endpoint `https://<backend>.onrender.com/api/payment/webhook`
   e os eventos `approved`, `failed`, `expired`, `med`, `med_cancelled`, `chargeback`, `refunded`.
   (A AlphaHub exige 2FA ativo na conta para gerenciar webhooks.) Copie o segredo `whsec_...`
   para `ALPHAHUB_WEBHOOK_SECRET` no Render. Sem ele, com a chave definida, o backend não sobe.
3. **IP Whitelist (recomendado)**: em *Integrações → API Keys*, restrinja a chave secreta aos
   IPs de saída do Render (*Render → serviço → Connect → Outbound*).

Como funciona:
- O PIX é gerado com `POST /api/pix` (header `X-Api-Key`). A AlphaHub exige nome, e-mail,
  telefone e **CPF** do pagador: o site pede o CPF na primeira compra e guarda no cadastro.
- O webhook é conferido pela assinatura HMAC-SHA256 do corpo (`X-Webhook-Signature`) e o pedido
  é achado pelo `transaction_code`. As cotas só são entregues se o `amount` pago cobrir o pedido.
- `approved` entrega as cotas; `failed`/`expired` cancelam o pedido; `med`, `chargeback` e
  `refunded` retiram as cotas. `med_cancelled` (MED encerrado a seu favor) **não devolve as cotas
  sozinho**: aparece no log/auditoria (`med_cancelado`) para você resolver com o cliente.
- O PIX da AlphaHub vale **30 minutos**. Use `RESERVATION_MINUTES=30` para a reserva durar o mesmo
  tempo (menos pagamentos atrasados indo para a lista de reembolso).

## 4.0. Gateway de pagamento Efí (atual)

Documentação: https://dev.efipay.com.br/docs/api-pix/credenciais

1. **Aplicação** (Efí → API → Aplicações → Criar): só a **API Pix**, com estes escopos em Produção **e**
   Homologação: *Alterar cobranças*, *Consultar cobranças*, *Consultar Pix*, *Alterar Webhooks*,
   *Consultar Webhooks*. **Nunca** marque *Enviar Pix*, *Alterar Pix* (devolução), *Pagar QR Code*
   nem nada de configurações/split: com eles, quem tivesse as credenciais tiraria dinheiro da conta.
2. **Certificado** (*Meus certificados*): um `.p12` para Produção e outro para Homologação. É uma senha:
   nunca no GitHub, nunca no OneDrive, não precisa instalar no Windows. No Render vai **em texto**
   na variável `EFI_CERT_BASE64` (o `.p12` convertido em base64, uma linha só): o *Secret File* do
   Render só aceita texto colado e estragaria o arquivo binário. (`EFI_CERT_PATH` = caminho do arquivo,
   só para rodar no computador.)
   - Se a produção responder **"401 Nonexistent certificate for specified account"** com o certificado
     *Ativo* no painel e as credenciais certas: a Efí registrou o certificado com defeito. **Crie outro
     certificado de produção** (pode ter até 5) e use o novo. Foi o que aconteceu em 18/12/2026.
3. **Chave Pix aleatória** na conta Efí → `EFI_PIX_KEY` (aparece no copia e cola de todos os clientes).
4. **Render → Environment**: `EFI_CLIENT_ID`, `EFI_CLIENT_SECRET`, `EFI_PIX_KEY`, `EFI_CERT_BASE64`
   (salvar e esperar publicar sem erro: nada muda para os clientes) e, por último, `PAYMENT_GATEWAY=efi`.
   `EFI_WEBHOOK_TOKEN` (segredo longo) só é preciso se for cadastrar o webhook.
5. **Conferir antes de ligar**: `node scripts/efi-check.js --cobranca` (na pasta backend, com as
   variáveis de produção) cria uma cobrança de R$ 0,05 que ninguém paga, confirma token + certificado
   e depois cancela a cobrança.

Como funciona:
- PIX = cobrança imediata (`PUT /v2/cob/:txid`), com txid `cotaaki<id do pedido>` (repetir nunca
  cria cobrança dupla) e o mesmo prazo da reserva. O QR é desenhado a partir do copia e cola.
- **A prova do pagamento é a consulta à Efí** (`GET /v2/cob/:txid`, com o certificado). O servidor
  confere sozinho, a cada 30 s, os PIX pendentes e os que fecharam há pouco (quem pagou no último
  segundo) e, a cada 10 min, os pagos dos últimos 30 dias (devolução/MED retira as cotas).
- **Webhook** (opcional, só acelera): a Efí exige mTLS no servidor que recebe, e o Render não faz
  mTLS. O cadastro é feito pelo `scripts/efi-check.js --webhook <URL>`, com a URL
  `https://<backend>/api/payment/webhook/efi?hmac=<EFI_WEBHOOK_TOKEN>&ignorar=`. Sem o segredo:
  401 e alarme crítico. Mesmo com o segredo, nada é entregue sem a Efí confirmar.
- Pedido cancelado ou expirado → o QR Code é **removido na Efí** (ninguém paga PIX que não vale mais).
- Gateway recusando ou fora do ar → alarme "O gateway de pagamento recusou gerar PIX" no painel.

## 4.1. Gateway de pagamento PushinPay

A troca de gateway é **uma variável**: `PAYMENT_GATEWAY=pushinpay` faz os pedidos **novos** saírem
pela PushinPay. Cada pedido guarda o gateway em que foi gerado: os pedidos antigos da AlphaHub
continuam sendo confirmados e estornados pela AlphaHub. **Mantenha as variáveis da AlphaHub no
Render por pelo menos 30 dias depois da troca** (estornos e MED de compras antigas chegam por lá).

1. **Conta**: a conta PushinPay precisa estar **aprovada e nominal**. Contas abertas a partir de
   01/12/2026 só recebem depois de concluir *Conta Nominal* no painel da PushinPay. Antes disso a API
   responde "Vendas suspensas" e nenhum PIX é gerado (o painel do site mostra o alarme
   "O gateway de pagamento recusou gerar PIX").
2. **Render → Environment**: `PUSHINPAY_TOKEN` (token da API, *Integrações*) e `PUSHINPAY_WEBHOOK_TOKEN`
   (segredo longo e aleatório). Por último, `PAYMENT_GATEWAY=pushinpay`.
3. **Webhook no painel da PushinPay** (*Configurações → Integrações → Webhooks → Adicionar*):
   URL **`https://<backend>.onrender.com/api/payment/webhook/pushinpay`** (o endereço do **backend**,
   não o do site), ligue **"Usar Authorization"** e cole o mesmo valor de `PUSHINPAY_WEBHOOK_TOKEN`.
   Cadastre um webhook para cada tipo de evento que o painel oferecer (ex.: MED). O painel testa a URL
   antes de salvar: ela responde 200 quando o Authorization está certo.
   Cada cobrança também é criada com a própria `webhook_url` (com o segredo), então a confirmação de
   pagamento funciona mesmo sem webhook no painel.

Como funciona:
- PIX gerado com `POST /api/pix/cashIn`, valor em **centavos** (mínimo R$ 0,50). Não precisa de CPF.
- **Consulta ao gateway**: a PushinPay só autoriza **uma consulta por minuto** e pode bloquear a conta
  se passar disso. Por isso a confirmação é pelo **webhook**; o site só consulta quando o cliente toca
  em **"Já paguei"**, no máximo uma vez a cada 65 s por cobrança.
- O webhook não tem assinatura: ele só é aceito com o segredo (cabeçalho `Authorization` ou `?token=`
  na URL). Sem o segredo: 401 e alarme **crítico** no painel. O valor pago (centavos) precisa cobrir o
  pedido. `paid` entrega as cotas; `expired`/`canceled` cancelam o pedido pendente; estorno/MED
  retiram as cotas; qualquer aviso desconhecido vira alarme para conferir no painel da PushinPay.
- **Aviso obrigatório** (Termos de Uso da PushinPay, item 4.10): a tela do PIX mostra
  "A PUSHIN PAY atua exclusivamente como processadora de pagamentos...". Não remova: sem ele a conta
  pode ser bloqueada.

## 4.2. Recuperação de conta (e-mail e WhatsApp)

No login, "Esqueci minha senha" deixa o cliente escolher onde receber um código de 6 dígitos:
no **e-mail** ou no **WhatsApp** (telefone) do cadastro. O código vale 15 minutos, aceita 5
tentativas e só pode ser usado uma vez. Trocar a senha derruba as sessões antigas.
Contas de **admin** só recuperam pelo site com o **2FA ligado**, e depois ainda precisam do código do
autenticador para entrar (o e-mail sozinho nunca dá acesso ao painel). Admin sem 2FA: `npm run create-admin -- <email>`.

**Troca de e-mail** (Minha conta): pede a senha atual e envia um código para o e-mail **novo**; a troca só
vale depois de digitar o código (15 min, 5 tentativas). O e-mail antigo recebe um aviso da troca.

- **E-mail (SMTP)**: `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`.
  Com Gmail: `smtp.gmail.com`, porta `465`, e uma **senha de app** (Conta Google → Segurança →
  Verificação em duas etapas → Senhas de app). Para volume maior, use um serviço como Brevo ou
  Zoho com o domínio do site (os e-mails caem menos no spam).
- **WhatsApp**: `WHATSAPP_PROVIDER=zapi` com `ZAPI_INSTANCE_ID`, `ZAPI_TOKEN` e `ZAPI_CLIENT_TOKEN`,
  ou `WHATSAPP_PROVIDER=evolution` com `EVOLUTION_API_URL`, `EVOLUTION_API_KEY` e `EVOLUTION_INSTANCE`.
- Canal sem configuração aparece como "Indisponível" no site. Fora de produção, o código é só
  escrito no console do backend (para testar no computador).
- `SITE_NAME` = nome do site nas mensagens (padrão `Cota Aki`).

**Atendimento (Fale conosco)**: a equipe responde e encerra os chamados no próprio painel; o cliente vê a
resposta no site, em "Minhas mensagens" (enviar mensagem exige login).

## 4.3. Rifa principal e ordem no site

No painel, em **Rifas**: **Tornar principal** coloca a rifa em destaque no topo do site (só uma por
vez; tirar o destaque devolve à lista). As setas **↑ ↓** definem a ordem das outras (2ª, 3ª...).
Sem principal escolhida, a rifa mais nova aparece no topo. Ao sortear, a rifa deixa de ser a principal.
No site, só uma rifa fica aberta (grande) por vez: tocar em outra abre ela e fecha a anterior.

**Logos do rodapé**: painel → **Configurações** → "Logos do rodapé" (até 12). Cada logo pode ter nome,
**grupo** (título no site, ex.: "Certificado", "Segurança") e **link de verificação** (https). Selos de
certificação (Reclame Aqui, Site Blindado, ebit...) só podem ser usados se a empresa tiver o selo de verdade.
Aparecem no fim do site, acima do copyright.

## 4.5. Sorteio (procedimento obrigatório)

1. **Antes** de o resultado (ex.: Loteria Federal) ser divulgado, clique em **Desativar** na rifa.
   Isso encerra as vendas e registra o horário (público na página de Resultados).
   Com as vendas encerradas, trocas de números ficam bloqueadas.
2. Depois do resultado: **Sortear vencedor** → digite o número → **Verificar**
   (cada verificação fica na auditoria).
3. Informe a **origem do resultado** (ex.: "Loteria Federal, concurso 5912, 29/11/2026, 1º prêmio")
   e confirme. Ela aparece publicamente para os participantes conferirem.
   Números comprados depois do encerramento das vendas não podem ser o vencedor.

## 4.6. Atendimento (Fale conosco)

- O cliente envia a dúvida pelo cartão **"Dúvidas? Fale com a nossa equipe"** (rodapé do site).
  É preciso estar logado; a resposta aparece em **"Minhas mensagens"**.
- No painel, seção **Atendimento**: abertas / respondidas / encerradas, busca, conversa,
  resposta (o cliente vê no site) e atalhos de **WhatsApp** e **e-mail**.
- O formulário usa o mesmo CAPTCHA do cadastro (Turnstile, ação `contact`) e tem limite de
  envios por conexão. O código de acesso fica só criptografado (hash) no banco.

## 5. Teste final (5 minutos)

- [ ] `https://<backend>/api/health` → ok
- [ ] Painel `https://<backend>/admin` → login do admin funciona
- [ ] Criar uma rifa de teste (R$ 0,01, 10 cotas) e ativar
- [ ] No site: cadastrar (o CAPTCHA aparece), comprar 1 cota, pagar o PIX de R$ 0,01
- [ ] Em até 1 min a cota aparece como paga em "Meus números" e no painel
- [ ] Estornar o PIX de teste no painel da AlphaHub → a cota volta a ficar disponível
- [ ] Enviar uma dúvida pelo "Fale conosco", responder no painel e conferir a resposta no site
- [ ] Excluir/desativar a rifa de teste

## Depois de publicar

- Ative a verificação em duas etapas (2FA) no GitHub, Render, Netlify/Vercel e Atlas.
- Rode `npm audit` nas pastas raiz e `backend/` uma vez por mês.
- Imagens enviadas pelo painel ficam **no MongoDB** (não se perdem em deploys). O plano gratuito
  do Atlas (M0) tem 512 MB no total: prefira fotos otimizadas (até ~500 KB cada).
  Acompanhe o espaço em Atlas → Database → Collections (`images.chunks`).
