// Confere a integração com a Efí usando as credenciais e o certificado de verdade.
// Não mexe no banco do site.
//
// Uso (na pasta backend):
//   node scripts/efi-check.js                 → token + consulta do webhook (só leitura)
//   node scripts/efi-check.js --cobranca      → + cria UMA cobrança de teste (R$ 0,05) e consulta
//                                               (em homologação a Efí confirma sozinha; em produção
//                                                fica aguardando e expira em 5 min — ninguém paga)
//   node scripts/efi-check.js --webhook <URL> → cadastra o webhook da chave Pix nessa URL
//                                               (tenta com mTLS; se o servidor não tiver, tenta o
//                                                modo sem mTLS)
//
// Variáveis (backend/.env ou ambiente): EFI_CLIENT_ID, EFI_CLIENT_SECRET, EFI_PIX_KEY,
// EFI_CERT_PATH (ou EFI_CERT_BASE64), EFI_CERT_PASSWORD (vazio), EFI_SANDBOX=true para homologação.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env'), quiet: true });
const efi = require('../services/efiService');

const mask = (s) => (s ? `${String(s).slice(0, 6)}…${String(s).slice(-4)}` : '(vazio)');

(async () => {
    const args = process.argv.slice(2);
    console.log(`Ambiente: ${efi.isSandbox() ? 'HOMOLOGAÇÃO (teste, sem dinheiro de verdade)' : 'PRODUÇÃO'} — ${efi.apiUrl()}`);
    console.log(`Client_Id ${mask(process.env.EFI_CLIENT_ID)} · chave Pix ${mask(process.env.EFI_PIX_KEY)} · certificado ${process.env.EFI_CERT_PATH || (process.env.EFI_CERT_BASE64 ? '(base64)' : '(nenhum)')}`);

    await efi.getToken();
    console.log('✔ Token OAuth obtido (credenciais e certificado aceitos)');

    try {
        const wh = await efi.getWebhook();
        console.log(`✔ Webhook cadastrado: ${String(wh.webhookUrl || '').replace(/([?&](hmac|token)=)[^&]+/, '$1<oculto>')}`);
    } catch (error) {
        console.log(`• Webhook: ${error.response && error.response.status === 404 ? 'nenhum cadastrado' : efi.gatewayMessage(error) || error.message}`);
    }

    if (args.includes('--cobranca')) {
        const fakeOrderId = `teste${Date.now().toString(16)}`.padEnd(24, '0').slice(0, 24);
        const pix = await efi.generatePixPayment({ amount: 0.05, orderId: fakeOrderId, quantity: 0, expiresInSeconds: 300 });
        console.log(`✔ Cobrança criada: txid ${pix.transactionId} · copia e cola com ${pix.pixCopyPaste.length} caracteres`);
        await new Promise((r) => setTimeout(r, 4000));
        const tx = await efi.getTransaction(pix.transactionId);
        console.log(`✔ Consulta: status ${tx && tx.status} · pago R$ ${tx && tx.amount}`);
        const removed = efi.isSandbox() ? false : await efi.cancelCharge(pix.transactionId);
        if (removed) console.log('✔ Cobrança de teste removida (o QR Code deixou de valer)');
    }

    const i = args.indexOf('--webhook');
    if (i >= 0) {
        const url = args[i + 1];
        if (!/^https:\/\//.test(url || '')) throw new Error('Informe a URL https do webhook depois de --webhook');
        try {
            await efi.registerWebhook(url);
            console.log('✔ Webhook cadastrado (com mTLS)');
        } catch (error) {
            console.log(`• Com mTLS não deu (${efi.gatewayMessage(error) || error.message}); tentando o modo sem mTLS...`);
            await efi.registerWebhook(url, { skipMtls: true });
            console.log('✔ Webhook cadastrado (modo sem mTLS: o segredo na URL e a consulta à Efí protegem)');
        }
    }
})().catch((error) => {
    console.error(`✘ ${efi.gatewayMessage(error) || error.message}`);
    process.exit(1);
});
