const express = require('express');
const router = express.Router();
const { protect, admin } = require('../middleware/authMiddleware');
const {
    getRaffles,
    getRaffleById,
    getTopBuyers,
    toggleRaffleStatus,
    deleteRaffle,
    getAllRafflesAdmin,
    getResults,
    setFeaturedRaffle,
    moveRaffle,
} = require('../controllers/raffleController');

// Rotas administrativas (declaradas antes de "/:id")
router.get('/admin/all', protect, admin, getAllRafflesAdmin);
router.patch('/:id/toggle', protect, admin, toggleRaffleStatus);
router.patch('/:id/featured', protect, admin, setFeaturedRaffle);
router.patch('/:id/move', protect, admin, moveRaffle);
router.delete('/:id', protect, admin, deleteRaffle);

// Rotas públicas ("/results" antes de "/:id")
router.get('/results', getResults);
router.get('/', getRaffles);
router.get('/:id/top-buyers', getTopBuyers);
router.get('/:id', getRaffleById);

// Observação: a criação de rifas é feita somente por POST /api/admin/create-raffle,
// que também gera as cotas. A antiga rota POST /api/raffles criava rifas sem
// cotas (impossíveis de comprar) e foi removida.

module.exports = router;
