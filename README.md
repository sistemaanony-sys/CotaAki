# Cota Aki — Plataforma de Rifas

| Parte | Tecnologia | Onde roda |
|---|---|---|
| Site do cliente (raiz do projeto) | React 19 + Vite + TypeScript | Netlify ou Vercel |
| API + painel admin (`backend/`) | Node.js + Express + MongoDB (Mongoose) | Render |

O painel administrativo é servido pelo próprio backend em **`/admin`**
(ex.: `https://<seu-backend>.onrender.com/admin`).

## Estrutura

```
App.tsx, index.tsx, types.ts     # app React
components/                      # telas e componentes
services/api.ts                  # ÚNICO lugar com a URL da API
services/raffleService.ts        # rifas
backend/server.js                # servidor Express
backend/routes, controllers, models, middleware
backend/public/index-unificado.html   # painel admin
backend/createAdmin.js           # cria/promove administrador
```

## Rodando localmente

**Atalho (Windows):** dê dois cliques em `iniciar-local.cmd`. Ele liga o backend (:5000), o
simulador de PIX (:5056) e o site (:3000) — só o que estiver desligado — e abre o site e o painel.
O painel fica em **um endereço só**: `http://localhost:5000/admin`.

Requer **Node.js 22 LTS** (o Node 18 já está fora de suporte).

### 1. Backend

```bash
cd backend
cp .env.example .env      # preencha MONGO_URI e JWT_SECRET
npm install
npm run dev               # http://localhost:5000  (painel em /admin)
```

Criar (ou recuperar) um administrador:

```bash
npm run create-admin -- seu@email.com "Seu Nome"
# a senha é pedida na tela, sem aparecer (não fica no histórico do terminal)
```

Se o e-mail já existir, o usuário vira admin e a senha é redefinida.

### 2. Frontend

```bash
# na raiz do projeto
echo VITE_API_URL=http://localhost:5000/api > .env.local
npm install
npm run dev               # http://localhost:3000
npm run typecheck         # checagem de tipos (TypeScript strict)
npm run build:admin-css   # regenera backend/public/admin.css (após mudar classes do painel)
# O servidor de desenvolvimento só aceita este computador. Para testar no celular:
#   DEV_HOST=0.0.0.0 npm run dev
npm run build             # build de produção em dist/
```

## Deploy

> **Passo a passo completo (banco → backend → site → teste): [DEPLOY.md](DEPLOY.md).**

**Netlify/Vercel (frontend):** rode `node scripts/set-backend-url.mjs https://<seu-backend>` (libera o
backend na CSP) e defina a variável `VITE_API_URL` (ex.: `https://<seu-backend>.onrender.com/api`).
Não existe endereço padrão no código: **o build falha** sem `VITE_API_URL`, sem https ou se a CSP
não liberar esse backend.

**Render (backend):** diretório raiz `backend`, comando `npm start`. Variáveis:

| Variável | Obrigatória | Descrição |
|---|---|---|
| `MONGO_URI` | sim | conexão do MongoDB Atlas |
| `JWT_SECRET` | sim | segredo aleatório longo (veja `.env.example`) |
| `NODE_ENV` | sim | `production` |
| `JWT_EXPIRES_IN` | não | validade do login dos clientes (padrão `2d`) |
| `CORS_ORIGINS` | **sim** (produção) | endereço(s) do site, separados por vírgula; só https, sem caminho. Sem ele o servidor não sobe |
| `PUBLIC_URL` | **sim** (produção) | URL pública do backend (links das imagens). Sem ele o servidor não sobe |
| `ALPHAHUB_SECRET_KEY`, `ALPHAHUB_WEBHOOK_SECRET` | para vender | gateway PIX AlphaHub (`ALPHAHUB_API_URL` só para o simulador local) |
| `SECURITY_ALERT_EMAIL` | não | quem recebe por e-mail os alarmes **críticos** (vazio = e-mail dos admins) |
| `PASSWORD_CHANGES_PER_DAY` · `ADMIN_PASSWORD_CHANGES_PER_DAY` | não | trocas de senha por conta a cada 24 h (padrão 3 · 2) |

## API

| Método | Rota | Acesso |
|---|---|---|
| GET | `/api/health` | público (só informa se o banco está no ar) |
| POST | `/api/auth/register` · `/api/auth/login` | público (CAPTCHA no cadastro + limite de tentativas) |
| POST | `/api/auth/logout` | logado (encerra a sessão em todos os aparelhos) |
| GET | `/api/auth/my-numbers` | logado (só os números do próprio cliente) |
| GET | `/api/raffles` · `/api/raffles/:id` | público (sem receita nem dados de clientes) |
| GET | `/api/raffles/:id/top-buyers` | público (maiores compradores: nome abreviado e quantidade de cotas) |
| POST | `/api/payment/create-order` | logado |
| POST | `/api/payment/webhook` | gateway (assinatura HMAC) |
| GET · POST | `/api/admin/2fa` · `/2fa/setup` · `/2fa/enable` · `/2fa/disable` | admin (exigem a senha) |
| GET | `/api/raffles/admin/all` | admin |
| PATCH | `/api/raffles/:id/toggle` | admin |
| DELETE | `/api/raffles/:id` | admin |
| POST | `/api/admin/create-raffle` (multipart, campo `image`) | admin |
| GET | `/api/admin/stats` · `/api/admin/refunds` · `/api/admin/swaps` | admin |
| GET | `/api/admin/raffle/:id/buyers` · `/api/admin/customer/:id/numbers` | admin |
| GET · POST | `/api/admin/raffle/:id/draw` (verificar · confirmar sorteio) | admin |
| POST · DELETE | `/api/admin/settings/logo` | admin |
| POST | `/api/admin/swap-quota` | admin |
| GET · POST | `/api/admin/security/alerts` · `/api/admin/security/alerts/ack` | admin (alarmes de segurança) |
| PUT | `/api/auth/me/password` | logado (admin: senha atual **e** código 2FA; limite de trocas por dia) |
| GET | `/api/customers?q=&page=&limit=` | admin |
| GET | `/api/raffles/results` · `/api/settings` | público (ganhador com nome abreviado · só a logo) |

Toda rota **admin** exige login de administrador **feito pelo painel** (o login de admin feito no
site do cliente não abre a API do painel) **e**, em produção, a verificação em duas etapas ativa
(sem ela, o admin só acessa a configuração do 2FA). O painel em `/admin` é uma página pública,
mas sem login ele não mostra nenhum dado.

## Alarmes de segurança (detector de invasão)

Cada tentativa de ataque que o sistema bloqueia vira um **alarme** no painel (menu **Segurança**).
**Crítico** e **alto** tocam uma sirene no painel, piscam uma faixa vermelha e o título da aba, mostram
um aviso de PERIGO e (se permitido) um aviso do computador; crítico também vai por **e-mail**
(`SECURITY_ALERT_EMAIL`, ou o e-mail dos admins). O mesmo ataque do mesmo IP vira um contador no
mesmo alarme. Ficam 180 dias no banco (coleção `securityalerts`).

O que dispara alarme (e é bloqueado):
- **Iscas e varredura**: `.env`, `.git`, WordPress, phpMyAdmin... e rotas de admin falsas
  (ex.: `/api/admin/login`) — respondem como uma rota qualquer inexistente.
- **Injeções**: operadores do MongoDB (`$ne`, `email[$gt]`), `__proto__`, XSS, SQL, `../`, JNDI/comandos,
  campos de privilégio (`isAdmin`...) enviados ao cadastro/conta. Senhas e códigos nunca são lidos.
- **Login**: token falsificado (assinatura errada, `alg: none`), cliente tentando o painel, login de
  admin do site usado no painel, senha errada no admin, **senha certa + 2FA errado** (vira crítico no 3º),
  conta bloqueada por força bruta, limites de tentativas, login de admin de IP novo.
- **Senha, e-mail e 2FA**: trocas de senha acima do limite por dia, senha/e-mail do admin alterados,
  recuperação da conta de admin (pedido e tentativa sem o 2FA), 2FA desativado, força bruta nos códigos.
- **Pagamento e dados**: webhook com assinatura falsa, valor menor, exportação da base de clientes.

Se um invasor que tem a senha travar o painel (2FA errado 20x em 24 h), rode
`npm run create-admin -- <email>`: troca a senha e destrava a conta.

**Bateria de ataques** (na pasta `backend`): `npm run test:security` — sobe o sistema com um MongoDB
em memória e um gateway falso (não toca o banco real nem manda e-mail) e confere que cada porta está
fechada e que cada tentativa dispara o alarme. Rode de novo sempre que mexer em login, senha,
pagamento, sorteio ou segurança.

## Segurança e pagamento

- **Pedidos (`Order`)**: cada compra gera um pedido salvo no banco. O webhook localiza o pedido
  pelo `transactionId` (ou `orderId`) e entrega as cotas do pedido. Números e cliente **nunca**
  vêm do payload do gateway. Webhook repetido não entrega em dobro; valor pago menor é recusado.
- **Reservas expiram** após `RESERVATION_MINUTES` (padrão 15). Um pagamento que chega depois
  recebe os mesmos números (ou substitutos sorteados); se não houver cotas livres, o pedido fica
  `paid` com `shortfall > 0` e o log avisa para **reembolsar** o cliente.
- **Limite de tentativas** (por IP): login 8/15 min por conta e 40/15 min por IP, cadastro 10/hora,
  pedidos 15/10 min, API 300/min. Além disso, **15 senhas erradas numa conta (de qualquer IP)
  bloqueiam a conta por 30 min** — contra ataques distribuídos (botnet). Os contadores ficam no
  MongoDB (coleção `ratelimits`, com e-mail/IP em hash): não zeram quando o servidor reinicia.
  IP do visitante: as máquinas internas do Render (10.x, 192.168.x...) são sempre tratadas como proxy
  e vale o primeiro IP público da cadeia (não dá para falsificar). O painel → Segurança mostra o IP
  que o servidor enxerga, para conferir.
- **Um pedido pendente por cliente em cada rifa**, garantido por índice único no banco.
- **Contra robôs que reservam e não pagam**: no máximo `MAX_ORDER_PERCENT`% da rifa por pedido
  (padrão 20%, mínimo 10 cotas, teto `MAX_QUOTAS_PER_ORDER` = 5.000); por conta, na última hora,
  no máximo 2x esse limite em cotas não pagas na mesma rifa e `MAX_UNPAID_ORDERS_PER_HOUR` (5) PIX
  não pagos no total. Cadastro com CAPTCHA (Cloudflare Turnstile): `TURNSTILE_SECRET_KEY` (backend) e
  `VITE_TURNSTILE_SITE_KEY` (site) são obrigatórios em produção.
- **Bloqueio de conta não tranca o dono**: com a conta bloqueada por senhas erradas (de terceiros),
  o admin com 2FA ainda entra mandando senha **e** código certos na mesma tentativa. Códigos 2FA
  errados têm limite próprio (10 por 30 min), que só conta quando a senha está certa.
- **Sorteio**: a data/hora do sorteio é **só informativa** (aparece no site); nada acontece sozinho.
  O admin encerra as vendas desativando a rifa **antes** do resultado da Loteria e lança o vencedor.
  Ao desativar, os PIX não pagos são cancelados na hora. Cota só é entregue com as vendas abertas:
  **pagamento que chega depois vai para reembolso** (ninguém reserva e paga só se ganhar). O vencedor
  precisa ter **pago** antes de as vendas serem encerradas.
- **Trocas de senha limitadas**: 3 por dia (cliente) e 2 por dia (admin), somando área do cliente,
  painel e "Esqueci minha senha". Toda troca manda e-mail de aviso ao dono da conta. Senha **e e-mail**
  do admin só mudam com o código 2FA — inclusive pela recuperação por e-mail (quem tomar só o e-mail
  do admin não troca a senha dele).
- **Ataques lentos**: além dos limites curtos, 50 senhas erradas ou 20 códigos 2FA errados em 24 h
  bloqueiam a conta; no máximo 5 códigos de recuperação por conta por dia. Os códigos (recuperação e
  troca de e-mail) contam a tentativa ANTES de conferir: pedidos em paralelo não furam o limite de 5.
- **Reembolsos**: pagamentos atrasados sem cotas livres aparecem em destaque no topo do painel.
- **Sem scripts de terceiros**: o Tailwind é compilado no build (site e painel). O site em produção
  tem CSP e headers de segurança no `vercel.json` — **se o endereço do backend mudar, rode
  `node scripts/set-backend-url.mjs https://<novo-backend>`**. O QR Code do PIX é gerado no navegador.
- **Fotos leves**: o site pede as fotos à Vercel (`images` no `vercel.json`, `components/Photo.tsx`), que
  reduz e guarda a cópia por 31 dias; o backend não manda a foto a cada visitante. Se falhar, abre a original.
- **Segredos fracos**: em produção o backend não sobe se `JWT_SECRET` tiver menos de 32 caracteres
  ou `ALPHAHUB_WEBHOOK_SECRET` menos de 16.
- **Senha de administrador**: mínimo 12 caracteres, com maiúscula, minúscula e número.
- **Auditoria**: toda ação de admin que altera dados é registrada no log (`[auditoria] ...`).
- **Dependências**: `npm audit` sem vulnerabilidades no site e no backend (rodar de novo todo mês).
- **Headers**: nosniff, X-Frame-Options, HSTS (produção), CSP no painel (sem script inline: o código
  fica em `backend/public/admin.js`) e CSP `sandbox` nas imagens enviadas.
- **Uploads**: a extensão vem do tipo da imagem e o conteúdo é conferido pelos bytes iniciais.
  As imagens (fotos das rifas e logo) ficam **no próprio MongoDB** (GridFS, coleções
  `images.files`/`images.chunks`): sobrevivem a deploys e reinícios. O link continua
  `/uploads/<nome>`. Imagens antigas da pasta `backend/uploads`: `npm run migrate-uploads`.
- **Sessões**: token de admin dura 12 h; trocar a senha invalida todos os tokens anteriores.
- **Simulador de PIX** (`dev/payment-simulator.js`): só liga com `ALPHAHUB_API_URL` apontando para ele e
  só simula cobranças de teste (`tx_local_...`) — nunca "paga" um pedido real.
- Rifa com cotas pagas não pode ser excluída (só desativada).

## Pendências conhecidas

1. **AlphaHub**: fazer um PIX real de teste (R$ 0,01) para confirmar o formato do webhook na
   prática (a documentação tem exemplos inconsistentes) e usar `RESERVATION_MINUTES=30`
   (validade do PIX deles).

> Contadores de vendas: as cotas vendidas/reservadas de cada rifa são contadas direto na
> coleção `quotas`, e o webhook de pagamento atualiza as estatísticas do cliente
> (`totalQuotasPurchased`, `totalSpent`, `participatedRaffles`) e a receita da rifa.
