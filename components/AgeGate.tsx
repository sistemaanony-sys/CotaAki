import React, { useEffect, useRef, useState } from 'react';

// Idade mínima para participar (aparece no aviso e no rodapé)
export const MIN_AGE = 16;

// A confirmação fica salva neste navegador por 1 ano
const STORAGE_KEY = 'rafflehub.ageConfirmed';
const VALID_MS = 365 * 24 * 60 * 60 * 1000;

const readConfirmed = (): boolean => {
  try {
    const at = Number(localStorage.getItem(STORAGE_KEY));
    return Number.isFinite(at) && at > 0 && Date.now() - at < VALID_MS;
  } catch {
    return false; // armazenamento bloqueado: pergunta de novo a cada visita
  }
};

// Pergunta a idade antes de mostrar o site. "Não" bloqueia o acesso.
const AgeGate: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [confirmed, setConfirmed] = useState<boolean>(readConfirmed);
  const [denied, setDenied] = useState(false);
  const yesRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (confirmed) return undefined;
    // Sem rolar a página por trás do aviso
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    yesRef.current?.focus();
    return () => { document.body.style.overflow = previous; };
  }, [confirmed, denied]);

  const accept = () => {
    try { localStorage.setItem(STORAGE_KEY, String(Date.now())); } catch { /* vale só nesta visita */ }
    setConfirmed(true);
  };

  if (confirmed) return <>{children}</>;

  return (
    <>
      {/* O site fica por trás, desfocado e inacessível até a resposta */}
      <div aria-hidden="true" className="pointer-events-none select-none blur-sm">{children}</div>
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="age-gate-title"
          aria-describedby="age-gate-desc"
          className="w-full max-w-sm bg-white rounded-2xl shadow-2xl p-6 text-center animate-fade-in"
        >
          {denied ? (
            <>
              <div className="w-14 h-14 mx-auto mb-4 rounded-full bg-red-100 flex items-center justify-center">
                <i className="fa-solid fa-ban text-2xl text-red-600"></i>
              </div>
              <h2 id="age-gate-title" className="text-xl font-extrabold text-gray-900 mb-2">Acesso não permitido</h2>
              <p id="age-gate-desc" className="text-gray-600 mb-5">
                A participação é permitida somente para quem tem {MIN_AGE} anos ou mais.
              </p>
              <button
                ref={yesRef}
                type="button"
                onClick={() => setDenied(false)}
                className="text-sm text-gray-500 hover:text-gray-800 underline"
              >
                Respondi errado
              </button>
            </>
          ) : (
            <>
              <h2 id="age-gate-title" className="text-xl font-extrabold text-gray-900 mb-2">Você tem {MIN_AGE} anos ou mais?</h2>
              <p id="age-gate-desc" className="text-gray-600 mb-6">
                Para acessar o site e participar das rifas é preciso ter pelo menos {MIN_AGE} anos.
              </p>
              <div className="grid grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => setDenied(true)}
                  className="border border-gray-300 text-gray-800 hover:bg-gray-50 font-semibold py-3 rounded-xl"
                >
                  Não
                </button>
                <button
                  ref={yesRef}
                  type="button"
                  onClick={accept}
                  className="btn-primary text-white font-bold py-3 rounded-xl"
                >
                  Sim, tenho
                </button>
              </div>
              <p className="text-xs text-gray-400 mt-4">Ao confirmar, você declara ter {MIN_AGE} anos ou mais.</p>
            </>
          )}
        </div>
      </div>
    </>
  );
};

export default AgeGate;
