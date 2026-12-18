const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const { limits } = require('../middleware/security');
const {
    createOrder, handleWebhook, handlePushinpayWebhook, handleEfiWebhook, getMyOrder, getMyPendingOrders,
} = require('../controllers/paymentController');

router.post('/create-order', limits.createOrder, protect, createOrder);
// Avisos dos gateways PIX: AlphaHub (assinatura HMAC) e PushinPay (segredo no cabeçalho/URL)
router.post('/webhook', handleWebhook);
router.post('/webhook/pushinpay', handlePushinpayWebhook);
// Efí: o aviso só antecipa a conferência (a Efí pode acrescentar "/pix" no fim da URL)
router.post(['/webhook/efi', '/webhook/efi/pix'], handleEfiWebhook);
// Pedidos do próprio cliente (situação do pagamento e PIX pendente)
router.get('/orders', protect, getMyPendingOrders);
router.get('/orders/:id', protect, getMyOrder);

module.exports = router;
