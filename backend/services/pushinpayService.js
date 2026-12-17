const axios = require('axios');

// Integração com o gateway PIX PushinPay (app.pushinpay.com.br).
// Documentação: https://app.theneo.io/pushinpay/pix
//  - Autenticação: "Authorization: Bearer <token>" (token criado no painel da
//    PushinPay → Integrações), que vem SOMENTE de variável de ambiente.
//  - Valores em CENTAVOS (mínimo 50 = R$ 0,50).
//  - Consulta de transação: a PushinPay só autoriza UMA consulta por minuto
//    ("Caso seja feito requisições abaixo desse tempo sua conta poderá ser
//    bloqueada"). Por isso o sistema confirma o pagamento pelo WEBHOOK e só
//    consulta quando o cliente pede ("Já paguei"), respeitando o intervalo.

const DEFAULT_API_URL = 'https://api.pushinpay.com.br/api';

// A PushinPay recusa cobranças abaixo de R$ 0,50
const MIN_PIX_AMOUNT = 0.5;

// Aviso obrigatório (Termos de Uso da PushinPay, item 4.10): precisa aparecer
// "de maneira clara, destacada e acessível" antes de o cliente pagar.
// Sem ele a conta pode ser penalizada ou bloqueada.
const PROCESSOR_NOTICE = 'A PUSHIN PAY atua exclusivamente como processadora de pagamentos e não possui qualquer '
    + 'responsabilidade pela entrega, suporte, conteúdo, qualidade ou cumprimento das obrigações relacionadas aos '
    + 'produtos ou serviços oferecidos pelo vendedor.';

const unavailable = () => Object.assign(new Error('Pagamentos temporariamente indisponíveis. Tente novamente em alguns minutos.'), { status: 503 });

const getConfig = () => {
    const apiUrl = (process.env.PUSHINPAY_API_URL || DEFAULT_API_URL).replace(/\/+$/, '');
    const token = process.env.PUSHINPAY_TOKEN;
    if (!token) {
        console.error('[pushinpay] PUSHINPAY_TOKEN não configurado');
        throw unavailable();
    }
    return { apiUrl, token };
};

const headers = (token) => ({
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
});

// URL que a PushinPay chama quando o status da cobrança muda. Leva o segredo
// PUSHINPAY_WEBHOOK_TOKEN (o webhook não tem assinatura): sem ele, ou sem um
// PUBLIC_URL https (ex.: rodando no computador), a cobrança sai sem webhook e o
// pagamento é confirmado pela consulta do botão "Já paguei".
const webhookUrl = () => {
    const base = String(process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
    const secret = process.env.PUSHINPAY_WEBHOOK_TOKEN;
    if (!secret || !/^https:\/\//i.test(base)) return null;
    return `${base}/api/payment/webhook/pushinpay?token=${encodeURIComponent(secret)}`;
};

// Texto de erro que a PushinPay devolveu (para o log; nunca vai para o cliente)
const gatewayMessage = (error) => {
    const data = error.response && error.response.data;
    if (!data) return '';
    if (typeof data === 'string') return data.slice(0, 300);
    return String(data.error || data.message || JSON.stringify(data)).slice(0, 300);
};

// Gera a cobrança PIX. Chamado UMA vez por pedido (a API não tem chave de
// idempotência: repetir depois de um timeout poderia criar cobrança dupla).
// Aceita os mesmos dados do outro gateway; a PushinPay só usa o valor.
const generatePixPayment = async ({ amount }) => {
    const { apiUrl, token } = getConfig();
    const value = Math.round(Number(amount) * 100);
    const body = { value };
    const callback = webhookUrl();
    if (callback) body.webhook_url = callback;

    try {
        const response = await axios.post(`${apiUrl}/pix/cashIn`, body, { headers: headers(token), timeout: 30000 });
        const data = response.data || {};
        const image = typeof data.qr_code_base64 === 'string' && /^data:image\/(png|jpeg|gif|webp);base64,/.test(data.qr_code_base64)
            ? data.qr_code_base64
            : null;
        const result = {
            transactionId: data.id ? String(data.id) : null,
            pixCopyPaste: typeof data.qr_code === 'string' ? data.qr_code : null,
            pixQRCode: image,
        };
        if (!result.transactionId || !result.pixCopyPaste) {
            throw new Error('Resposta da PushinPay sem código PIX ou ID da transação');
        }
        if (Number(data.value) && Number(data.value) !== value) {
            console.warn(`[pushinpay] cobrança ${result.transactionId} criada com valor ${data.value} (pedido: ${value} centavos)`);
        }
        return result;
    } catch (error) {
        const status = error.response ? error.response.status : 'sem resposta';
        const reason = gatewayMessage(error);
        console.error(`[pushinpay] Falha ao gerar PIX (status ${status}): ${error.message}${reason ? ` — ${reason}` : ''}`);

        // Valor acima do limite da conta: o cliente pode escolher menos cotas
        if (/limite/i.test(reason)) {
            throw Object.assign(new Error('O valor deste pedido passa do limite do PIX. Escolha um pacote menor.'), { status: 400 });
        }
        // Recusa da conta (ex.: "Vendas suspensas", token inválido): o motivo vai
        // para o painel do admin; o cliente vê só que o pagamento está indisponível.
        const err = unavailable();
        err.gatewayReason = reason || error.message;
        err.gatewayStatus = status;
        throw err;
    }
};

// Consulta uma cobrança (GET /transactions/{id}). Só chamar respeitando o
// intervalo de 1 minuto por transação (quem chama controla isso).
// Devolve { status, valueCents } — status 'not_found' quando a PushinPay não
// conhece o id — ou null se a consulta falhar.
const getTransaction = async (transactionId) => {
    const { apiUrl, token } = getConfig();
    try {
        const response = await axios.get(`${apiUrl}/transactions/${encodeURIComponent(transactionId)}`, {
            headers: headers(token),
            timeout: 15000,
        });
        const data = response.data || {};
        if (Array.isArray(data) || !data.status) return { status: 'not_found', valueCents: NaN };
        return { status: String(data.status).toLowerCase(), valueCents: Number(data.value) };
    } catch (error) {
        if (error.response && error.response.status === 404) return { status: 'not_found', valueCents: NaN };
        const status = error.response ? error.response.status : 'sem resposta';
        console.warn(`[pushinpay] Falha ao consultar a transação ${transactionId} (status ${status}): ${error.message}`);
        return null;
    }
};

module.exports = {
    generatePixPayment, getTransaction, webhookUrl,
    MIN_PIX_AMOUNT, PROCESSOR_NOTICE, DEFAULT_API_URL,
};
