import React from 'react';
import { User } from '../types';
import LogoutIcon from './icons/LogoutIcon';
import Photo, { PHOTO_SMALL } from './Photo';

interface HeaderProps {
  user: User | null;
  // undefined = ainda carregando (não mostra nada); null = sem logo (nome padrão)
  logoUrl?: string | null;
  onHome: () => void;
  onLogin: () => void;
  onRegister: () => void;
  onMyNumbers: () => void;
  onAccount: () => void;
  onLogout: () => void;
}

// Cabeçalho do site do cliente. A área administrativa fica só no painel do backend.
const Header: React.FC<HeaderProps> = ({ user, logoUrl, onHome, onLogin, onRegister, onMyNumbers, onAccount, onLogout }) => {
  return (
    <header className="w-full max-w-4xl mx-auto mb-6 py-3 border-b border-gray-200">
      <div className="flex items-center justify-between gap-3">
        <button type="button" onClick={onHome} className="flex items-center gap-2 shrink-0" aria-label="Página inicial">
          {logoUrl === undefined ? (
            // Espaço reservado do tamanho da logo, enquanto o site descobre qual é
            <span className="block h-10 w-[140px]" aria-hidden="true" />
          ) : logoUrl ? (
            // Logo enviada pelo painel admin ("Identidade visual")
            <Photo url={logoUrl} width={PHOTO_SMALL} alt="Logo" className="h-10 w-auto max-w-[180px] object-contain" />
          ) : (
            <>
              <span className="w-9 h-9 rounded-xl bg-emerald-600 text-white flex items-center justify-center shadow-sm">
                <i className="fa-solid fa-ticket"></i>
              </span>
              <span className="text-xl font-extrabold text-gray-900 tracking-tight">
                Cota <span className="text-emerald-600">Aki</span>
              </span>
            </>
          )}
        </button>

        {user ? (
          <div className="flex items-center gap-2">
            <span className="hidden sm:inline text-gray-600 mr-1">
              Olá, <span className="font-bold text-emerald-600">{user.name.split(' ')[0]}</span>
            </span>
            <button
              type="button"
              onClick={onMyNumbers}
              className="flex items-center gap-2 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 font-semibold text-sm py-2 px-3 rounded-lg transition-colors"
            >
              <i className="fa-solid fa-ticket"></i>
              <span>Meus números</span>
            </button>
            <button
              type="button"
              onClick={onAccount}
              className="flex items-center gap-2 border border-gray-200 text-gray-700 hover:bg-gray-50 font-semibold text-sm py-2 px-3 rounded-lg transition-colors"
              aria-label="Minha conta"
            >
              <i className="fa-regular fa-user"></i>
              <span className="hidden sm:inline">Minha conta</span>
            </button>
            <button
              type="button"
              onClick={onLogout}
              className="flex items-center bg-red-50 text-red-600 hover:bg-red-100 font-semibold text-sm py-2 px-3 rounded-lg transition-colors"
              aria-label="Sair"
            >
              <LogoutIcon className="w-5 h-5 sm:mr-1" />
              <span className="hidden sm:inline">Sair</span>
            </button>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onLogin}
              className="flex items-center gap-2 border border-gray-300 text-gray-800 hover:bg-gray-50 font-semibold text-sm py-2 px-3 rounded-lg transition-colors"
            >
              <i className="fa-regular fa-user"></i>
              <span>Entrar</span>
            </button>
            <button
              type="button"
              onClick={onRegister}
              className="bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-sm py-2 px-3 rounded-lg transition-colors"
            >
              Cadastrar
            </button>
          </div>
        )}
      </div>
    </header>
  );
};

export default Header;
