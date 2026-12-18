const fs = require('fs');
const https = require('https');
const axios = require('axios');

// Integração com a API Pix da Efí (antiga Gerencianet) — https://dev.efipay.com.br
//  - Toda chamada usa o CERTIFICADO da conta (.p12, mTLS) + token OAuth
//    (client_id/client_secret). Tudo vem de variáveis de ambiente; o certificado
//    fica em base64 numa variável do Render (EFI_CERT_BASE64) ou num arquivo local (EFI_CERT_PATH).
//  - Cobrança imediata (cob) com txid NOSSO (PUT /v2/cob/:txid): repetir a mesma
//    chamada nunca cria cobrança dupla (a Efí recusa txid repetido).
//  - A prova de pagamento é SEMPRE a consulta GET /v2/cob/:txid feita com o
//    certificado. Aviso de webhook, se existir, só antecipa essa consulta.
//  - Escopos usados: cob.write, cob.read, pix.read, webhook.write, webhook.read.
//    Nenhum escopo que tira dinheiro da conta (envio/devolução de Pix).

const API_URLS = {
    producao: 'https://pix.api.efipay.com.br',
    homologacao: 'https://pix-h.api.efipay.com.br',
};

// A Efí aceita centavos; o site já exige R$ 1,00 no mínimo
const MIN_PIX_AMOUNT = 0.01;

const unavailable = () => Object.assign(new Error('Pagamentos temporariamente indisponíveis. Tente novamente em alguns minutos.'), { status: 503 });

const isSandbox = () => String(process.env.EFI_SANDBOX || '').toLowerCase() === 'true';
const apiUrl = () => String(process.env.EFI_API_URL || API_URLS[isSandbox() ? 'homologacao' : 'producao']).replace(/\/+$/, '');

// Certificado (.p12) — lido uma vez. Sem ele a Efí recusa qualquer chamada.
let agentCache = null;
const certAgent = () => {
    if (agentCache) return agentCache;
    let pfx = null;
    if (process.env.EFI_CERT_BASE64) pfx = Buffer.from(process.env.EFI_CERT_BASE64, 'base64');
    else if (process.env.EFI_CERT_PATH) pfx = fs.readFileSync(process.env.EFI_CERT_PATH);
    if (!pfx) {
        // Só o servidor falso dos testes (http local) dispensa o certificado
        if (/^http:\/\/127\.0\.0\.1[:/]/.test(apiUrl())) return undefined;
        console.error('[efi] certificado não configurado (EFI_CERT_PATH ou EFI_CERT_BASE64)');
        throw unavailable();
    }
    agentCache = new https.Agent({ pfx, passphrase: process.env.EFI_CERT_PASSWORD || '', keepAlive: true });
    return agentCache;
};

// O token só precisa do client_id/secret; a chave Pix é exigida para cobrança e webhook
const credentials = ({ needKey = true } = {}) => {
    const id = process.env.EFI_CLIENT_ID;
    const secret = process.env.EFI_CLIENT_SECRET;
    const key = process.env.EFI_PIX_KEY;
    if (!id || !secret || (needKey && !key)) {
        console.error(`[efi] ${needKey ? 'EFI_CLIENT_ID, EFI_CLIENT_SECRET e EFI_PIX_KEY são obrigatórios' : 'EFI_CLIENT_ID e EFI_CLIENT_SECRET são obrigatórios'}`);
        throw unavailable();
    }
    return { id, secret, key };
};

// Token OAuth (vale 1 h): reaproveitado até 1 min antes de vencer
let tokenCache = { value: null, until: 0 };
const getToken = async () => {
    if (tokenCache.value && Date.now() < tokenCache.until) return tokenCache.value;
    const { id, secret } = credentials({ needKey: false });
    const response = await axios.post(`${apiUrl()}/oauth/token`, { grant_type: 'client_credentials' }, {
        httpsAgent: certAgent(),
        headers: { Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`, 'Content-Type': 'application/json' },
        timeout: 20000,
    });
    const data = response.data || {};
    if (!data.access_token) throw new Error('Efí não devolveu o token de acesso');
    tokenCache = { value: data.access_token, until: Date.now() + (Math.max(120, Number(data.expires_in) || 3600) - 60) * 1000 };
    return tokenCache.value;
};

const call = async (method, path, data, extraHeaders = {}) => {
    const token = await getToken();
    try {
        return await axios({
            method, url: `${apiUrl()}${path}`, data,
            httpsAgent: certAgent(),
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...extraHeaders },
            timeout: 20000,
        });
    } catch (error) {
        // Token revogado antes da hora: descarta para a próxima chamada pegar outro
        if (error.response && error.response.status === 401) tokenCache = { value: null, until: 0 };
        throw error;
    }
};

// Texto do erro da Efí (para o log e o alarme do admin; nunca vai para o cliente)
const gatewayMessage = (error) => {
    const data = error.response && error.response.data;
    if (!data) return '';
    if (typeof data === 'string') return data.slice(0, 300);
    return [data.nome, data.mensagem || data.message || data.error_description || data.error].filter(Boolean).join(': ').slice(0, 300)
        || JSON.stringify(data).slice(0, 300);
};

// txid da Efí: 26 a 35 letras/números. Usamos "cotaaki" + id do pedido (24 hex) = 31.
const txidFor = (orderId) => `cotaaki${String(orderId)}`.replace(/[^a-zA-Z0-9]/g, '').slice(0, 35);

// Gera a cobrança PIX imediata do pedido.
const generatePixPayment = async ({ amount, orderId, quantity, expiresInSeconds }) => {
    const { key } = credentials();
    const txid = txidFor(orderId);
    const body = {
        calendario: { expiracao: Math.max(60, Math.round(Number(expiresInSeconds) || 1800)) },
        valor: { original: (Math.round(Number(amount) * 100) / 100).toFixed(2) },
        chave: key,
        solicitacaoPagador: `Cota Aki - ${quantity} cota(s)`.slice(0, 140),
    };
    try {
        const response = await call('put', `/v2/cob/${txid}`, body);
        const data = response.data || {};
        const result = {
            transactionId: String(data.txid || txid),
            pixCopyPaste: typeof data.pixCopiaECola === 'string' ? data.pixCopiaECola : null,
            // A imagem do QR é desenhada no navegador a partir do copia e cola
            pixQRCode: null,
        };
        if (!result.pixCopyPaste) throw new Error('Resposta da Efí sem o código PIX (pixCopiaECola)');
        if (data.valor && data.valor.original && data.valor.original !== body.valor.original) {
            console.warn(`[efi] cobrança ${txid} criada com valor ${data.valor.original} (pedido: ${body.valor.original})`);
        }
        return result;
    } catch (error) {
        const status = error.response ? error.response.status : 'sem resposta';
        const reason = gatewayMessage(error) || error.message;
        console.error(`[efi] Falha ao gerar PIX (status ${status}): ${reason}`);
        const err = unavailable();
        err.gatewayReason = reason;
        err.gatewayStatus = status;
        throw err;
    }
};

// Consulta a cobrança. Devolve { status, amount, refundedAmount, inProcessRefund }
// (valores em reais; status em minúsculas: ativa | concluida | removida_...),
// { status: 'not_found' } se a Efí não conhece o txid, ou null se falhar.
const getTransaction = async (txid) => {
    try {
        const response = await call('get', `/v2/cob/${encodeURIComponent(txid)}`);
        const data = response.data || {};
        const pix = Array.isArray(data.pix) ? data.pix : [];
        const cents = (v) => Math.round(Number(v) * 100) || 0;
        let paid = 0;
        let refunded = 0;
        let inProcess = 0;
        for (const p of pix) {
            paid += cents(p.valor);
            for (const d of (Array.isArray(p.devolucoes) ? p.devolucoes : [])) {
                if (d.status === 'DEVOLVIDO') refunded += cents(d.valor);
                else if (d.status === 'EM_PROCESSAMENTO') inProcess += cents(d.valor);
            }
        }
        return {
            status: String(data.status || '').toLowerCase(),
            amount: paid / 100,
            refundedAmount: refunded / 100,
            inProcessRefund: inProcess / 100,
        };
    } catch (error) {
        if (error.response && error.response.status === 404) return { status: 'not_found', amount: 0, refundedAmount: 0, inProcessRefund: 0 };
        const status = error.response ? error.response.status : 'sem resposta';
        console.warn(`[efi] Falha ao consultar a cobrança ${txid} (status ${status}): ${gatewayMessage(error) || error.message}`);
        return null;
    }
};

// Invalida o QR Code de um pedido cancelado/expirado (ninguém consegue mais pagar).
// Melhor esforço: se a cobrança já foi paga, a Efí recusa e a conferência entrega o pedido.
const cancelCharge = async (txid) => {
    try {
        await call('patch', `/v2/cob/${encodeURIComponent(txid)}`, { status: 'REMOVIDA_PELO_USUARIO_RECEBEDOR' });
        return true;
    } catch (error) {
        console.warn(`[efi] não removi a cobrança ${txid}: ${gatewayMessage(error) || error.message}`);
        return false;
    }
};

// Cadastro do webhook da chave Pix (usado pelo script de configuração, não pelo site)
const registerWebhook = async (webhookUrl, { skipMtls = false } = {}) => {
    const { key } = credentials();
    const response = await call('put', `/v2/webhook/${encodeURIComponent(key)}`, { webhookUrl },
        skipMtls ? { 'x-skip-mtls-checking': 'true' } : {});
    return response.data;
};
const getWebhook = async () => {
    const { key } = credentials();
    const response = await call('get', `/v2/webhook/${encodeURIComponent(key)}`);
    return response.data;
};

// Para os testes: zera o token e o certificado guardados
const resetForTests = () => { tokenCache = { value: null, until: 0 }; agentCache = null; };

module.exports = {
    generatePixPayment, getTransaction, cancelCharge, registerWebhook, getWebhook, getToken,
    txidFor, apiUrl, isSandbox, gatewayMessage, resetForTests,
    MIN_PIX_AMOUNT, PROCESSOR_NOTICE: null, API_URLS,
};
