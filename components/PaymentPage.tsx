import React, { useEffect, useRef, useState } from 'react';
import SpinnerIcon from './icons/SpinnerIcon';
import { apiRequest, getErrorMessage, ApiError, isServerUnreachable, waitForServer } from '../services/api';
import RaffleService from '../services/raffleService';
import PixBox from './PixBox';
import { formatCpf, isValidCpf } from '../utils/formatters';

interface OrderResponse {
  success: boolean;
  orderId: string;
  pixQRCode: string | null;
  pixCopyPaste: string;
  transactionId: string;
  reservedQuotaNumbers: string[];
  totalAmount: number;
  expiresAt?: string;
  reservationMinutes?: number;
  processorNotice?: string | null;
}

// GET /api/payment/orders/:id
interface MyOrder {
  orderId: string;
  status: 'pending' | 'paid' | 'expired' | 'cancelled' | 'refunded';
  numbers: string[];
  replacedNumbers: string[];
  shortfall: number;
  totalAmount: number;
}

// GET /api/payment/orders (pedidos ainda a pagar, com o PIX)
interface PendingOrder extends MyOrder {
  quantity: number;
  pixCopyPaste: string | null;
  pixQRCode: string | null;
  expiresAt: string;
  processorNotice?: string | null;
}

interface PaymentPageProps {
  raffleId: string;
  raffleTitle: string;
  quantity: number;
  totalPrice: number;
  authToken: string;
  onBack: () => void;
  onGoToMyNumbers: () => void;
}

type Status = 'CREATING' | 'RECONNECTING' | 'NEED_CPF' | 'AWAITING_PAYMENT' | 'PAID' | 'CLOSED' | 'ERROR';

// Intervalo da consulta "o pagamento já caiu?"
const POLL_MS = 5000;
// Servidor fora do ar ao gerar o PIX: espera voltar e tenta de novo sozinho
const RECONNECT_MS = 120000;
const MAX_RECONNECTS = 2;
// Consultas seguidas sem resposta até avisar o cliente que está na tela do PIX
const OFFLINE_AFTER = 3;

const PaymentPage: React.FC<PaymentPageProps> = ({
  raffleId, raffleTitle, quantity, totalPrice, authToken, onBack, onGoToMyNumbers,
}) => {
  const [status, setStatus] = useState<Status>('CREATING');
  const [order, setOrder] = useState<OrderResponse | null>(null);
  const [result, setResult] = useState<MyOrder | null>(null);
  const [error, setError] = useState('');
  const [cpf, setCpf] = useState('');
  const [cpfError, setCpfError] = useState('');
  // Evita criar o pedido (e reservar cotas) duas vezes — o StrictMode do React
  // executa os efeitos em dobro no modo de desenvolvimento.
  const requested = useRef(false);
  // Cliente saiu da tela: para de tentar reconectar (e não gera um PIX que ninguém vê)
  const left = useRef(false);
  useEffect(() => {
    left.current = false;
    return () => { left.current = true; };
  }, []);
  const [canRetry, setCanRetry] = useState(false);
  const [offline, setOffline] = useState(false);

  // O CPF só é enviado na primeira compra (o banco exige); depois fica no cadastro.
  const createOrder = (typedCpf?: string, reconnects = 0) => {
    setStatus('CREATING');
    apiRequest<OrderResponse>('/payment/create-order', {
      method: 'POST',
      token: authToken,
      body: typedCpf ? { raffleId, quantity, cpf: typedCpf } : { raffleId, quantity },
    })
      .then((data) => {
        setOrder(data);
        setStatus('AWAITING_PAYMENT');
      })
      .catch((err) => {
        if (err instanceof ApiError && err.data?.code === 'CPF_REQUIRED') {
          setStatus('NEED_CPF');
          return;
        }
        if (typedCpf && err instanceof ApiError && err.status === 400) {
          setCpfError(getErrorMessage(err, 'CPF inválido.'));
          setStatus('NEED_CPF');
          return;
        }
        if (isServerUnreachable(err) && reconnects < MAX_RECONNECTS) {
          reconnect(typedCpf, reconnects + 1);
          return;
        }
        // Falha passageira (servidor, gateway ou muita gente comprando): dá para tentar de novo
        setCanRetry(err instanceof ApiError && (err.status === 0 || err.status === 409 || err.status >= 500));
        setError(getErrorMessage(err, 'Falha ao criar o pedido de pagamento.'));
        setStatus('ERROR');
      });
  };

  // O servidor não respondeu: espera voltar. A conexão pode ter caído DEPOIS de o pedido
  // ser criado; nesse caso mostra o PIX que já existe em vez de reservar outros números.
  const reconnect = async (typedCpf: string | undefined, reconnects: number) => {
    setStatus('RECONNECTING');
    const back = await waitForServer(RECONNECT_MS, () => left.current);
    if (left.current) return;
    if (!back) {
      setCanRetry(true);
      setError('Nosso servidor está demorando a responder. Nenhum valor foi cobrado de você. Aguarde um pouco e tente de novo.');
      setStatus('ERROR');
      return;
    }
    try {
      const { data } = await apiRequest<{ success: boolean; data: PendingOrder[] }>(
        `/payment/orders?raffleId=${encodeURIComponent(raffleId)}`, { token: authToken },
      );
      const existing = data.find((o) => o.quantity === quantity && o.pixCopyPaste);
      if (left.current) return;
      if (existing) {
        setOrder({
          success: true,
          orderId: existing.orderId,
          pixQRCode: existing.pixQRCode,
          pixCopyPaste: existing.pixCopyPaste as string,
          transactionId: '',
          reservedQuotaNumbers: existing.numbers,
          totalAmount: existing.totalAmount,
          expiresAt: existing.expiresAt,
          processorNotice: existing.processorNotice,
        });
        setStatus('AWAITING_PAYMENT');
        return;
      }
    } catch {
      // segue para gerar o pedido
    }
    if (!left.current) createOrder(typedCpf, reconnects);
  };

  useEffect(() => {
    if (requested.current) return;
    requested.current = true;
    createOrder();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authToken, raffleId, quantity]);

  const submitCpf = (e: React.FormEvent) => {
    e.preventDefault();
    if (!isValidCpf(cpf)) {
      setCpfError('CPF inválido. Confira os números digitados.');
      return;
    }
    setCpfError('');
    createOrder(cpf.replace(/\D/g, ''));
  };

  // Enquanto aguarda: consulta o pedido. Pagou → tela de confirmação sozinha.
  useEffect(() => {
    if (status !== 'AWAITING_PAYMENT' || !order) return undefined;
    let cancelled = false;
    let busy = false; // servidor lento: não empilha consultas
    let fails = 0;
    const check = () => {
      if (busy) return;
      busy = true;
      apiRequest<{ success: boolean; data: MyOrder }>(`/payment/orders/${order.orderId}?resumo=1`, { token: authToken })
        .then(({ data }) => {
          fails = 0;
          if (cancelled) return;
          setOffline(false);
          if (data.status === 'pending') return;
          setResult(data);
          setStatus(data.status === 'paid' ? 'PAID' : 'CLOSED');
        })
        .catch((err) => {
          // Falha momentânea: tenta de novo no próximo ciclo. Várias seguidas: avisa.
          if (!isServerUnreachable(err)) return;
          fails += 1;
          if (!cancelled && fails >= OFFLINE_AFTER) setOffline(true);
        })
        .finally(() => { busy = false; });
    };
    const timer = setInterval(check, POLL_MS);
    return () => { cancelled = true; clearInterval(timer); };
  }, [status, order, authToken]);

  // "Já paguei": o servidor consulta o banco na hora (no máximo 1 vez por minuto)
  const [checking, setChecking] = useState(false);
  const [checkWait, setCheckWait] = useState(0);
  const [checkMsg, setCheckMsg] = useState('');
  useEffect(() => {
    if (checkWait <= 0) return undefined;
    const t = setTimeout(() => setCheckWait((s) => s - 1), 1000);
    return () => clearTimeout(t);
  }, [checkWait]);
  const checkNow = async () => {
    if (!order) return;
    setChecking(true);
    setCheckMsg('');
    try {
      const { data } = await apiRequest<{ success: boolean; data: MyOrder & { gatewayCheck?: string; retryInSec?: number } }>(
        `/payment/orders/${order.orderId}?check=1`, { token: authToken },
      );
      if (data.status !== 'pending') {
        setResult(data);
        setStatus(data.status === 'paid' ? 'PAID' : 'CLOSED');
        return;
      }
      setCheckWait(data.retryInSec || 65);
      setCheckMsg(data.gatewayCheck === 'wait'
        ? 'Já conferimos há pouco. Assim que o banco confirmar, esta tela muda sozinha.'
        : 'O banco ainda não confirmou. Se você já pagou, aguarde: costuma levar poucos segundos.');
    } catch {
      setCheckMsg('Não foi possível conferir agora. Tente de novo em instantes.');
    } finally {
      setChecking(false);
    }
  };

  const amount = order ? order.totalAmount : totalPrice;

  const renderContent = () => {
    if (status === 'CREATING') {
      return (
        <div className="text-center py-10">
          <div className="flex justify-center mb-4"><SpinnerIcon className="animate-spin h-8 w-8 text-emerald-600" /></div>
          <p className="text-gray-600">Reservando seus números e gerando o PIX...</p>
        </div>
      );
    }

    if (status === 'RECONNECTING') {
      return (
        <div className="text-center py-10" role="status">
          <div className="flex justify-center mb-4"><SpinnerIcon className="animate-spin h-8 w-8 text-emerald-600" /></div>
          <p className="text-gray-900 font-semibold mb-2">Só mais um instante...</p>
          <p className="text-gray-600 text-sm">
            Nosso servidor está demorando a responder. Não precisa fazer nada: seu PIX é gerado sozinho assim que ele voltar.
          </p>
        </div>
      );
    }

    if (status === 'NEED_CPF') {
      return (
        <form onSubmit={submitCpf} className="text-center">
          <h1 className="text-2xl font-extrabold text-gray-900 mb-2">Informe seu CPF</h1>
          <p className="text-gray-600 mb-6">
            Seu cadastro é de antes de pedirmos o CPF, e o banco exige o CPF de quem paga o PIX. Pedimos só uma vez; ele fica guardado no seu cadastro.
          </p>
          <label htmlFor="cpf" className="sr-only">CPF</label>
          <input
            id="cpf"
            type="text"
            inputMode="numeric"
            autoComplete="off"
            placeholder="000.000.000-00"
            value={cpf}
            onChange={(e) => { setCpf(formatCpf(e.target.value)); setCpfError(''); }}
            className="w-full border border-gray-300 rounded-xl px-4 py-3 text-lg text-center tracking-wider focus:outline-none focus:ring-2 focus:ring-emerald-500 mb-2"
            autoFocus
          />
          {cpfError && <p className="text-sm text-red-600 mb-2">{cpfError}</p>}
          <button type="submit" className="w-full btn-primary text-white py-3 px-4 rounded-xl text-lg font-semibold mt-2">
            Gerar PIX
          </button>
        </form>
      );
    }

    if (status === 'ERROR' || !order) {
      return (
        <div className="text-center">
          <h1 className="text-2xl font-bold text-red-600 mb-4">Não foi possível gerar o pagamento</h1>
          <p className="text-gray-600 mb-6">{error}</p>
          {canRetry ? (
            <button type="button" onClick={() => createOrder()} className="btn-primary text-white py-3 px-6 rounded-xl font-semibold">
              Tentar de novo
            </button>
          ) : (
            <button type="button" onClick={onBack} className="btn-primary text-white py-3 px-6 rounded-xl font-semibold">
              Voltar para a rifa
            </button>
          )}
        </div>
      );
    }

    if (status === 'PAID' && result) {
      return (
        <div className="text-center">
          <div className="w-16 h-16 mx-auto mb-4 rounded-full bg-emerald-100 flex items-center justify-center">
            <i className="fa-solid fa-check text-3xl text-emerald-600"></i>
          </div>
          <h1 className="text-2xl font-extrabold text-gray-900 mb-2">Pagamento confirmado!</h1>
          <p className="text-gray-600 mb-4">{raffleTitle} — seus números da sorte:</p>
          <div className="max-h-40 overflow-y-auto flex flex-wrap justify-center gap-2 mb-4">
            {[...result.numbers, ...result.replacedNumbers].filter((n, i, all) => all.indexOf(n) === i).map((n) => (
              <span key={n} className="bg-emerald-600 text-white px-2 py-1 rounded text-sm font-mono font-bold">{n}</span>
            ))}
          </div>
          {result.replacedNumbers.length > 0 && (
            <p className="text-xs text-gray-500 mb-2">O pagamento chegou depois do prazo: alguns números foram substituídos por outros disponíveis.</p>
          )}
          {result.shortfall > 0 && (
            <p className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg p-3 mb-4">
              {result.shortfall} cota(s) não puderam ser entregues (a rifa esgotou ou encerrou). O valor delas será devolvido.
            </p>
          )}
          <button type="button" onClick={onGoToMyNumbers} className="w-full btn-primary text-white py-3 px-4 rounded-xl text-lg font-semibold">
            Ver meus números
          </button>
        </div>
      );
    }

    if (status === 'CLOSED') {
      const messages: Record<string, string> = {
        expired: 'O prazo para pagar este PIX acabou e os números voltaram a ficar à venda.',
        cancelled: 'Este pedido foi cancelado (as vendas da rifa encerraram ou um novo pedido substituiu este). Se você pagou depois disso, o valor será devolvido.',
        refunded: 'O pagamento deste pedido foi devolvido.',
      };
      return (
        <div className="text-center">
          <h1 className="text-2xl font-bold text-gray-900 mb-4">Pedido encerrado</h1>
          <p className="text-gray-600 mb-6">{messages[result?.status || 'expired']}</p>
          <button type="button" onClick={onBack} className="btn-primary text-white py-3 px-6 rounded-xl font-semibold">
            Fazer um novo pedido
          </button>
        </div>
      );
    }

    return (
      <div className="text-center">
        <h1 className="text-2xl font-extrabold text-gray-900 mb-1">Pague via PIX</h1>
        <p className="text-gray-500 mb-2">{raffleTitle} — {quantity} cota{quantity > 1 ? 's' : ''}</p>
        <p className="text-4xl font-extrabold text-emerald-600 mb-4">{RaffleService.formatPrice(amount)}</p>

        <PixBox pixCopyPaste={order.pixCopyPaste} pixQRCode={order.pixQRCode} expiresAt={order.expiresAt} processorNotice={order.processorNotice} />

        <div className="bg-gray-50 border border-gray-100 rounded-xl p-4 text-left text-sm text-gray-600 my-6">
          <p className="mb-2">
            Reservamos <span className="font-semibold text-gray-900">{order.reservedQuotaNumbers.length}</span> número(s) para você.
            Eles serão confirmados assim que o pagamento for compensado.
          </p>
          <div className="max-h-28 overflow-y-auto flex flex-wrap gap-2">
            {order.reservedQuotaNumbers.map((n) => (
              <span key={n} className="bg-white border border-gray-200 text-gray-700 px-2 py-1 rounded text-xs font-mono">{n}</span>
            ))}
          </div>
        </div>

        {offline ? (
          <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-3 mb-3" role="status">
            Estamos reconectando com o nosso servidor. Se você já pagou, fique tranquilo: o pagamento está no banco e
            seus números são confirmados assim que a conexão voltar. Não pague de novo.
          </p>
        ) : (
          <p className="text-sm text-gray-500 mb-3 flex items-center justify-center gap-2">
            <SpinnerIcon className="animate-spin h-4 w-4 text-emerald-600" />
            Aguardando a confirmação do banco — esta tela atualiza sozinha.
          </p>
        )}

        {/* Pagou e a tela ainda não mudou: pede ao servidor que confira no banco agora */}
        <button
          type="button"
          onClick={checkNow}
          disabled={checking || checkWait > 0}
          className="w-full mb-3 border border-emerald-600 text-emerald-700 hover:bg-emerald-50 py-2.5 px-4 rounded-xl font-semibold disabled:opacity-60 disabled:cursor-not-allowed"
        >
          {checking ? 'Conferindo com o banco...' : checkWait > 0 ? `Já paguei — conferir de novo em ${checkWait}s` : 'Já paguei'}
        </button>
        {checkMsg && <p className="text-xs text-gray-500 -mt-1 mb-3" role="status">{checkMsg}</p>}

        <button type="button" onClick={onGoToMyNumbers} className="w-full btn-primary text-white py-3 px-4 rounded-xl text-lg font-semibold">
          Ver meus números
        </button>

        <div className="flex items-center justify-center text-xs text-gray-500 mt-4">
          <i className="fa-solid fa-lock mr-2"></i>
          <span>A confirmação do pagamento é feita automaticamente pelo banco. Se sair desta tela, o PIX continua em "Meus números".</span>
        </div>
      </div>
    );
  };

  return (
    <div className="bg-white border border-gray-200 rounded-2xl shadow-xl p-8 md:p-12 w-full max-w-md mx-auto animate-fade-in mt-10">
      {status !== 'CREATING' && status !== 'RECONNECTING' && status !== 'PAID' && (
        <button type="button" onClick={onBack} className="text-emerald-700 hover:text-emerald-800 font-medium mb-6">Voltar</button>
      )}
      {renderContent()}
    </div>
  );
};

export default PaymentPage;
