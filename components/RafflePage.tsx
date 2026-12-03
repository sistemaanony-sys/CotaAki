import React, { useState, useMemo, useEffect, useRef } from 'react';
import { Raffle } from '../types';
import PlusIcon from './icons/PlusIcon';
import MinusIcon from './icons/MinusIcon';
import RaffleService from '../services/raffleService';

interface RafflePageProps {
  raffle: Raffle;
  initialQuantity?: number;
  onPurchase: (quotas: number) => void;
}

const STEP = 10;
// Valor mínimo de uma cobrança PIX no gateway (AlphaHub). O servidor confere de novo.
const MIN_PIX_AMOUNT = 1;

const RafflePage: React.FC<RafflePageProps> = ({ raffle, initialQuantity = 0, onPurchase }) => {
  const available = Math.max(0, raffle.availableQuotas);
  // Limite por pedido definido pelo servidor (proteção contra robôs que reservam e não pagam)
  const perOrderLimit = raffle.maxPerOrder && raffle.maxPerOrder > 0 ? raffle.maxPerOrder : available;
  const maxQuantity = Math.min(available, perOrderLimit);
  const limitedByOrder = perOrderLimit < available;
  const [quantity, setQuantity] = useState<number>(Math.min(initialQuantity, maxQuantity));
  const containerRef = useRef<HTMLDivElement>(null);

  // Ao escolher uma rifa (ou um combo) na lista, rola até a área de compra
  useEffect(() => {
    // Respeita "reduzir movimento" do sistema (acessibilidade): rola direto, sem animação
    const reduce = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    containerRef.current?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
  }, []);

  const soldOut = available === 0;
  const packages = useMemo(
    () => (raffle.quickSelectPackages || []).filter((p) => p <= maxQuantity),
    [raffle.quickSelectPackages, maxQuantity]
  );
  const popularPackage = packages.length > 1 ? packages[Math.floor(packages.length / 2)] : undefined;

  const totalPrice = quantity * raffle.pricePerQuota;
  // Ex.: "sábado, 05/12/2026 às 19:00" (sempre no horário de Brasília)
  const drawDateText = raffle.drawDate
    ? (() => {
      const d = new Date(raffle.drawDate);
      if (Number.isNaN(d.getTime())) return '';
      const tz = 'America/Sao_Paulo';
      const weekday = d.toLocaleDateString('pt-BR', { weekday: 'long', timeZone: tz });
      const date = d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: tz });
      const time = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: tz });
      return `${weekday}, ${date} às ${time}`;
    })()
    : '';
  // O banco (AlphaHub) não aceita PIX abaixo de R$ 1,00
  const minQuantity = raffle.pricePerQuota > 0 ? Math.ceil(MIN_PIX_AMOUNT / raffle.pricePerQuota - 1e-9) : 1;
  const belowMinimum = quantity > 0 && quantity < minQuantity;

  // A quantidade é sempre um pacote ou um múltiplo de 10 (não dá para digitar).
  // Fora disso, só o que sobrou da rifa / o máximo por pedido. O servidor confere de novo.
  const handleIncrement = () => setQuantity((prev) => Math.min(maxQuantity, Math.floor(prev / STEP) * STEP + STEP));
  const handleDecrement = () => setQuantity((prev) => Math.max(0, prev % STEP ? Math.floor(prev / STEP) * STEP : prev - STEP));

  // A lista de rifas atualiza a cada 30 s: se agora restam menos cotas, ajusta a escolha
  useEffect(() => {
    setQuantity((prev) => Math.min(prev, maxQuantity));
  }, [maxQuantity]);

  return (
    <div ref={containerRef} className="scroll-mt-4">
      <div className="rounded-2xl overflow-hidden animate-fade-in">
        {/* Hero */}
        <div
          className="relative bg-cover bg-center bg-gradient-to-br from-emerald-600 to-blue-700 h-64 md:h-80 flex flex-col justify-center items-center text-center p-4 rounded-2xl"
          style={raffle.imageUrl ? { backgroundImage: `url(${JSON.stringify(raffle.imageUrl)})` } : undefined}
        >
          <div className="absolute inset-0 bg-black/55 rounded-2xl"></div>
          <div className="relative z-10">
            <h1 className="text-3xl md:text-5xl font-extrabold text-white leading-tight">{raffle.title}</h1>
            {raffle.description && (
              <p className="mt-2 text-lg text-emerald-200 font-medium">{raffle.description}</p>
            )}
          </div>
        </div>

        {/* Card de compra */}
        <div className="bg-white p-6 md:p-8 -mt-16 relative z-20 mx-4 md:mx-auto md:max-w-2xl rounded-2xl border border-gray-200 shadow-xl">
          {/* Qual concurso da Loteria Federal define o resultado, e quando */}
          {raffle.federalContest && (
            <div className="flex items-start gap-3 bg-emerald-50 border border-emerald-200 rounded-xl p-4 mb-6">
              <i className="fa-solid fa-building-columns text-emerald-700 text-xl mt-0.5"></i>
              <div className="text-sm text-gray-700">
                <p>
                  O resultado sai pelo <span className="font-bold text-gray-900">concurso nº {raffle.federalContest} da Loteria Federal</span>
                  {' '}(1º prêmio).
                </p>
                {drawDateText && (
                  <p className="mt-0.5">
                    <i className="fa-regular fa-calendar mr-1 text-emerald-700"></i>
                    Sorteio: <span className="font-semibold text-gray-900">{drawDateText}</span>
                  </p>
                )}
              </div>
            </div>
          )}
          <div className="mb-6">
            <h3 className="text-center font-semibold text-gray-700 mb-2">
              {raffle.soldQuotas.toLocaleString('pt-BR')} de {raffle.totalQuotas.toLocaleString('pt-BR')} cotas vendidas
            </h3>
            <div className="w-full bg-gray-100 rounded-full h-3 overflow-hidden">
              <div
                className="bg-gradient-to-r from-emerald-400 to-emerald-600 h-full rounded-full transition-all duration-500"
                style={{ width: `${raffle.progressPercentage}%` }}
              ></div>
            </div>
          </div>

          {soldOut ? (
            <p className="text-center text-xl font-bold text-gray-500 py-6">Esta rifa está esgotada.</p>
          ) : (
            <>
              {packages.length > 0 && (
                <>
                  <h3 className="text-lg font-semibold text-center text-gray-800 mb-4">Selecione um pacote:</h3>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-6">
                    {packages.map((pkg) => (
                      <div key={pkg} className="relative">
                        <button
                          type="button"
                          onClick={() => setQuantity(pkg)}
                          className={`w-full h-full py-3 px-2 rounded-xl border-2 font-semibold transition-colors duration-200 focus:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 ${
                            quantity === pkg
                              ? 'bg-emerald-600 border-emerald-600 text-white'
                              : 'bg-white border-gray-200 text-gray-800 hover:border-emerald-400 hover:bg-emerald-50'
                          }`}
                        >
                          {pkg} cotas
                        </button>
                        {pkg === popularPackage && (
                          <span className="absolute -top-2 -right-2 bg-amber-400 text-gray-900 text-xs font-bold px-2 py-0.5 rounded-full">
                            Mais Popular
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                </>
              )}

              <div className="flex flex-col md:flex-row items-center justify-between gap-4 mb-6">
                <p className="text-emerald-700 font-semibold text-lg">
                  {RaffleService.formatPrice(raffle.pricePerQuota)} por cota
                </p>
                <div className="flex items-center justify-center bg-gray-100 rounded-xl p-2">
                  <button
                    type="button"
                    onClick={handleDecrement}
                    disabled={quantity === 0}
                    className="p-3 text-gray-800 rounded-lg hover:bg-gray-200 transition-colors duration-200 disabled:text-gray-300 disabled:cursor-not-allowed"
                    aria-label={`Diminuir ${STEP} cotas`}
                  >
                    <MinusIcon />
                  </button>
                  <output
                    className="w-24 text-center text-gray-900 text-2xl font-bold mx-2 select-none"
                    aria-label="Quantidade de cotas"
                    aria-live="polite"
                  >
                    {quantity}
                  </output>
                  <button
                    type="button"
                    onClick={handleIncrement}
                    disabled={quantity >= maxQuantity}
                    className="p-3 text-gray-800 rounded-lg hover:bg-gray-200 transition-colors duration-200 disabled:text-gray-300 disabled:cursor-not-allowed"
                    aria-label={`Aumentar ${STEP} cotas`}
                  >
                    <PlusIcon />
                  </button>
                </div>
              </div>

              <p className="text-center text-xs text-gray-400 -mt-3 mb-4">Escolha um pacote ou use os botões (de 10 em 10).</p>
              {limitedByOrder && (
                <p className="text-center text-sm text-gray-500 -mt-3 mb-4">
                  Máximo de {perOrderLimit.toLocaleString('pt-BR')} cotas por pedido.
                </p>
              )}

              <div className="bg-gray-50 border border-gray-100 rounded-xl p-4 text-center mb-6">
                <p className="text-gray-500">Total a pagar</p>
                <p className="text-4xl font-extrabold text-gray-900">{RaffleService.formatPrice(totalPrice)}</p>
                {belowMinimum && (
                  <p role="alert" className="text-sm text-red-600 mt-2">
                    O valor mínimo do PIX é {RaffleService.formatPrice(MIN_PIX_AMOUNT)}: escolha pelo menos {minQuantity} cotas.
                  </p>
                )}
              </div>

              <button
                type="button"
                onClick={() => onPurchase(quantity)}
                disabled={quantity === 0 || belowMinimum || minQuantity > maxQuantity}
                className="w-full btn-primary text-white py-4 px-4 rounded-xl text-lg font-bold disabled:bg-gray-300 disabled:bg-none disabled:cursor-not-allowed disabled:shadow-none disabled:transform-none uppercase tracking-wider"
              >
                Comprar Agora
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};

export default RafflePage;
