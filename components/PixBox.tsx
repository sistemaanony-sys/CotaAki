import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import CopyIcon from './icons/CopyIcon';

interface PixBoxProps {
  pixCopyPaste: string;
  pixQRCode?: string | null;
  expiresAt?: string | null;
  // Aviso que o gateway exige mostrar antes do pagamento (PushinPay, Termos item 4.10)
  processorNotice?: string | null;
}

// O gateway pode devolver a imagem do QR em base64 (com ou sem prefixo data:).
// Se não devolver, o QR é gerado AQUI no navegador — o código PIX do cliente
// nunca é enviado a serviços de terceiros.
const gatewayQr = (qr?: string | null): string | null => {
  if (qr && /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(qr)) return qr;
  if (qr && /^[A-Za-z0-9+/=]{100,}$/.test(qr)) return `data:image/png;base64,${qr}`;
  return null;
};

const formatRemaining = (ms: number): string => {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
};

// QR Code + "copia e cola" + contagem regressiva do prazo de pagamento
const PixBox: React.FC<PixBoxProps> = ({ pixCopyPaste, pixQRCode, expiresAt, processorNotice }) => {
  const [qrSrc, setQrSrc] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const fromGateway = gatewayQr(pixQRCode);
    if (fromGateway) {
      setQrSrc(fromGateway);
      return undefined;
    }
    let cancelled = false;
    QRCode.toDataURL(pixCopyPaste, { width: 200, margin: 1, errorCorrectionLevel: 'M' })
      .then((url) => { if (!cancelled) setQrSrc(url); })
      .catch(() => { if (!cancelled) setQrSrc(null); });
    return () => { cancelled = true; };
  }, [pixCopyPaste, pixQRCode]);

  useEffect(() => {
    if (!expiresAt) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [expiresAt]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(pixCopyPaste);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // clipboard indisponível: o usuário ainda pode copiar manualmente do campo
    }
  };

  const remaining = expiresAt ? new Date(expiresAt).getTime() - now : null;

  return (
    <div className="text-center">
      {remaining !== null && (
        <p className={`text-sm rounded-lg px-3 py-2 mb-4 border ${remaining > 60_000 ? 'text-amber-700 bg-amber-50 border-amber-200' : 'text-red-700 bg-red-50 border-red-200'}`}>
          <i className="fa-solid fa-clock mr-2"></i>
          {remaining > 0
            ? <>Pague em até <strong className="font-mono">{formatRemaining(remaining)}</strong>. Depois disso os números voltam a ficar à venda.</>
            : 'O prazo deste PIX acabou. Os números voltaram a ficar à venda.'}
        </p>
      )}

      <div className="flex justify-center my-4">
        <div className="bg-white p-4 rounded-xl border border-gray-200 shadow-sm">
          {qrSrc ? (
            <img src={qrSrc} alt="QR Code PIX" width={200} height={200} />
          ) : (
            <div className="w-[200px] h-[200px] flex items-center justify-center text-sm text-gray-500">Use o código abaixo</div>
          )}
        </div>
      </div>

      <p className="text-gray-600 mb-2">Ou copie o código PIX:</p>
      <div className="relative mb-2">
        <input
          type="text"
          readOnly
          value={pixCopyPaste}
          onFocus={(e) => e.target.select()}
          className="w-full bg-gray-50 border border-gray-300 rounded-xl text-gray-700 text-sm p-3 pr-12 truncate"
          aria-label="Código PIX copia e cola"
        />
        <button
          type="button"
          onClick={handleCopy}
          className="absolute inset-y-0 right-0 flex items-center px-3 text-gray-400 hover:text-emerald-600"
          aria-label="Copiar código PIX"
        >
          {copied ? <i className="fa-solid fa-check text-emerald-600"></i> : <CopyIcon />}
        </button>
      </div>
      {copied && <p className="text-xs text-emerald-700 mb-2" role="status">Código copiado!</p>}
      {processorNotice && (
        <p className="text-[11px] leading-snug text-gray-600 bg-gray-50 border border-gray-200 rounded-lg p-2 mt-2 text-left">
          <i className="fa-solid fa-circle-info mr-1 text-gray-500"></i>{processorNotice}
        </p>
      )}
    </div>
  );
};

export default PixBox;
