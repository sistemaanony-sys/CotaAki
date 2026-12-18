import React, { useState, useEffect, useCallback } from 'react';
import { Purchase, User } from '../types';
import SpinnerIcon from './icons/SpinnerIcon';
import { apiRequest, getErrorMessage } from '../services/api';
import PixBox from './PixBox';
import RaffleService from '../services/raffleService';

// GET /api/payment/orders?raffleId=
interface PendingOrder {
  orderId: string;
  totalAmount: number;
  quantity: number;
  expiresAt: string;
  pixCopyPaste: string | null;
  pixQRCode: string | null;
  processorNotice?: string | null;
}

// Recupera o PIX de um pedido ainda não pago (o cliente saiu da tela de pagamento)
const PendingPix: React.FC<{ raffleId: string; authToken: string }> = ({ raffleId, authToken }) => {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [orders, setOrders] = useState<PendingOrder[] | null>(null);
  const [error, setError] = useState('');

  const load = async () => {
    setOpen(true);
    setLoading(true);
    setError('');
    try {
      const res = await apiRequest<{ success: boolean; data: PendingOrder[] }>(`/payment/orders?raffleId=${encodeURIComponent(raffleId)}`, { token: authToken });
      setOrders(res.data.filter((o) => o.pixCopyPaste));
    } catch (err) {
      setError(getErrorMessage(err, 'Não foi possível carregar o PIX.'));
    } finally {
      setLoading(false);
    }
  };

  if (!open) {
    return (
      <button type="button" onClick={load} className="btn-primary text-white text-sm font-semibold py-2 px-4 rounded-lg">
        <i className="fa-brands fa-pix mr-2"></i>Ver PIX para pagar
      </button>
    );
  }
  if (loading) return <div className="flex justify-center p-4 text-emerald-600"><SpinnerIcon className="animate-spin h-6 w-6" /></div>;
  if (error) return <p className="text-sm text-red-600">{error}</p>;
  if (!orders || orders.length === 0) {
    return <p className="text-sm text-gray-600">O prazo do PIX acabou: estes números serão liberados em instantes. Faça um novo pedido para participar.</p>;
  }
  return (
    <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-4">
      {orders.map((o) => (
        <div key={o.orderId}>
          <p className="text-center text-gray-700 mb-1">{o.quantity} cota(s) · <strong className="text-emerald-700">{RaffleService.formatPrice(o.totalAmount)}</strong></p>
          <PixBox pixCopyPaste={o.pixCopyPaste as string} pixQRCode={o.pixQRCode} expiresAt={o.expiresAt} processorNotice={o.processorNotice} />
        </div>
      ))}
      <button type="button" onClick={() => setOpen(false)} className="w-full text-sm text-gray-500 hover:text-gray-800">Fechar</button>
    </div>
  );
};

// Etiqueta da situação da rifa no cabeçalho de cada compra
const PhaseBadge: React.FC<{ phase?: Purchase['raffleStatus'] }> = ({ phase }) => {
  if (phase === 'finalizada') {
    return <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-gray-600 text-white"><i className="fa-solid fa-flag-checkered mr-1"></i>FINALIZADA</span>;
  }
  if (phase === 'encerrada') {
    return <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-300">VENDAS ENCERRADAS</span>;
  }
  return <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">ATIVA</span>;
};

interface PurchaseAccordionProps {
  purchase: Purchase;
  isOpen: boolean;
  onToggle: () => void;
  authToken: string;
}

const PurchaseAccordion: React.FC<PurchaseAccordionProps> = ({ purchase, isOpen, onToggle, authToken }) => (
  <div className={`rounded-xl overflow-hidden border ${purchase.raffleStatus === 'finalizada' ? 'bg-gray-50 border-gray-300' : 'bg-white border-gray-200'}`}>
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={isOpen}
      aria-label={`${isOpen ? 'Ocultar' : 'Ver'} números da rifa ${purchase.raffleTitle}`}
      className="w-full flex justify-between items-center gap-3 p-4 text-left hover:bg-gray-50 transition-colors"
    >
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <p className={`font-semibold ${purchase.raffleStatus === 'finalizada' ? 'text-gray-500' : 'text-gray-900'}`}>{purchase.raffleTitle}</p>
          <PhaseBadge phase={purchase.raffleStatus} />
          {purchase.winningNumber && purchase.numbers.includes(purchase.winningNumber) && (
            <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-amber-400 text-gray-900"><i className="fa-solid fa-trophy mr-1"></i>VOCÊ GANHOU</span>
          )}
        </div>
        <p className="text-sm text-gray-500">
          {purchase.quotas} número{purchase.quotas !== 1 ? 's' : ''}{' '}
          {purchase.raffleStatus === 'finalizada'
            ? (purchase.quotas !== 1 ? 'participaram do sorteio' : 'participou do sorteio')
            : `confirmado${purchase.quotas !== 1 ? 's' : ''}`}
          {purchase.pendingNumbers.length > 0 && ` · ${purchase.pendingNumbers.length} aguardando pagamento`}
        </p>
      </div>
      <span className={`flex items-center gap-2 shrink-0 text-sm font-semibold ${purchase.raffleStatus === 'finalizada' ? 'text-gray-500' : 'text-emerald-700'}`}>
        <span className="hidden sm:inline">{isOpen ? 'Ocultar números' : 'Ver números'}</span>
        <i className={`fa-solid fa-chevron-down transition-transform duration-300 ${isOpen ? 'rotate-180' : ''}`}></i>
      </span>
    </button>
    {isOpen && (
      <div className="p-4 bg-gray-50 border-t border-gray-100 animate-fade-in space-y-4">
        {purchase.winningNumber && purchase.numbers.includes(purchase.winningNumber) && (
          <div className="bg-gradient-to-br from-amber-50 to-yellow-100 border-2 border-amber-400 rounded-xl p-4 text-center">
            <p className="text-amber-700 font-extrabold text-lg">
              <i className="fa-solid fa-trophy mr-2"></i>Parabéns! Seu número {purchase.winningNumber} foi o sorteado!
            </p>
          </div>
        )}
        {purchase.raffleStatus === 'finalizada' && !(purchase.winningNumber && purchase.numbers.includes(purchase.winningNumber)) && (
          <p className="text-sm text-gray-600 bg-gray-100 border border-gray-200 rounded-lg p-3">
            <i className="fa-solid fa-flag-checkered mr-2"></i>
            Rifa finalizada{purchase.drawnAt ? ` em ${new Date(purchase.drawnAt).toLocaleDateString('pt-BR')}` : ''}.
            {purchase.winningNumber && <> Número sorteado: <strong className="font-mono text-amber-700">{purchase.winningNumber}</strong>. Não foi dessa vez — boa sorte na próxima!</>}
          </p>
        )}
        {purchase.raffleStatus === 'encerrada' && (
          <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-3">
            <i className="fa-solid fa-hourglass-half mr-2"></i>Vendas encerradas. Seus números estão confirmados e concorrem no sorteio.
          </p>
        )}
        {purchase.numbers.length > 0 && (
          <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 gap-3 max-h-80 overflow-y-auto pr-1">
            {purchase.numbers.map((number) => {
              if (number === purchase.winningNumber) {
                return (
                  <div key={number} title="Número sorteado" className="bg-amber-400 text-gray-900 font-extrabold py-2 px-3 rounded-lg text-sm tracking-wider shadow-md text-center ring-2 ring-amber-500">
                    <i className="fa-solid fa-trophy mr-1"></i>{number}
                  </div>
                );
              }
              // Rifa finalizada: número em cinza (já participou do sorteio)
              return purchase.raffleStatus === 'finalizada' ? (
                <div key={number} title="Rifa finalizada" className="bg-gray-300 text-gray-600 font-bold py-2 px-3 rounded-lg text-sm tracking-wider text-center">
                  {number}
                </div>
              ) : (
                <div key={number} className="bg-emerald-600 text-white font-bold py-2 px-3 rounded-lg text-sm tracking-wider shadow-sm text-center">
                  {number}
                </div>
              );
            })}
          </div>
        )}
        {purchase.pendingNumbers.length > 0 && (
          <div>
            <p className="text-amber-700 text-sm mb-2">
              <i className="fa-solid fa-clock mr-2"></i>Reservados — aguardando confirmação do pagamento:
            </p>
            <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 gap-3 max-h-80 overflow-y-auto pr-1">
              {purchase.pendingNumbers.map((number) => (
                <div key={number} className="border border-amber-300 bg-amber-50 text-amber-800 font-bold py-2 px-3 rounded-lg text-sm tracking-wider text-center">
                  {number}
                </div>
              ))}
            </div>
            <div className="mt-3">
              <PendingPix raffleId={purchase.id} authToken={authToken} />
            </div>
          </div>
        )}
      </div>
    )}
  </div>
);

interface MyNumbersPageProps {
  user: User;
  authToken: string;
  onNewPurchase: () => void;
}

const MyNumbersPage: React.FC<MyNumbersPageProps> = ({ user, authToken, onNewPurchase }) => {
  const [purchases, setPurchases] = useState<Purchase[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);

  // `silent` = atualização em segundo plano (sem spinner e sem mudar a rifa aberta)
  const load = useCallback(async (silent: boolean, isCancelled: () => boolean = () => false) => {
    try {
      const data = await apiRequest<Purchase[]>('/auth/my-numbers', { token: authToken });
      if (isCancelled()) return;
      // Rifas ativas primeiro, depois vendas encerradas, finalizadas por último (cada grupo do mais recente)
      const order = { ativa: 0, encerrada: 1, finalizada: 2 } as const;
      const sorted = [...data].sort((a, b) => (order[a.raffleStatus || 'ativa'] - order[b.raffleStatus || 'ativa'])
        || new Date(b.date).getTime() - new Date(a.date).getTime());
      setPurchases(sorted);
      setError(null);
    } catch (err) {
      if (!silent && !isCancelled()) setError(getErrorMessage(err, 'Falha ao buscar seus números. Tente novamente mais tarde.'));
    } finally {
      if (!silent && !isCancelled()) setIsLoading(false);
    }
  }, [authToken]);

  useEffect(() => {
    let cancelled = false;
    load(false, () => cancelled);
    return () => { cancelled = true; };
  }, [load]);

  // Com números aguardando pagamento, atualiza sozinho: o pagamento aparece sem recarregar
  const hasPending = purchases.some((p) => p.pendingNumbers.length > 0);
  useEffect(() => {
    if (!hasPending) return undefined;
    // Aba escondida não consulta (a lista pode ter centenas de números)
    const timer = setInterval(() => { if (!document.hidden) load(true); }, 10000);
    return () => clearInterval(timer);
  }, [hasPending, load]);

  // Só os números que ainda concorrem (rifas finalizadas ficam de fora do total)
  const totalConfirmed = purchases.filter((p) => p.raffleStatus !== 'finalizada').reduce((acc, p) => acc + p.quotas, 0);
  const allFinished = purchases.length > 0 && purchases.every((p) => p.raffleStatus === 'finalizada');

  const renderContent = () => {
    if (isLoading) {
      return <div className="flex justify-center items-center p-10 text-emerald-600"><SpinnerIcon className="animate-spin h-8 w-8" /></div>;
    }

    if (error) {
      return <p className="text-center text-red-600">{error}</p>;
    }

    if (purchases.length === 0) {
      return (
        <div className="text-center">
          <p className="text-gray-600 text-lg mb-8">Você ainda não possui números.</p>
          <button type="button" onClick={onNewPurchase} className="w-full max-w-xs mx-auto btn-primary text-white py-3 px-6 rounded-xl text-lg font-semibold">
            Participar de uma rifa
          </button>
        </div>
      );
    }

    return (
      <>
        <p className="text-center text-sm text-gray-500 mt-6">
          <i className="fa-solid fa-hand-pointer mr-1"></i>Toque em uma rifa para ver seus números.
        </p>
        <div className="space-y-4 mt-3 mb-8">
          {purchases.map((purchase) => (
            <PurchaseAccordion
              key={purchase.id}
              purchase={purchase}
              isOpen={openId === purchase.id}
              onToggle={() => setOpenId(openId === purchase.id ? null : purchase.id)}
              authToken={authToken}
            />
          ))}
        </div>
        <button
          type="button"
          onClick={onNewPurchase}
          className="w-full max-w-xs mx-auto block btn-primary text-white py-3 px-6 rounded-xl text-lg font-semibold shadow-md uppercase"
        >
          Comprar mais números
        </button>
      </>
    );
  };

  return (
    <div className="bg-white border border-gray-200 rounded-2xl shadow-xl p-8 md:p-12 w-full max-w-2xl mx-auto animate-fade-in mt-10">
      <div className="text-center">
        <h1 className="text-3xl md:text-4xl font-extrabold text-gray-900 mb-2">Meus Números, {user.name.split(' ')[0]}!</h1>
        {!isLoading && allFinished && (
          <p className="text-gray-500 text-lg mb-8">Todas as suas rifas já foram finalizadas. Confira abaixo o resultado de cada uma.</p>
        )}
        {!isLoading && totalConfirmed > 0 && (
          <p className="text-gray-600 text-lg mb-8">
            Você tem <span className="font-bold text-emerald-600">{totalConfirmed} número{totalConfirmed !== 1 ? 's' : ''} da sorte</span> confirmado{totalConfirmed !== 1 ? 's' : ''}.
          </p>
        )}
      </div>
      {renderContent()}
    </div>
  );
};

export default MyNumbersPage;
