const express = require('express');
const router = express.Router();
const { protect, admin } = require('../middleware/authMiddleware');
const { upload } = require('../middleware/uploadMiddleware');
const {
    getStats,
    swapQuota,
    getSwaps,
    previewDraw,
    confirmDraw,
    lookupNumber,
    createRaffle,
    updateRaffle,
    getRaffleBuyers,
    getCustomerNumbers,
    getRefunds,
} = require('../controllers/adminController');
const {
    uploadSiteImage, removeSiteImage, addFooterLogo, removeFooterLogo,
} = require('../controllers/settingsController');
const twoFactor = require('../controllers/twoFactorController');
const support = require('../controllers/supportController');
const security = require('../controllers/securityController');
const { getNotifications } = require('../controllers/notificationController');
const { limits } = require('../middleware/security');

// Todas as rotas deste arquivo exigem login de administrador
router.use(protect, admin);

// Verificação em duas etapas do próprio admin
router.get('/2fa', twoFactor.getStatus);
router.post('/2fa/setup', limits.twoFactor, twoFactor.setup);
router.post('/2fa/enable', limits.twoFactor, twoFactor.enable);
router.post('/2fa/disable', limits.twoFactor, twoFactor.disable);

router.get('/stats', getStats);
router.get('/notifications', getNotifications);
router.get('/refunds', getRefunds);

// Alarmes de segurança (tentativas de invasão detectadas)
router.get('/security/alerts', security.listAlerts);
router.post('/security/alerts/ack', security.ackAlerts);

router.post('/create-raffle', upload.single('image'), createRaffle);
router.patch('/raffle/:id', upload.single('image'), updateRaffle);
router.get('/raffle/:id/buyers', getRaffleBuyers);
router.get('/raffle/:id/draw', previewDraw);
router.get('/number', lookupNumber);
router.post('/raffle/:id/draw', confirmDraw);
router.get('/customer/:id/numbers', getCustomerNumbers);

// Identidade visual do site: logos do rodapé (antes de "/settings/:kind")
router.post('/settings/footer-logos', upload.single('image'), addFooterLogo);
router.delete('/settings/footer-logos/:id', removeFooterLogo);
// Logo do cabeçalho
router.post('/settings/:kind', upload.single('image'), uploadSiteImage);
router.delete('/settings/:kind', removeSiteImage);

router.post('/swap-quota', swapQuota);
router.get('/swaps', getSwaps);

// Atendimento (Fale conosco)
router.get('/support', support.adminList);
router.get('/support/:id', support.adminGet);
router.post('/support/:id/reply', support.adminReply);
router.patch('/support/:id', support.adminSetStatus);

module.exports = router;
