import React, { useState } from 'react';
import { AppView, FooterLogo } from '../types';
import { MIN_AGE } from './AgeGate';
import Photo, { PHOTO_SMALL } from './Photo';

interface FooterProps {
  onNavigate: (view: AppView) => void;
  logos?: FooterLogo[];
}

// Os atalhos (meus números, regulamento, resultados) ficam na barra fixa do
// rodapé da tela (BottomNav); aqui ficam o atendimento e os avisos.
// Agrupa as logos pelo título, na ordem em que cada grupo apareceu pela 1ª vez
const groupLogos = (logos: FooterLogo[]): [string, FooterLogo[]][] => {
  const map = new Map<string, FooterLogo[]>();
  logos.forEach((logo) => {
    const key = (logo.group || '').trim();
    map.set(key, [...(map.get(key) || []), logo]);
  });
  return [...map.entries()];
};

// Um selo do rodapé. O tamanho depende do formato da imagem: selos quadrados
// (ex.: Reclame Aqui) ganham altura; selos largos (ex.: Site Blindado) ganham
// largura. Assim todos ficam visíveis sem estourar a largura do celular.
const FooterSeal: React.FC<{ logo: FooterLogo }> = ({ logo }) => {
  const [wide, setWide] = useState(false);
  return (
    <Photo
      url={logo.url}
      width={PHOTO_SMALL}
      alt={logo.name || 'Logo'}
      title={logo.name || undefined}
      loading="lazy"
      onLoad={(e) => {
        const { naturalWidth: w, naturalHeight: h } = e.currentTarget;
        setWide(h > 0 && w / h > 1.6);
      }}
      className={wide ? 'w-[140px] h-auto object-contain' : 'h-20 w-auto max-w-[140px] object-contain'}
    />
  );
};

const Footer: React.FC<FooterProps> = ({ onNavigate, logos = [] }) => {
  const groups = groupLogos(logos);
  return (
    <footer className="w-full max-w-4xl mx-auto mt-6 pb-3 space-y-4">
      {/* Atendimento */}
      <button
        type="button"
        onClick={() => onNavigate(AppView.CONTACT)}
        className="w-full flex items-center gap-4 bg-white border border-gray-200 hover:border-emerald-400 rounded-2xl shadow-sm p-4 text-left transition-colors"
      >
        <span className="w-11 h-11 shrink-0 rounded-xl bg-gray-900 text-white flex items-center justify-center">
          <i className="fa-regular fa-comment-dots text-lg"></i>
        </span>
        <span className="flex-1">
          <span className="block font-bold text-gray-900">Dúvidas? Fale com a nossa equipe</span>
          <span className="block text-sm text-gray-500">Pagamento, números, sorteio ou prêmio: respondemos por aqui.</span>
        </span>
        <i className="fa-solid fa-arrow-right text-gray-400"></i>
      </button>

      {/* Avisos */}
      <div className="text-center space-y-3 px-2">
        <p className="inline-flex items-center gap-2 text-sm text-gray-600">
          <span className="bg-gray-900 text-white text-xs font-extrabold rounded-full px-2 py-0.5">{MIN_AGE}+</span>
          Permitido somente a partir de {MIN_AGE} anos
        </p>
        <p className="text-xs text-gray-400 leading-relaxed max-w-2xl mx-auto">
          Os sorteios usam o resultado do 1º prêmio da Loteria Federal, conforme o regulamento. A participação só é
          confirmada após o pagamento via PIX. A origem de cada resultado e o horário de encerramento das vendas
          ficam publicados na página de resultados. Imagens meramente ilustrativas. Antes de participar, leia o regulamento.
        </p>
        {/* Logos/selos do rodapé (painel → Configurações): grupos lado a lado
            (também no celular); dentro de cada grupo, um selo embaixo do outro */}
        {groups.length > 0 && (
          <div className="flex items-start justify-center gap-8 sm:gap-16 pt-6 border-t border-gray-100">
            {groups.map(([title, items]) => (
              <div key={title || '_'} className="flex flex-col items-center gap-3 min-w-0">
                {title && <p className="text-sm font-medium text-gray-500">{title}</p>}
                {/* Área dos selos com a altura do selo mais alto (80 px): selos mais baixos
                    (ex.: Site Blindado) ficam centralizados na mesma linha do meio dos outros */}
                <div className="flex flex-col items-center justify-center gap-3 min-h-[80px]">
                  {items.map((logo) => (
                    // Selo com link de verificação: abre a página oficial em outra aba
                    logo.link ? (
                      <a key={logo.id} href={logo.link} target="_blank" rel="noopener noreferrer nofollow" aria-label={logo.name || 'Verificar selo'}>
                        <FooterSeal logo={logo} />
                      </a>
                    ) : (
                      <span key={logo.id}><FooterSeal logo={logo} /></span>
                    )
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
        {/* Copyright bem separado das logos, no fim da página */}
        <p className="text-xs text-gray-400 pt-6 mt-6 border-t border-gray-100">© {new Date().getFullYear()} Cota Aki · Todos os direitos reservados.</p>
      </div>
    </footer>
  );
};

export default Footer;
